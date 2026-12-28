import crypto from 'node:crypto';
import {
  assertSha256,
  jsonBytes,
  sha256Bytes,
  sha256Json,
} from '../lib/domain-crypto.mjs';
import {
  approvalSummary,
  assertNoCredentialFields,
  readbackReference,
  toolPlanSha256,
  validateToolName,
  validateToolPlan,
} from '../lib/control-plane-contracts.mjs';
import { assertSafeAuditMetadata } from '../lib/safe-audit-metadata.mjs';

const TOOL_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,6}$/;
const SOURCE_TYPES = new Set([
  'data_platform_anomaly',
  'data_platform_daily_report',
  'external_command',
  'data_ticket',
  'exception_ticket',
  'tool_result',
  'operations_review',
]);
const SEVERITIES = new Set(['info', 'warning', 'error', 'critical']);
const CARD_TYPES = new Set([
  'customer_request',
  'customer_reply',
  'order_exception',
  'warehouse_operation',
  'data_quality',
  'collection_maintenance',
  'daily_review',
  'operations_review',
]);
const RISK_LEVELS = new Set(['low', 'medium', 'high', 'blocked']);
const ROUTES = new Set([
  'tool_factory',
  'human_review',
  'data_platform_maintenance',
  'none',
]);
const SIGNAL_ROUTE_ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const HUMAN_REVIEW_OUTCOMES = new Set([
  'completed',
  'rejected',
  'blocked',
  'failed',
]);
const CARD_TERMINAL_STATUSES = new Set([
  'completed',
  'rejected',
  'blocked',
  'failed',
]);
const OPERATIONS_REVIEW_PAYLOAD_KEYS = Object.freeze([
  'schemaVersion',
  'sourceType',
  'signalId',
  'severity',
  'sourcePayloadSha256',
]);
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, label, maximum = 200) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maximum ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireTimestamp(value, label, nullable = false) {
  if (value === null && nullable) return null;
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} invalid`);
  }
  return new Date(value);
}

function requireUuid(value, label, nullable = false) {
  if (value === null && nullable) return null;
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value.toLowerCase();
}

function requirePublicSummary(value, label = 'Business card summary') {
  const summary = requireText(value, label, 240);
  if (
    /@|https?:\/\/|signature=|token=|bearer\s|(?:phone|address|email)\s*[:=]/i
      .test(summary) ||
    /(?:\+?\d[\s-]?){8,}/.test(summary) ||
    /[\u0000-\u001f\u007f]/.test(summary)
  ) {
    throw new Error(`${label} contains unsafe public text`);
  }
  return summary;
}

function assertNoCredentials(value, path = 'payload') {
  assertNoCredentialFields(value, path);
}

function signalPayloadDomain(sourceType) {
  if (
    sourceType === 'data_platform_anomaly' ||
    sourceType === 'data_platform_daily_report' ||
    sourceType === 'tool_result' ||
    sourceType === 'operations_review'
  ) {
    return 'data_platform_signal';
  }
  if (sourceType === 'external_command') return 'external_command';
  return 'external_ticket';
}

function payloadDigest(payload) {
  return sha256Json(payload);
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original business-platform error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class BusinessPlatformService {
  constructor({ pool, encryptedStore }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Business platform requires PostgreSQL pool');
    }
    if (
      !encryptedStore ||
      typeof encryptedStore.save !== 'function' ||
      typeof encryptedStore.read !== 'function'
    ) {
      throw new Error('Business platform requires its encrypted payload store');
    }
    this.pool = pool;
    this.encryptedStore = encryptedStore;
  }

  async audit(client, {
    entityType,
    entityId,
    eventCode,
    actorRole,
    metadata = {},
  }) {
    const safeMetadata = assertSafeAuditMetadata(
      metadata,
      'Business audit metadata',
    );
    await client.query(
      `INSERT INTO business_platform.audit_event (
           entity_type, entity_id, event_code, actor_role, metadata
       )
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [entityType, entityId, eventCode, actorRole, safeMetadata],
    );
  }

  async receiveSignal({
    sourceType,
    idempotencyKey,
    shopId = null,
    observedAt = null,
    severity,
    payload,
    dataset,
    operationId,
  }) {
    if (!SOURCE_TYPES.has(sourceType)) {
      throw new Error('Business signal source type invalid');
    }
    requireText(idempotencyKey, 'Business signal idempotency key', 300);
    if (!SEVERITIES.has(severity)) {
      throw new Error('Business signal severity invalid');
    }
    if (!plainObject(payload)) {
      throw new Error('Business signal payload must be an object');
    }
    assertNoCredentials(payload);
    requireText(dataset, 'Business signal dataset', 120);
    requireText(operationId, 'Business signal operation id', 100);
    if (shopId !== null) {
      if (typeof shopId !== 'string' || !/^\d{1,30}$/.test(shopId)) {
        throw new Error('Business signal shop id invalid');
      }
    }
    const observed = observedAt === null
      ? null
      : requireTimestamp(observedAt, 'Business signal observedAt');
    const payloadSha = payloadDigest(payload);
    const signalId = crypto.randomUUID();

    return inTransaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT signal_id, source_type, shop_id, payload_sha256
           FROM business_platform.signal
          WHERE idempotency_key = $1
          FOR UPDATE`,
        [idempotencyKey],
      )).rows[0];
      if (existing) {
        if (
          existing.payload_sha256 !== payloadSha ||
          existing.source_type !== sourceType ||
          (existing.shop_id ?? null) !== shopId
        ) {
          throw new Error('Business signal idempotency key scope conflict');
        }
        return {
          signalId: existing.signal_id,
          duplicate: true,
          payloadSha256: existing.payload_sha256,
        };
      }

      const saved = await this.encryptedStore.save(client, {
        sourceDomain: signalPayloadDomain(sourceType),
        sourceAccountRef: shopId ?? 'global',
        dataset,
        operationId,
        sourceRef: idempotencyKey,
        fetchedAt: observed ?? new Date().toISOString(),
        bytes: jsonBytes(payload),
      });
      await client.query(
        `INSERT INTO business_platform.signal (
             signal_id, source_type, idempotency_key, shop_id,
             observed_at, severity, payload_id, payload_sha256, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'received')`,
        [
          signalId,
          sourceType,
          idempotencyKey,
          shopId,
          observed,
          severity,
          saved.payloadId,
          payloadSha,
        ],
      );
      await this.audit(client, {
        entityType: 'signal',
        entityId: signalId,
        eventCode: 'signal_received',
        actorRole: 'business_platform',
        metadata: { sourceType, severity },
      });
      return { signalId, duplicate: false, payloadSha256: payloadSha };
    });
  }

  async createCard(input) {
    return inTransaction(
      this.pool,
      (client) => this.createCardWithClient(client, input),
    );
  }

  async createCardWithClient(client, {
    signalId,
    cardType,
    riskLevel,
    policyCode,
    route,
    requiresApproval,
    payload,
    summary = null,
    dueAt = null,
    approvalExpiresAt = null,
  }) {
    if (!CARD_TYPES.has(cardType)) {
      throw new Error('Business card type invalid');
    }
    if (!RISK_LEVELS.has(riskLevel)) {
      throw new Error('Business card risk level invalid');
    }
    if (!ROUTES.has(route)) {
      throw new Error('Business card route invalid');
    }
    requireText(policyCode, 'Business card policy code', 120);
    if (typeof requiresApproval !== 'boolean') {
      throw new Error('Business card approval flag invalid');
    }
    if (!plainObject(payload)) {
      throw new Error('Business card payload must be an object');
    }
    assertNoCredentials(payload);
    if (route === 'tool_factory' && !requiresApproval) {
      throw new Error('Tool-factory card must require exact approval');
    }
    if (route === 'tool_factory') {
      if (payload.schemaVersion !== 'business-card.v1') {
        throw new Error('Tool-factory card schema version invalid');
      }
      requireText(payload.title, 'Tool-factory card title', 200);
      if (typeof payload.toolName !== 'string' || !TOOL_NAME.test(payload.toolName)) {
        throw new Error('Tool-factory card tool name invalid');
      }
      validateToolName(payload.toolName);
      if (!plainObject(payload.plan)) {
        throw new Error('Tool-factory card plan invalid');
      }
      if (Object.hasOwn(payload.plan, 'toolName')) {
        throw new Error('Tool plan cannot override toolName');
      }
      validateToolPlan(payload.toolName, payload.plan);
    }
    let displaySummary;
    if (route === 'tool_factory') {
      if (summary !== null) {
        throw new Error('Tool-factory card summary is server-derived');
      }
      displaySummary = requirePublicSummary(
        approvalSummary(payload.toolName, payload.plan),
      );
    } else {
      displaySummary = requirePublicSummary(
        summary === null
          ? `${cardType} · ${policyCode}`.slice(0, 240)
          : summary,
      );
    }
    const due = dueAt === null
      ? null
      : requireTimestamp(dueAt, 'Business card dueAt');
    const expires = approvalExpiresAt === null
      ? null
      : requireTimestamp(approvalExpiresAt, 'Business card approvalExpiresAt');
    const cardId = crypto.randomUUID();
    const payloadSha = payloadDigest(payload);
    const status = requiresApproval ? 'needs_approval' : 'ready';

    const signal = (await client.query(
        `SELECT signal_id, shop_id, status
           FROM business_platform.signal
          WHERE signal_id = $1
          FOR UPDATE`,
        [signalId],
    )).rows[0];
    if (!signal) throw new Error('Business signal not found');
    if (signal.status !== 'received') {
      const existing = (await client.query(
          `SELECT card_id, card_sha256, payload_sha256, status
             FROM business_platform.business_card
            WHERE signal_id = $1
            ORDER BY created_at
            LIMIT 1`,
          [signalId],
      )).rows[0];
      if (signal.status === 'carded' && existing) {
        return {
          cardId: existing.card_id,
          cardSha256: existing.card_sha256,
          payloadSha256: existing.payload_sha256,
          status: existing.status,
          approvalId: null,
          duplicate: true,
        };
      }
      throw new Error('Business signal is not available for card creation');
    }
    if (
      route === 'tool_factory' &&
      (
        signal.shop_id === null ||
        payload.plan.shopId !== signal.shop_id
      )
    ) {
      throw new Error('Business card tool plan shop scope does not match signal');
    }

    const saved = await this.encryptedStore.save(client, {
      sourceDomain: 'business_card',
      sourceAccountRef: signal.shop_id ?? 'global',
      dataset: 'business.card',
      operationId: 'card.create',
      sourceRef: cardId,
      fetchedAt: new Date().toISOString(),
      bytes: jsonBytes(payload),
    });
    const cardSha = sha256Json({
      schemaVersion: 'business-card-hash.v1',
      cardId,
      signalId,
      cardType,
      riskLevel,
      policyCode,
      route,
      requiresApproval,
      payloadSha256: payloadSha,
      displaySummary,
      dueAt: due?.toISOString() ?? null,
    });
    await client.query(
        `INSERT INTO business_platform.business_card (
             card_id, signal_id, shop_id, card_type, risk_level, policy_code,
             route, status, requires_approval, payload_id,
             payload_sha256, card_sha256, due_at, display_summary
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
             $11, $12, $13, $14
         )`,
        [
          cardId,
          signalId,
          signal.shop_id,
          cardType,
          riskLevel,
          policyCode,
          route,
          status,
          requiresApproval,
          saved.payloadId,
          payloadSha,
          cardSha,
          due,
          displaySummary,
        ],
    );
    await client.query(
        `UPDATE business_platform.signal
            SET status = 'carded', processed_at = now()
          WHERE signal_id = $1`,
        [signalId],
    );
    await this.audit(client, {
      entityType: 'business_card',
      entityId: cardId,
      eventCode: 'card_created',
      actorRole: 'business_platform',
      metadata: { cardType, riskLevel, route, requiresApproval },
    });

    let approvalId = null;
    if (requiresApproval) {
      approvalId = await this.requestApproval(client, {
        cardId,
        cardSha256: cardSha,
        expiresAt: expires,
      });
    }
    return {
      cardId,
      cardSha256: cardSha,
      payloadSha256: payloadSha,
      status,
      approvalId,
    };
  }

  async routeSignal(signalId, route, { actorRole = 'business_platform' } = {}) {
    if (typeof route !== 'function') {
      throw new Error('Business signal route must be a function');
    }
    requireText(actorRole, 'Business signal route actor role', 80);
    const id = requireUuid(signalId, 'Business signal id');

    return inTransaction(this.pool, async (client) => {
      const signal = (await client.query(
        `SELECT signal_id, source_type, shop_id, severity, payload_id,
                payload_sha256, status, received_at
           FROM business_platform.signal
          WHERE signal_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!signal) throw new Error('Business signal not found');

      if (signal.status !== 'received') {
        if (signal.status === 'carded') {
          const existing = (await client.query(
            `SELECT card_id, card_sha256, payload_sha256, status
               FROM business_platform.business_card
              WHERE signal_id = $1
              ORDER BY created_at
              LIMIT 1`,
            [id],
          )).rows[0];
          if (!existing) {
            throw new Error('Carded business signal has no business card');
          }
          return {
            signalId: id,
            outcome: 'already_carded',
            cardId: existing.card_id,
            cardSha256: existing.card_sha256,
            payloadSha256: existing.payload_sha256,
            status: existing.status,
            approvalId: null,
            duplicate: true,
          };
        }
        return {
          signalId: id,
          outcome: 'already_terminal',
          status: signal.status,
          duplicate: true,
        };
      }

      const bytes = await this.encryptedStore.read(client, signal.payload_id);
      let payload;
      try {
        if (sha256Bytes(bytes) !== signal.payload_sha256) {
          throw new Error('Business signal payload integrity mismatch');
        }
        payload = JSON.parse(bytes.toString('utf8'));
        if (!plainObject(payload)) {
          throw new Error('Business signal payload must be an object');
        }
        assertNoCredentials(payload);
      } catch {
        const code = 'BUSINESS_SIGNAL_PAYLOAD_INVALID';
        await this.terminateSignal(client, {
          signal,
          status: 'failed',
          code,
          actorRole,
        });
        return {
          signalId: id,
          outcome: 'failed',
          status: 'failed',
          code,
          duplicate: false,
        };
      }

      const decision = await route({
        signal: {
          signalId: id,
          sourceType: signal.source_type,
          shopId: signal.shop_id ?? null,
          severity: signal.severity,
          payloadSha256: signal.payload_sha256,
          receivedAt: signal.received_at,
        },
        payload,
      });
      if (!plainObject(decision)) {
        throw new Error('Business signal route decision must be an object');
      }
      if (decision.action === 'card') {
        const card = await this.createCardWithClient(client, {
          signalId: id,
          cardType: decision.cardType,
          riskLevel: decision.riskLevel,
          policyCode: decision.policyCode,
          route: decision.route,
          requiresApproval: decision.requiresApproval,
          payload: decision.payload,
          summary: decision.summary ?? null,
          dueAt: decision.dueAt ?? null,
          approvalExpiresAt: decision.approvalExpiresAt ?? null,
        });
        return {
          signalId: id,
          outcome: 'carded',
          ...card,
          duplicate: false,
        };
      }
      if (decision.action === 'ignored' || decision.action === 'failed') {
        const code = requireText(
          decision.code,
          'Business signal route result code',
          80,
        );
        if (!SIGNAL_ROUTE_ERROR_CODE.test(code)) {
          throw new Error('Business signal route result code invalid');
        }
        await this.terminateSignal(client, {
          signal,
          status: decision.action,
          code,
          actorRole,
        });
        return {
          signalId: id,
          outcome: decision.action,
          status: decision.action,
          code,
          duplicate: false,
        };
      }
      throw new Error('Business signal route decision action invalid');
    });
  }

  async terminateSignal(client, {
    signal,
    status,
    code,
    actorRole,
  }) {
    if (status !== 'ignored' && status !== 'failed') {
      throw new Error('Business signal terminal status invalid');
    }
    const updated = await client.query(
      `UPDATE business_platform.signal
          SET status = $2, processed_at = now()
        WHERE signal_id = $1
          AND status = 'received'`,
      [signal.signal_id, status],
    );
    if (updated.rowCount !== 1) {
      throw new Error('Business signal terminal transition was not atomic');
    }
    await this.audit(client, {
      entityType: 'signal',
      entityId: signal.signal_id,
      eventCode: `signal_${status}`,
      actorRole,
      metadata: {
        sourceType: signal.source_type,
        status,
        code,
      },
    });
  }

  async requestApproval(client, {
    cardId,
    cardSha256,
    expiresAt = null,
  }) {
    assertSha256(cardSha256, 'Approval card hash');
    const existing = (await client.query(
      `SELECT approval_id
         FROM business_platform.approval_request
        WHERE card_id = $1 AND card_sha256 = $2`,
      [cardId, cardSha256],
    )).rows[0];
    if (existing) return existing.approval_id;
    const approvalId = crypto.randomUUID();
    await client.query(
      `INSERT INTO business_platform.approval_request (
           approval_id, card_id, card_sha256, status, expires_at
       )
       VALUES ($1, $2, $3, 'pending', $4)`,
      [approvalId, cardId, cardSha256, expiresAt],
    );
    await this.audit(client, {
      entityType: 'approval_request',
      entityId: approvalId,
      eventCode: 'approval_requested',
      actorRole: 'business_platform',
      metadata: { cardId },
    });
    return approvalId;
  }

  async decideApproval({
    approvalId,
    decision,
    actorRole,
    reason = null,
    expectedCardSha256 = null,
    expectedExpiresAt = null,
  }) {
    if (!['approved', 'rejected'].includes(decision)) {
      throw new Error('Business approval decision invalid');
    }
    requireText(actorRole, 'Approval actor role', 80);
    if (reason !== null) {
      requireText(reason, 'Approval decision reason', 2000);
    }
    if (expectedCardSha256 !== null) {
      assertSha256(expectedCardSha256, 'Expected approval card hash');
    }
    if (expectedExpiresAt !== null) {
      requireTimestamp(expectedExpiresAt, 'Expected approval expiry');
    }
    return inTransaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT approval_id, card_id, card_sha256, status, expires_at
           FROM business_platform.approval_request
          WHERE approval_id = $1
          FOR UPDATE`,
        [approvalId],
      )).rows[0];
      if (!row) throw new Error('Business approval request not found');
      if (
        expectedCardSha256 !== null &&
        row.card_sha256 !== expectedCardSha256
      ) {
        throw new Error('Business approval card hash changed');
      }
      const actualExpiry = row.expires_at === null
        ? null
        : new Date(row.expires_at).toISOString();
      if (
        expectedExpiresAt !== null &&
        actualExpiry !== new Date(expectedExpiresAt).toISOString()
      ) {
        throw new Error('Business approval expiry changed');
      }
      if (row.status !== 'pending') {
        throw new Error('Business approval request already decided');
      }
      if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE business_platform.approval_request
              SET status = 'cancelled', decided_at = now(),
                  decided_by_role = 'system'
            WHERE approval_id = $1`,
          [approvalId],
        );
        await client.query(
          `UPDATE business_platform.business_card
              SET status = 'blocked', updated_at = now()
            WHERE card_id = $1 AND status = 'needs_approval'`,
          [row.card_id],
        );
        await this.audit(client, {
          entityType: 'approval_request',
          entityId: approvalId,
          eventCode: 'approval_expired',
          actorRole: 'system',
          metadata: { cardId: row.card_id },
        });
        return {
          approvalId,
          decision,
          outcome: 'expired',
          dispatchId: null,
        };
      }
      const card = (await client.query(
        `SELECT card_id, card_sha256, route, status, requires_approval
           FROM business_platform.business_card
          WHERE card_id = $1
          FOR UPDATE`,
        [row.card_id],
      )).rows[0];
      if (!card || card.card_sha256 !== row.card_sha256) {
        throw new Error('Business approval card binding mismatch');
      }
      if (card.status !== 'needs_approval') {
        throw new Error('Business card is not awaiting approval');
      }
      const reasonSha = reason === null
        ? null
        : sha256Bytes(Buffer.from(reason));
      await client.query(
        `UPDATE business_platform.approval_request
            SET status = $2, decided_at = now(),
                decided_by_role = $3, decision_reason_sha256 = $4
          WHERE approval_id = $1`,
        [approvalId, decision, actorRole, reasonSha],
      );
      await client.query(
        `UPDATE business_platform.business_card
            SET status = $2, updated_at = now()
          WHERE card_id = $1`,
        [card.card_id, decision === 'approved' ? 'ready' : 'rejected'],
      );
      await this.audit(client, {
        entityType: 'approval_request',
        entityId: approvalId,
        eventCode: decision,
        actorRole,
        metadata: { cardId: card.card_id, cardSha256: card.card_sha256 },
      });

      let dispatchId = null;
      if (decision === 'approved' && card.route === 'tool_factory') {
        dispatchId = await this.enqueueDispatch(client, {
          cardId: card.card_id,
          actorRole,
        });
      }
      return { approvalId, decision, outcome: decision, dispatchId };
    });
  }

  async expireDueApprovals({ limit = 200 } = {}) {
    const requested = Number(limit);
    if (
      !Number.isInteger(requested)
      || requested < 1
      || requested > 200
    ) {
      throw new Error('Business approval expiry limit must be 1..200');
    }
    return inTransaction(this.pool, async (client) => {
      const due = (await client.query(
        `SELECT approval_id, card_id
           FROM business_platform.approval_request
          WHERE status = 'pending'
            AND expires_at IS NOT NULL
            AND expires_at <= now()
          ORDER BY expires_at, approval_id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [requested],
      )).rows;
      const approvalIds = [];
      for (const row of due) {
        const cancelled = await client.query(
          `UPDATE business_platform.approval_request
              SET status = 'cancelled',
                  decided_at = now(),
                  decided_by_role = 'system'
            WHERE approval_id = $1
              AND status = 'pending'
            RETURNING approval_id`,
          [row.approval_id],
        );
        if (cancelled.rowCount !== 1) continue;
        approvalIds.push(String(row.approval_id));
        await client.query(
          `UPDATE business_platform.business_card
              SET status = 'blocked', updated_at = now()
            WHERE card_id = $1
              AND status = 'needs_approval'`,
          [row.card_id],
        );
        await this.audit(client, {
          entityType: 'approval_request',
          entityId: String(row.approval_id),
          eventCode: 'approval_expired',
          actorRole: 'system',
          metadata: { cardId: String(row.card_id) },
        });
      }
      return {
        inspected: due.length,
        expired: approvalIds.length,
        approvalIds,
      };
    });
  }

  async enqueueDispatch(client, { cardId, actorRole }) {
    const card = (await client.query(
      `SELECT *
         FROM business_platform.business_card
        WHERE card_id = $1
        FOR UPDATE`,
      [cardId],
    )).rows[0];
    if (!card) throw new Error('Business card not found');
    if (card.route !== 'tool_factory') {
      throw new Error('Business card is not routed to tool factory');
    }
    if (!card.requires_approval || card.status !== 'ready') {
      throw new Error('Business card is not dispatch-ready');
    }
    const approval = (await client.query(
      `SELECT *
         FROM business_platform.approval_request
        WHERE card_id = $1
          AND card_sha256 = $2
          AND status = 'approved'
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY decided_at DESC
        LIMIT 1`,
      [card.card_id, card.card_sha256],
    )).rows[0];
    if (!approval) {
      throw new Error('Approved exact card hash is required');
    }
    const cardPayloadBytes = await this.encryptedStore.read(
      client,
      card.payload_id,
    );
    if (sha256Bytes(cardPayloadBytes) !== card.payload_sha256) {
      throw new Error('Business card payload integrity mismatch');
    }
    const cardPayload = JSON.parse(cardPayloadBytes.toString('utf8'));
    if (
      !plainObject(cardPayload) ||
      typeof cardPayload.toolName !== 'string' ||
      !plainObject(cardPayload.plan)
    ) {
      throw new Error('Business card does not contain a tool plan');
    }
    const planShopId = cardPayload.plan.shopId ?? null;
    if (planShopId !== (card.shop_id ?? null)) {
      throw new Error('Business card tool plan shop scope does not match card');
    }
    const toolName = validateToolName(cardPayload.toolName);
    if (Object.hasOwn(cardPayload.plan, 'toolName')) {
      throw new Error('Tool plan cannot override toolName');
    }
    const plan = validateToolPlan(toolName, cardPayload.plan);
    const planSha = toolPlanSha256(toolName, plan);
    const dispatchId = crypto.randomUUID();
    const approvalSha = sha256Json({
      approvalId: approval.approval_id,
      cardId: approval.card_id,
      cardSha256: approval.card_sha256,
      status: approval.status,
      decidedAt: new Date(approval.decided_at).toISOString(),
      decidedByRole: approval.decided_by_role,
      expiresAt: approval.expires_at === null
        ? null
        : new Date(approval.expires_at).toISOString(),
    });
    const dispatch = {
      schemaVersion: 'business-dispatch.v1',
      dispatchId,
      cardId: card.card_id,
      cardSha256: card.card_sha256,
      cardType: card.card_type,
      riskLevel: card.risk_level,
      policyCode: card.policy_code,
      toolName,
      plan,
      planSha256: planSha,
      approval: {
        approvalId: approval.approval_id,
        approvalSha256: approvalSha,
        cardSha256: approval.card_sha256,
        decidedAt: new Date(approval.decided_at).toISOString(),
        decidedByRole: approval.decided_by_role,
      },
    };
    assertNoCredentials(dispatch);
    const dispatchSha = sha256Json(dispatch);
    const saved = await this.encryptedStore.save(client, {
      sourceDomain: 'business_dispatch',
      sourceAccountRef: card.shop_id ?? 'global',
      dataset: 'business.dispatch',
      operationId: 'dispatch.enqueue',
      sourceRef: dispatchId,
      fetchedAt: new Date().toISOString(),
      bytes: jsonBytes(dispatch),
    });
    const dispatchKey = sha256Json({
      dispatchId,
      cardId: card.card_id,
      cardSha256: card.card_sha256,
    });
    await client.query(
      `INSERT INTO business_platform.dispatch_outbox (
           dispatch_id, card_id, shop_id, target_module, card_sha256,
           dispatch_key, payload_id, status
       )
       VALUES ($1, $2, $3, 'tool_factory', $4, $5, $6, 'queued')`,
      [
        dispatchId,
        card.card_id,
        card.shop_id,
        card.card_sha256,
        dispatchKey,
        saved.payloadId,
      ],
    );
    await client.query(
      `UPDATE business_platform.business_card
          SET status = 'dispatched', updated_at = now()
        WHERE card_id = $1`,
      [card.card_id],
    );
    await this.audit(client, {
      entityType: 'dispatch',
      entityId: dispatchId,
      eventCode: 'dispatch_queued',
      actorRole,
      metadata: {
        cardId: card.card_id,
        cardSha256: card.card_sha256,
        dispatchSha256: dispatchSha,
      },
    });
    return dispatchId;
  }

  async receiveToolResult({
    resultId,
    dispatchId,
    executionId,
    outcome,
    responseSha256 = null,
    safeSummary = null,
  }) {
    if (
      !['succeeded', 'rejected', 'outcome_unknown', 'failed_readback', 'blocked']
        .includes(outcome)
    ) {
      throw new Error('Tool result outcome invalid');
    }
    requireUuid(resultId, 'Tool result id');
    requireUuid(dispatchId, 'Tool result dispatch id');
    requireUuid(executionId, 'Tool result execution id', outcome === 'blocked');
    if (outcome !== 'blocked' && executionId === null) {
      throw new Error('Executed tool result requires execution id');
    }
    if (responseSha256 !== null) {
      assertSha256(responseSha256, 'Tool result response hash');
    }
    if (safeSummary !== null) {
      requireText(safeSummary, 'Tool result safe summary', 240);
      if (
        /@|https?:\/\/|signature=/i.test(safeSummary) ||
        /[\u0000-\u001f\u007f]/.test(safeSummary)
      ) {
        throw new Error('Tool result safe summary contains unsafe text');
      }
    }
    return inTransaction(this.pool, async (client) => {
      const dispatch = (await client.query(
        `SELECT *
           FROM business_platform.dispatch_outbox
          WHERE dispatch_id = $1
          FOR UPDATE`,
        [dispatchId],
      )).rows[0];
      if (!dispatch) throw new Error('Business dispatch not found');
      const existing = (await client.query(
        `SELECT result_id, execution_id, outcome
           FROM business_platform.result_receipt
          WHERE dispatch_id = $1 OR execution_id = $2`,
        [dispatchId, executionId],
      )).rows[0];
      if (existing) {
        if (
          existing.result_id !== resultId ||
          existing.execution_id !== executionId ||
          existing.outcome !== outcome
        ) {
          throw new Error('Business tool result receipt conflict');
        }
        return { duplicate: true, outcome };
      }
      await client.query(
        `INSERT INTO business_platform.result_receipt (
             result_id, dispatch_id, execution_id, outcome, response_sha256
         )
         VALUES ($1, $2, $3, $4, $5)`,
        [resultId, dispatchId, executionId, outcome, responseSha256],
      );
      const mapping = {
        succeeded: ['completed', 'completed', 'completed'],
        rejected: ['rejected', 'failed', 'failed'],
        outcome_unknown: ['waiting_result', 'failed', 'failed'],
        failed_readback: ['failed', 'failed', 'failed'],
        blocked: ['blocked', 'failed', 'failed'],
      }[outcome];
      await client.query(
        `UPDATE business_platform.dispatch_outbox
            SET status = $2, completed_at = now()
          WHERE dispatch_id = $1`,
        [dispatchId, mapping[1]],
      );
      await client.query(
        `UPDATE business_platform.business_card
            SET status = $2, updated_at = now()
          WHERE card_id = $1`,
        [dispatch.card_id, mapping[0]],
      );
      if (outcome === 'outcome_unknown') {
        const dispatchBytes = await this.encryptedStore.read(
          client,
          dispatch.payload_id,
        );
        const dispatchPayload = JSON.parse(dispatchBytes.toString('utf8'));
        const readback = readbackReference(
          dispatchPayload.toolName,
          dispatchPayload.plan,
        );
        const safetyEventId = crypto.randomUUID();
        await client.query(
          `INSERT INTO business_platform.safety_event (
               safety_event_id, dispatch_id, execution_id, card_id, kind,
               status, readback_reference, evidence_sha256
           )
           VALUES ($1, $2, $3, $4, 'outcome_unknown', 'open',
                   $5::jsonb, $6)`,
          [
            safetyEventId,
            dispatchId,
            executionId,
            dispatch.card_id,
            readback,
            responseSha256,
          ],
        );
        await this.audit(client, {
          entityType: 'safety_event',
          entityId: safetyEventId,
          eventCode: 'outcome_unknown_opened',
          actorRole: 'business_platform',
          metadata: {
            dispatchId,
            executionId,
            readbackKind: readback.kind,
          },
        });
      }
      await this.audit(client, {
        entityType: 'tool_result',
        entityId: resultId,
        eventCode: `tool_result_${outcome}`,
        actorRole: 'tool_factory_result_receiver',
        metadata: {
          dispatchId,
          executionId,
          cardId: dispatch.card_id,
          responseSha256,
        },
      });
      return {
        duplicate: false,
        outcome,
        safeSummary: safeSummary ?? outcome,
      };
    });
  }

  async updateSafetyEvent({
    safetyEventId,
    action,
    actorRole,
    reason,
  }) {
    if (!['request_readback', 'confirm_applied', 'confirm_not_applied']
      .includes(action)) {
      throw new Error('Safety event action invalid');
    }
    requireText(actorRole, 'Safety event actor role', 80);
    requireText(reason, 'Safety event reason', 2000);
    return inTransaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT *
           FROM business_platform.safety_event
          WHERE safety_event_id = $1
          FOR UPDATE`,
        [safetyEventId],
      )).rows[0];
      if (!row) throw new Error('Safety event not found');
      if (row.status === 'closed') {
        throw new Error('Safety event is closed');
      }
      const next = {
        request_readback: 'readback_requested',
        confirm_applied: 'confirmed_applied',
        confirm_not_applied: 'confirmed_not_applied',
      }[action];
      const terminal = action !== 'request_readback';
      await client.query(
        `UPDATE business_platform.safety_event
            SET status = $2,
                resolution_reason_sha256 = $3,
                updated_at = now(),
                resolved_at = CASE WHEN $4 THEN now() ELSE resolved_at END
          WHERE safety_event_id = $1`,
        [
          safetyEventId,
          next,
          sha256Bytes(Buffer.from(reason)),
          terminal,
        ],
      );
      if (terminal) {
        await client.query(
          `UPDATE business_platform.business_card
              SET status = CASE
                    WHEN $2 = 'confirmed_applied' THEN 'completed'
                    ELSE 'blocked'
                  END,
                  updated_at = now()
            WHERE card_id = $1`,
          [row.card_id, next],
        );
      }
      await this.audit(client, {
        entityType: 'safety_event',
        entityId: safetyEventId,
        eventCode: `safety_${next}`,
        actorRole,
        metadata: {
          dispatchId: row.dispatch_id,
          executionId: row.execution_id,
          automatic_retry_allowed: false,
        },
      });
      return {
        safetyEventId,
        status: next,
        automaticRetryAllowed: false,
      };
    });
  }
}
