import crypto from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Json } from './domain-crypto.mjs';
import { projectRoot } from './runtime.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const REQUEST_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const SHOP_ID = /^\d{1,30}$/;
const REFERENCE_ID = /^(?:\d{1,30}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_PORT = 3210;
const DEFAULT_SG_SHOP_ID = '8647084055408379024';
const PAGE_FILE = path.join(projectRoot, 'reports', 'ops-console', 'operator.html');

const COMMANDS = Object.freeze({
  'customer.review': Object.freeze({
    cardType: 'customer_request',
    summary: 'Operator requested customer-service review',
  }),
  'order.review': Object.freeze({
    cardType: 'order_exception',
    summary: 'Operator requested order exception review',
  }),
  'warehouse.review': Object.freeze({
    cardType: 'warehouse_operation',
    summary: 'Operator requested warehouse operation review',
  }),
  'data.review': Object.freeze({
    cardType: 'data_quality',
    summary: 'Operator requested data quality review',
  }),
  'daily.review': Object.freeze({
    cardType: 'daily_review',
    summary: 'Operator requested daily business review',
  }),
});

export class OperatorApiError extends Error {
  constructor(message, code, httpStatus = 422) {
    super(message);
    this.name = 'OperatorApiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeErrorCode(value, fallback = 'OPERATOR_REQUEST_NOT_ACCEPTED') {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 120);
  return ERROR_CODE.test(normalized) ? normalized : fallback;
}

function checkedFailureStatus(value) {
  if (!Number.isInteger(value) || value < 400 || value > 599) {
    throw new Error('Operator failure HTTP status invalid');
  }
  return value;
}

function checkedKey(value) {
  if (typeof value !== 'string' || !REQUEST_KEY.test(value)) {
    throw new OperatorApiError(
      'Idempotency-Key header is required',
      'OPERATOR_IDEMPOTENCY_KEY_INVALID',
      400,
    );
  }
  return value;
}

function checkedUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new OperatorApiError(`${label} invalid`, 'OPERATOR_ID_INVALID', 400);
  }
  return value.toLowerCase();
}

function checkedTimestamp(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new OperatorApiError(
      'expectedExpiresAt invalid',
      'OPERATOR_EXPIRY_INVALID',
      400,
    );
  }
  return new Date(value).toISOString();
}

function checkedReason(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new OperatorApiError('reason invalid', 'OPERATOR_REASON_INVALID', 400);
  }
  return value.trim();
}

function safeResponse(row) {
  return {
    approvalId: String(row.approval_id),
    cardId: String(row.card_id),
    cardSha256: row.card_sha256,
    cardType: row.card_type,
    riskLevel: row.risk_level,
    policyCode: row.policy_code,
    summary: row.display_summary,
    dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
    expiresAt: row.expires_at
      ? new Date(row.expires_at).toISOString()
      : null,
    expired: Boolean(
      row.expires_at && new Date(row.expires_at).getTime() <= Date.now(),
    ),
  };
}

export class OperatorApiService {
  constructor({
    pool,
    business,
    operations = null,
    allowedShopIds = [DEFAULT_SG_SHOP_ID],
  }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Operator API requires PostgreSQL pool');
    }
    if (!business || typeof business.decideApproval !== 'function') {
      throw new Error('Operator API requires business platform service');
    }
    this.pool = pool;
    this.business = business;
    this.operations = operations;
    const shops = [...new Set(
      (Array.isArray(allowedShopIds) ? allowedShopIds : [])
        .filter((shopId) => typeof shopId === 'string' && SHOP_ID.test(shopId)),
    )];
    if (shops.length === 0) {
      throw new Error('Operator API requires at least one enabled shop id');
    }
    this.allowedShopIds = new Set(shops);
    this.allowedShopIdList = shops;
  }

  async assertApprovalVisible(approvalId) {
    const authorized = await this.pool.query(
      `SELECT 1
         FROM business_platform.approval_request a
         JOIN business_platform.business_card c
           ON c.card_id = a.card_id
         JOIN business_platform.signal s
           ON s.signal_id = c.signal_id
        WHERE a.approval_id = $1
          AND COALESCE(c.shop_id, s.shop_id) = ANY($2::text[])`,
      [approvalId, this.allowedShopIdList],
    );
    if (authorized.rowCount !== 1) {
      throw new OperatorApiError(
        'Approval request is not available for this operator',
        'OPERATOR_APPROVAL_NOT_AVAILABLE',
        404,
      );
    }
  }

  async assertSafetyEventVisible(safetyEventId) {
    const authorized = await this.pool.query(
      `SELECT 1
         FROM business_platform.safety_event e
         JOIN business_platform.business_card c
           ON c.card_id = e.card_id
         JOIN business_platform.signal s
           ON s.signal_id = c.signal_id
        WHERE e.safety_event_id = $1
          AND COALESCE(c.shop_id, s.shop_id) = ANY($2::text[])`,
      [safetyEventId, this.allowedShopIdList],
    );
    if (authorized.rowCount !== 1) {
      throw new OperatorApiError(
        'Safety event is not available for this operator',
        'OPERATOR_SAFETY_EVENT_NOT_AVAILABLE',
        404,
      );
    }
  }

  async beginRequest({ key, operation, request }) {
    const requestKey = checkedKey(key);
    const requestSha256 = sha256Json({ schemaVersion: 'operator-request.v1', request });
    const inserted = await this.pool.query(
      `INSERT INTO business_platform.operator_request (
           request_key, operation, request_sha256, status
       )
       VALUES ($1, $2, $3, 'processing')
       ON CONFLICT (request_key) DO NOTHING
       RETURNING request_key`,
      [requestKey, operation, requestSha256],
    );
    if (inserted.rowCount === 1) {
      return { requestKey, duplicate: false, response: null };
    }
    const existing = (await this.pool.query(
      `SELECT request_sha256, status, response,
              error_code, failure_http_status,
              created_at <= now() - interval '5 minutes' AS processing_expired
         FROM business_platform.operator_request
        WHERE request_key = $1`,
      [requestKey],
    )).rows[0];
    if (!existing || existing.request_sha256 !== requestSha256) {
      throw new OperatorApiError(
        'Idempotency-Key belongs to another request',
        'OPERATOR_IDEMPOTENCY_CONFLICT',
        409,
      );
    }
    if (existing.status === 'completed') {
      return {
        requestKey,
        duplicate: true,
        response: existing.response,
      };
    }
    if (existing.status === 'failed') {
      throw new OperatorApiError(
        'Operator request previously failed',
        safeErrorCode(existing.error_code),
        checkedFailureStatus(Number(existing.failure_http_status)),
      );
    }
    if (existing.processing_expired === true) {
      const abandoned = await this.pool.query(
        `UPDATE business_platform.operator_request
            SET status = 'failed',
                response = NULL,
                error_code = $2,
                failure_http_status = $3,
                completed_at = now()
          WHERE request_key = $1
            AND status = 'processing'
            AND created_at <= now() - interval '5 minutes'
          RETURNING request_key, status`,
        [requestKey, 'OPERATOR_REQUEST_ABANDONED', 409],
      );
      if (abandoned.rowCount === 1) {
        const failure = new OperatorApiError(
          'Operator request processing lease expired; reconcile before a new attempt',
          'OPERATOR_REQUEST_ABANDONED',
          409,
        );
        failure.requiresOperations = true;
        throw failure;
      }
      const settled = (await this.pool.query(
        `SELECT request_sha256, status, response,
                error_code, failure_http_status
           FROM business_platform.operator_request
          WHERE request_key = $1`,
        [requestKey],
      )).rows[0];
      if (settled?.status === 'completed') {
        return {
          requestKey,
          duplicate: true,
          response: settled.response,
        };
      }
      if (settled?.status === 'failed') {
        throw new OperatorApiError(
          'Operator request previously failed',
          safeErrorCode(settled.error_code),
          checkedFailureStatus(Number(settled.failure_http_status)),
        );
      }
    }
    throw new OperatorApiError(
      'Matching request is already being processed',
      'OPERATOR_REQUEST_IN_PROGRESS',
      409,
    );
  }

  async completeRequest(requestKey, response) {
    const updated = await this.pool.query(
      `UPDATE business_platform.operator_request
          SET status = 'completed',
              response = $2::jsonb,
              completed_at = now()
        WHERE request_key = $1
          AND status = 'processing'`,
      [requestKey, response],
    );
    if (updated.rowCount !== 1) {
      throw new Error('Operator request completion binding failed');
    }
  }

  async failRequest(
    requestKey,
    {
      code = 'OPERATOR_REQUEST_NOT_ACCEPTED',
      httpStatus = 409,
    } = {},
  ) {
    const safeCode = safeErrorCode(code);
    const status = checkedFailureStatus(httpStatus);
    const failed = await this.pool.query(
      `UPDATE business_platform.operator_request
          SET status = 'failed',
              response = NULL,
              error_code = $2,
              failure_http_status = $3,
              completed_at = now()
        WHERE request_key = $1
          AND status = 'processing'
        RETURNING request_key, status`,
      [requestKey, safeCode, status],
    );
    if (failed.rowCount === 1) {
      return { requestKey, status: 'failed', code: safeCode };
    }
    const existing = (await this.pool.query(
      `SELECT status, error_code, failure_http_status
         FROM business_platform.operator_request
        WHERE request_key = $1`,
      [requestKey],
    )).rows[0];
    if (!existing) {
      throw new Error('Operator request failure binding missing');
    }
    if (
      existing.status === 'failed'
      && existing.error_code === safeCode
      && Number(existing.failure_http_status) === status
    ) {
      return { requestKey, status: 'failed', code: safeCode };
    }
    return { requestKey, status: existing.status };
  }

  async settleRequest(begun, work) {
    try {
      const safe = await work();
      await this.completeRequest(begun.requestKey, safe);
      return safe;
    } catch (originalError) {
      const failure = originalError instanceof OperatorApiError
        ? originalError
        : new OperatorApiError(
          'Operator request was not accepted',
          'OPERATOR_REQUEST_NOT_ACCEPTED',
          409,
        );
      if (!(originalError instanceof OperatorApiError)) {
        failure.requiresOperations = true;
      }
      try {
        await this.failRequest(begun.requestKey, {
          code: failure.code,
          httpStatus: failure.httpStatus,
        });
      } catch {
        failure.requiresOperations = true;
        failure.reconciliationRequired = true;
      }
      throw failure;
    }
  }

  async state() {
    const pending = (await this.pool.query(
      `SELECT a.approval_id, a.card_id, a.card_sha256,
              a.expires_at, c.card_type, c.risk_level,
              c.policy_code, c.display_summary, c.due_at
         FROM business_platform.approval_request a
         JOIN business_platform.business_card c
           ON c.card_id = a.card_id
          AND c.card_sha256 = a.card_sha256
         JOIN business_platform.signal s
           ON s.signal_id = c.signal_id
        WHERE a.status = 'pending'
          AND c.status = 'needs_approval'
          AND c.requires_approval = true
          AND COALESCE(c.shop_id, s.shop_id) = ANY($1::text[])
        ORDER BY c.due_at NULLS LAST, a.requested_at
        LIMIT 100`,
      [this.allowedShopIdList],
    )).rows;
    const safety = (await this.pool.query(
      `SELECT e.safety_event_id, e.card_id, e.dispatch_id, e.execution_id,
              e.kind, e.status, e.created_at
         FROM business_platform.safety_event e
         JOIN business_platform.business_card c
           ON c.card_id = e.card_id
         JOIN business_platform.signal s
           ON s.signal_id = c.signal_id
        WHERE e.status IN ('open', 'readback_requested')
          AND COALESCE(c.shop_id, s.shop_id) = ANY($1::text[])
        ORDER BY e.created_at
        LIMIT 100`,
      [this.allowedShopIdList],
    )).rows;
    const results = (await this.pool.query(
      `SELECT c.card_id, c.display_summary, c.status AS card_status,
              d.dispatch_id, d.status AS dispatch_status,
              r.outcome, COALESCE(r.received_at, d.completed_at, c.updated_at) AS result_at
         FROM business_platform.business_card c
         JOIN business_platform.signal s
           ON s.signal_id = c.signal_id
         LEFT JOIN business_platform.dispatch_outbox d
           ON d.card_id = c.card_id
         LEFT JOIN business_platform.result_receipt r
           ON r.dispatch_id = d.dispatch_id
        WHERE d.dispatch_id IS NOT NULL
          AND COALESCE(c.shop_id, s.shop_id) = ANY($1::text[])
        ORDER BY COALESCE(r.received_at, d.completed_at, c.updated_at) DESC
        LIMIT 50`,
      [this.allowedShopIdList],
    )).rows;
    return {
      pendingApprovals: pending.map(safeResponse),
      safetyEvents: safety.map((row) => ({
        safetyEventId: String(row.safety_event_id),
        cardId: String(row.card_id),
        dispatchId: String(row.dispatch_id),
        executionId: String(row.execution_id),
        kind: row.kind,
        status: row.status,
        createdAt: new Date(row.created_at).toISOString(),
      })),
      recentResults: results.map((row) => ({
        cardId: String(row.card_id),
        summary: row.display_summary,
        cardStatus: row.card_status,
        dispatchStatus: row.dispatch_status,
        outcome: row.outcome,
        at: row.result_at ? new Date(row.result_at).toISOString() : null,
      })),
      commands: Object.keys(COMMANDS),
    };
  }

  async decideApproval({
    approvalId,
    idempotencyKey,
    decision,
    expectedCardSha256,
    expectedExpiresAt,
    reason,
  }) {
    const id = checkedUuid(approvalId, 'approvalId');
    if (!['approved', 'rejected'].includes(decision)) {
      throw new OperatorApiError(
        'decision invalid',
        'OPERATOR_DECISION_INVALID',
        400,
      );
    }
    const cardSha256 = typeof expectedCardSha256 === 'string'
      && SHA256.test(expectedCardSha256)
      ? expectedCardSha256
      : null;
    if (!cardSha256) {
      throw new OperatorApiError(
        'expectedCardSha256 invalid',
        'OPERATOR_CARD_HASH_INVALID',
        400,
      );
    }
    const expiresAt = checkedTimestamp(expectedExpiresAt);
    const decisionReason = checkedReason(reason);
    const request = {
      approvalId: id,
      decision,
      expectedCardSha256: cardSha256,
      expectedExpiresAt: expiresAt,
      reasonSha256: sha256Json({
        schemaVersion: 'operator-reason.v1',
        reason: decisionReason,
      }),
    };
    await this.assertApprovalVisible(id);
    const begun = await this.beginRequest({
      key: idempotencyKey,
      operation: 'approval.decision',
      request,
    });
    if (begun.duplicate) return begun.response;
    return this.settleRequest(begun, async () => {
      const response = await this.business.decideApproval({
        approvalId: id,
        decision,
        actorRole: 'operator',
        reason: decisionReason,
        expectedCardSha256: cardSha256,
        expectedExpiresAt: expiresAt,
      });
      return {
        approvalId: String(response.approvalId),
        decision: response.decision,
        outcome: response.outcome,
        dispatchId: response.dispatchId
          ? String(response.dispatchId)
          : null,
      };
    });
  }

  async createCommand({
    idempotencyKey,
    command,
    shopId,
    referenceId,
  }) {
    const definition = typeof command === 'string' && Object.hasOwn(COMMANDS, command)
      ? COMMANDS[command]
      : null;
    if (!definition) {
      throw new OperatorApiError(
        'command invalid',
        'OPERATOR_COMMAND_INVALID',
        400,
      );
    }
    if (
      typeof shopId !== 'string'
      || !SHOP_ID.test(shopId)
      || !this.allowedShopIds.has(shopId)
    ) {
      throw new OperatorApiError(
        'shopId is not enabled for operator commands',
        'OPERATOR_SHOP_NOT_ENABLED',
        400,
      );
    }
    if (typeof referenceId !== 'string' || !REFERENCE_ID.test(referenceId)) {
      throw new OperatorApiError(
        'referenceId invalid',
        'OPERATOR_REFERENCE_INVALID',
        400,
      );
    }
    const request = { command, shopId, referenceId };
    const begun = await this.beginRequest({
      key: idempotencyKey,
      operation: 'operator.command',
      request,
    });
    if (begun.duplicate) return begun.response;
    return this.settleRequest(begun, async () => {
      const signal = await this.business.receiveSignal({
        sourceType: 'external_command',
        idempotencyKey: `operator-command:${begun.requestKey}`,
        shopId,
        observedAt: new Date().toISOString(),
        severity: 'info',
        payload: { schemaVersion: 'operator-command.v1', ...request },
        dataset: 'operator.command',
        operationId: 'operator.command.create',
      });
      const existingCard = (await this.pool.query(
        `SELECT card_id, card_sha256, status
           FROM business_platform.business_card
          WHERE signal_id = $1
          ORDER BY created_at
          LIMIT 1`,
        [signal.signalId],
      )).rows[0];
      let card = existingCard;
      if (!card) {
        card = await this.business.createCard({
          signalId: signal.signalId,
          cardType: definition.cardType,
          riskLevel: 'low',
          policyCode: `operator.command.v1.${command}`,
          route: 'human_review',
          requiresApproval: false,
          payload: { schemaVersion: 'operator-command.v1', ...request },
          summary: definition.summary,
        });
      }
      return {
        signalId: String(signal.signalId),
        cardId: String(card.cardId ?? card.card_id),
        status: card.status,
        executionAuthorized: false,
      };
    });
  }

  async actOnSafetyEvent({
    safetyEventId,
    idempotencyKey,
    action,
    reason,
  }) {
    const id = checkedUuid(safetyEventId, 'safetyEventId');
    if (!['request_readback', 'confirm_applied', 'confirm_not_applied']
      .includes(action)) {
      throw new OperatorApiError(
        'safety action invalid',
        'OPERATOR_SAFETY_ACTION_INVALID',
        400,
      );
    }
    const safeReason = checkedReason(reason);
    const request = {
      safetyEventId: id,
      action,
      reasonSha256: sha256Json({
        schemaVersion: 'operator-reason.v1',
        reason: safeReason,
      }),
    };
    await this.assertSafetyEventVisible(id);
    const begun = await this.beginRequest({
      key: idempotencyKey,
      operation: 'safety_event.action',
      request,
    });
    if (begun.duplicate) return begun.response;
    return this.settleRequest(begun, async () => {
      const response = await this.business.updateSafetyEvent({
        safetyEventId: id,
        action,
        actorRole: 'operator',
        reason: safeReason,
      });
      return {
        safetyEventId: String(response.safetyEventId),
        status: response.status,
        automaticRetryAllowed: false,
      };
    });
  }

  async recordUnexpectedError({ operation, requestKey, code }) {
    if (!this.operations || typeof this.operations.receiveSignal !== 'function') {
      return null;
    }
    const safeCode = safeErrorCode(code, 'OPERATOR_API_ERROR');
    const safeKey = String(requestKey ?? 'none')
      .replace(/[^A-Za-z0-9_.:-]/g, '_')
      .slice(0, 120);
    return this.operations.receiveSignal({
      idempotencyKey: `operator-api:${operation}:${safeKey}:${safeCode}`,
      category: 'dispatch_error',
      sourceSystem: 'operations_platform',
      evidence: { operation, code: safeCode },
      summary: 'Operator API request needs operations review',
      severity: 'error',
    });
  }
}

function sendJson(response, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  response.end(bytes);
}

async function readJson(request) {
  const contentType = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) {
    throw new OperatorApiError(
      'JSON content type required',
      'OPERATOR_CONTENT_TYPE_INVALID',
      415,
    );
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new OperatorApiError(
        'Request body too large',
        'OPERATOR_BODY_TOO_LARGE',
        413,
      );
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!plainObject(value)) throw new Error('not object');
    return value;
  } catch {
    throw new OperatorApiError('JSON body invalid', 'OPERATOR_JSON_INVALID', 400);
  }
}

export function createOperatorApiServer({
  service,
  port = DEFAULT_PORT,
  csrfToken = crypto.randomBytes(24).toString('hex'),
  pageFile = PAGE_FILE,
}) {
  if (!service || typeof service.state !== 'function') {
    throw new Error('Operator API server requires service');
  }
  let boundPort = null;
  const server = http.createServer(async (request, response) => {
    const requestKey = request.headers['idempotency-key'];
    let operation = 'http';
    try {
      const host = request.headers.host ?? '';
      const allowedHost = boundPort !== null
        ? new RegExp(`^(?:127\\.0\\.0\\.1|localhost):${boundPort}$`, 'i')
        : /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
      if (!allowedHost.test(host)) {
        sendJson(response, 403, { ok: false, code: 'OPERATOR_HOST_INVALID' });
        return;
      }
      const url = new URL(request.url ?? '/', `http://${host}`);
      if (request.method === 'GET' && url.pathname === '/health') {
        await service.pool.query('SELECT 1');
        sendJson(response, 200, { ok: true, service: 'operator-approval-api' });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        sendJson(response, 200, { ok: true, state: await service.state() });
        return;
      }
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const template = await readFile(pageFile, 'utf8');
        const bytes = Buffer.from(template.replaceAll('__CSRF_TOKEN__', csrfToken));
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          'Referrer-Policy': 'no-referrer',
        });
        response.end(bytes);
        return;
      }
      if (request.method !== 'POST') {
        sendJson(response, 404, { ok: false, code: 'OPERATOR_ROUTE_NOT_FOUND' });
        return;
      }
      const origin = request.headers.origin;
      if (origin !== `http://${host}`) {
        sendJson(response, 403, { ok: false, code: 'OPERATOR_ORIGIN_INVALID' });
        return;
      }
      if (request.headers['x-operator-request'] !== '1'
          || request.headers['x-csrf-token'] !== csrfToken) {
        sendJson(response, 403, { ok: false, code: 'OPERATOR_CSRF_INVALID' });
        return;
      }
      const body = await readJson(request);
      const approvalMatch = /^\/api\/approvals\/([^/]+)\/decision$/.exec(url.pathname);
      if (approvalMatch) {
        operation = 'approval.decision';
        const result = await service.decideApproval({
          approvalId: decodeURIComponent(approvalMatch[1]),
          idempotencyKey: requestKey,
          decision: body.decision,
          expectedCardSha256: body.expectedCardSha256,
          expectedExpiresAt: body.expectedExpiresAt ?? null,
          reason: body.reason,
        });
        sendJson(response, 200, { ok: true, result });
        return;
      }
      if (url.pathname === '/api/commands') {
        operation = 'operator.command';
        const result = await service.createCommand({
          idempotencyKey: requestKey,
          command: body.command,
          shopId: body.shopId,
          referenceId: body.referenceId,
        });
        sendJson(response, 200, { ok: true, result });
        return;
      }
      const safetyMatch = /^\/api\/safety-events\/([^/]+)\/action$/.exec(url.pathname);
      if (safetyMatch) {
        operation = 'safety_event.action';
        const result = await service.actOnSafetyEvent({
          safetyEventId: decodeURIComponent(safetyMatch[1]),
          idempotencyKey: requestKey,
          action: body.action,
          reason: body.reason,
        });
        sendJson(response, 200, { ok: true, result });
        return;
      }
      sendJson(response, 404, { ok: false, code: 'OPERATOR_ROUTE_NOT_FOUND' });
    } catch (error) {
      if (error instanceof OperatorApiError) {
        if (error.requiresOperations) {
          try {
            await service.recordUnexpectedError({
              operation,
              requestKey,
              code: error.reconciliationRequired
                ? 'OPERATOR_FAILURE_PERSIST_FAILED'
                : error.code,
            });
          } catch {
            // The public response remains safe and generic.
          }
        }
        sendJson(response, error.httpStatus, { ok: false, code: error.code });
        return;
      }
      const code = typeof error?.code === 'string'
        ? error.code
        : 'OPERATOR_API_INTERNAL_ERROR';
      try {
        await service.recordUnexpectedError({
          operation,
          requestKey,
          code,
        });
      } catch {
        // The API response remains generic; worker reconciliation owns follow-up.
      }
      sendJson(response, 409, { ok: false, code: 'OPERATOR_REQUEST_NOT_ACCEPTED' });
    }
  });
  server.on('listening', () => {
    const address = server.address();
    boundPort = typeof address === 'object' && address
      ? address.port
      : port;
  });
  return { server, csrfToken, port };
}
