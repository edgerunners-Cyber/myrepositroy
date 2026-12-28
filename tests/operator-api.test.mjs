import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  OperatorApiError,
  OperatorApiService,
  createOperatorApiServer,
} from '../lib/operator-api.mjs';
import {
  createOperatorApiApplication,
  parsePort,
} from '../scripts/operator-api.mjs';
import { projectRoot } from '../lib/runtime.mjs';

class OperatorRequestMemoryPool {
  constructor() {
    this.rows = new Map();
    this.approvalShops = new Map();
    this.safetyEventShops = new Map();
    this.failNextComplete = false;
    this.failNextFailurePersist = false;
  }

  registerApproval(approvalId, shopId) {
    this.approvalShops.set(approvalId, shopId);
  }

  registerSafetyEvent(safetyEventId, shopId) {
    this.safetyEventShops.set(safetyEventId, shopId);
  }

  async query(sql, parameters = []) {
    if (sql.trim() === 'SELECT 1') {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO business_platform.operator_request')) {
      const [requestKey, operation, requestSha256] = parameters;
      if (this.rows.has(requestKey)) {
        return { rows: [], rowCount: 0 };
      }
      this.rows.set(requestKey, {
        request_key: requestKey,
        operation,
        request_sha256: requestSha256,
        status: 'processing',
        response: null,
        error_code: null,
        failure_http_status: null,
        created_at: new Date(),
        completed_at: null,
      });
      return { rows: [{ request_key: requestKey }], rowCount: 1 };
    }
    if (sql.includes('SELECT request_sha256, status, response')) {
      const row = this.rows.get(parameters[0]);
      return {
        rows: row
          ? [{
            ...row,
            processing_expired: row.status === 'processing'
              && row.created_at.getTime() <= Date.now() - 5 * 60 * 1000,
          }]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.includes("SET status = 'completed'")) {
      if (this.failNextComplete) {
        this.failNextComplete = false;
        throw new Error('post-step completion failed');
      }
      const row = this.rows.get(parameters[0]);
      if (!row || row.status !== 'processing') {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'completed';
      row.response = parameters[1];
      row.error_code = null;
      row.failure_http_status = null;
      row.completed_at = new Date();
      return {
        rows: [{ request_key: row.request_key, status: row.status }],
        rowCount: 1,
      };
    }
    if (sql.includes("SET status = 'failed'")) {
      if (this.failNextFailurePersist) {
        this.failNextFailurePersist = false;
        throw new Error('failure persistence unavailable');
      }
      const [requestKey, errorCode, httpStatus] = parameters;
      const row = this.rows.get(requestKey);
      if (!row || row.status !== 'processing') {
        return { rows: [], rowCount: 0 };
      }
      row.status = 'failed';
      row.response = null;
      row.error_code = errorCode;
      row.failure_http_status = httpStatus;
      row.completed_at = new Date();
      return {
        rows: [{ request_key: row.request_key, status: row.status }],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT status, error_code, failure_http_status')) {
      const row = this.rows.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (
      sql.includes('FROM business_platform.approval_request a')
      && sql.includes('COALESCE(c.shop_id, s.shop_id)')
    ) {
      const [approvalId, allowedShopIds] = parameters;
      const shopId = this.approvalShops.get(approvalId);
      const visible = typeof shopId === 'string' && allowedShopIds.includes(shopId);
      return { rows: visible ? [{ '?column?': 1 }] : [], rowCount: visible ? 1 : 0 };
    }
    if (
      sql.includes('FROM business_platform.safety_event e')
      && sql.includes('COALESCE(c.shop_id, s.shop_id)')
    ) {
      const [safetyEventId, allowedShopIds] = parameters;
      const shopId = this.safetyEventShops.get(safetyEventId);
      const visible = typeof shopId === 'string' && allowedShopIds.includes(shopId);
      return { rows: visible ? [{ '?column?': 1 }] : [], rowCount: visible ? 1 : 0 };
    }
    if (sql.includes('FROM business_platform.approval_request')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM business_platform.safety_event')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM business_platform.result_receipt')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM business_platform.business_card')) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected operator test query: ${sql}`);
  }
}

function requestKey() {
  return `operator-${crypto.randomUUID()}`;
}

async function startServer(service) {
  const context = createOperatorApiServer({ service });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      context.server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      context.server.off('error', onError);
      resolve();
    };
    context.server.once('error', onError);
    context.server.once('listening', onListening);
    context.server.listen(0, '127.0.0.1');
  });
  const address = context.server.address();
  return {
    ...context,
    port: address.port,
    close: () => new Promise((resolve) => {
      context.server.close(resolve);
      context.server.closeAllConnections?.();
    }),
  };
}

async function postJson(port, pathname, body, {
  key = requestKey(),
  csrfToken,
  operatorRequest = '1',
  origin = true,
} = {}) {
  const host = `127.0.0.1:${port}`;
  return fetch(`http://${host}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
      'X-Operator-Request': operatorRequest,
      'X-CSRF-Token': csrfToken,
      ...(origin ? { Origin: `http://${host}` } : {}),
      Connection: 'close',
    },
    body: JSON.stringify(body),
  });
}

function approvalRequest() {
  const approvalId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  return {
    approvalId,
    body: {
      decision: 'approved',
      expectedCardSha256: 'a'.repeat(64),
      expectedExpiresAt: expiresAt,
      reason: '核对卡片哈希、到期时间和候选依据后批准',
    },
  };
}

test('operator API exact approval is idempotent and binds every decision field', async () => {
  const pool = new OperatorRequestMemoryPool();
  const calls = [];
  const business = {
    async decideApproval(input) {
      calls.push(input);
      return {
        approvalId: input.approvalId,
        decision: input.decision,
        outcome: input.decision,
        dispatchId: crypto.randomUUID(),
      };
    },
  };
  const service = new OperatorApiService({ pool, business });
  const server = await startServer(service);
  try {
    const { approvalId, body } = approvalRequest();
    pool.registerApproval(approvalId, '8647084055408379024');
    const key = requestKey();
    const pathname = `/api/approvals/${approvalId}/decision`;

    const first = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.result.approvalId, approvalId);
    assert.equal(calls.length, 1);
    assert.deepEqual(
      {
        approvalId: calls[0].approvalId,
        decision: calls[0].decision,
        actorRole: calls[0].actorRole,
        reason: calls[0].reason,
        expectedCardSha256: calls[0].expectedCardSha256,
        expectedExpiresAt: calls[0].expectedExpiresAt,
      },
      {
        approvalId,
        decision: body.decision,
        actorRole: 'operator',
        reason: body.reason,
        expectedCardSha256: body.expectedCardSha256,
        expectedExpiresAt: body.expectedExpiresAt,
      },
    );

    const duplicate = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), firstBody);
    assert.equal(calls.length, 1);

    const conflict = await postJson(server.port, pathname, {
      ...body,
      reason: '不同原因不能复用同一幂等键',
    }, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), {
      ok: false,
      code: 'OPERATOR_IDEMPOTENCY_CONFLICT',
    });
    assert.equal(calls.length, 1);
  } finally {
    await server.close();
  }
});

test('operator API rejects missing CSRF before calling business platform', async () => {
  const pool = new OperatorRequestMemoryPool();
  let calls = 0;
  const business = {
    async decideApproval() {
      calls += 1;
      throw new Error('must not be called');
    },
  };
  const service = new OperatorApiService({ pool, business });
  const server = await startServer(service);
  try {
    const { approvalId, body } = approvalRequest();
    const response = await postJson(
      server.port,
      `/api/approvals/${approvalId}/decision`,
      body,
      {
        csrfToken: server.csrfToken,
        operatorRequest: '0',
      },
    );
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      ok: false,
      code: 'OPERATOR_CSRF_INVALID',
    });
    assert.equal(calls, 0);
    assert.equal(pool.rows.size, 0);
  } finally {
    await server.close();
  }
});

test('expired processing lease becomes safe failed state and never retries business work', async () => {
  const pool = new OperatorRequestMemoryPool();
  const service = new OperatorApiService({
    pool,
    business: { async decideApproval() {} },
  });
  const key = requestKey();
  const request = { boundary: 'lease-test' };

  const begun = await service.beginRequest({
    key,
    operation: 'approval.decision',
    request,
  });
  assert.equal(begun.duplicate, false);
  pool.rows.get(key).created_at = new Date(Date.now() - 6 * 60 * 1000);

  await assert.rejects(
    service.beginRequest({
      key,
      operation: 'approval.decision',
      request,
    }),
    (error) => error.code === 'OPERATOR_REQUEST_ABANDONED'
      && error.requiresOperations === true,
  );
  assert.equal(pool.rows.get(key).status, 'failed');
  assert.equal(pool.rows.get(key).error_code, 'OPERATOR_REQUEST_ABANDONED');
});

test('operator API persists only a safe failure and replays it without retrying', async () => {
  const pool = new OperatorRequestMemoryPool();
  const operationSignals = [];
  let calls = 0;
  const business = {
    async decideApproval() {
      calls += 1;
      const error = new Error('buyer@example.test secret payload');
      error.code = 'E_SECRET_PAYLOAD';
      throw error;
    },
  };
  const operations = {
    async receiveSignal(signal) {
      operationSignals.push(signal);
      return { duplicate: false };
    },
  };
  const service = new OperatorApiService({
    pool,
    business,
    operations,
  });
  const server = await startServer(service);
  try {
    const { approvalId, body } = approvalRequest();
    pool.registerApproval(approvalId, '8647084055408379024');
    const key = requestKey();
    const pathname = `/api/approvals/${approvalId}/decision`;
    const first = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(first.status, 409);
    assert.deepEqual(await first.json(), {
      ok: false,
      code: 'OPERATOR_REQUEST_NOT_ACCEPTED',
    });
    const persisted = [...pool.rows.values()][0];
    assert.equal(persisted.status, 'failed');
    assert.equal(persisted.response, null);
    assert.equal(persisted.error_code, 'OPERATOR_REQUEST_NOT_ACCEPTED');
    assert.equal(persisted.failure_http_status, 409);
    assert.ok(persisted.completed_at instanceof Date);
    assert.doesNotMatch(JSON.stringify(persisted), /buyer|secret payload|E_SECRET/);
    assert.equal(operationSignals.length, 1);
    assert.doesNotMatch(
      JSON.stringify(operationSignals),
      /buyer|secret payload|E_SECRET/,
    );

    const retry = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(retry.status, 409);
    assert.deepEqual(await retry.json(), {
      ok: false,
      code: 'OPERATOR_REQUEST_NOT_ACCEPTED',
    });
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('operator API closes processing state when response completion fails', async () => {
  const pool = new OperatorRequestMemoryPool();
  let calls = 0;
  const business = {
    async decideApproval(input) {
      calls += 1;
      return {
        approvalId: input.approvalId,
        decision: 'approved',
        outcome: 'approved',
        dispatchId: null,
      };
    },
  };
  const service = new OperatorApiService({ pool, business });
  const server = await startServer(service);
  try {
    pool.failNextComplete = true;
    const { approvalId, body } = approvalRequest();
    pool.registerApproval(approvalId, '8647084055408379024');
    const key = requestKey();
    const pathname = `/api/approvals/${approvalId}/decision`;
    const first = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(first.status, 409);
    assert.equal((await first.json()).code, 'OPERATOR_REQUEST_NOT_ACCEPTED');
    const persisted = [...pool.rows.values()][0];
    assert.equal(persisted.status, 'failed');
    assert.equal(persisted.error_code, 'OPERATOR_REQUEST_NOT_ACCEPTED');

    const retry = await postJson(server.port, pathname, body, {
      key,
      csrfToken: server.csrfToken,
    });
    assert.equal(retry.status, 409);
    assert.equal((await retry.json()).code, 'OPERATOR_REQUEST_NOT_ACCEPTED');
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('operator commands remain whitelist-only and never authorize execution', async () => {
  const pool = new OperatorRequestMemoryPool();
  const signalId = crypto.randomUUID();
  const cardId = crypto.randomUUID();
  const business = {
    async decideApproval() {
      throw new Error('unexpected approval call');
    },
    async receiveSignal(input) {
      assert.equal(input.sourceType, 'external_command');
      assert.equal(input.dataset, 'operator.command');
      return { signalId, duplicate: false };
    },
    async createCard(input) {
      assert.equal(input.route, 'human_review');
      assert.equal(input.requiresApproval, false);
      assert.equal(input.cardType, 'data_quality');
      return { cardId, status: 'draft' };
    },
  };
  const service = new OperatorApiService({ pool, business });
  await assert.rejects(
    service.createCommand({
      idempotencyKey: requestKey(),
      command: 'toString',
      shopId: '8647084055408379024',
      referenceId: '123',
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_COMMAND_INVALID'
      && error.httpStatus === 400,
  );
  await assert.rejects(
    service.createCommand({
      idempotencyKey: requestKey(),
      command: 'data.review',
      shopId: '999',
      referenceId: '123',
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_SHOP_NOT_ENABLED',
  );

  const result = await service.createCommand({
    idempotencyKey: requestKey(),
    command: 'data.review',
    shopId: '8647084055408379024',
    referenceId: '123',
  });
  assert.equal(result.signalId, signalId);
  assert.equal(result.cardId, cardId);
  assert.equal(result.executionAuthorized, false);
});

test('operator safety action binds reason hash and keeps automatic retry disabled', async () => {
  const pool = new OperatorRequestMemoryPool();
  const calls = [];
  const business = {
    async decideApproval() {
      throw new Error('unexpected approval call');
    },
    async updateSafetyEvent(input) {
      calls.push(input);
      return {
        safetyEventId: input.safetyEventId,
        status: 'confirmed_not_applied',
        automaticRetryAllowed: false,
      };
    },
  };
  const service = new OperatorApiService({ pool, business });
  const safetyEventId = crypto.randomUUID();
  pool.registerSafetyEvent(safetyEventId, '8647084055408379024');
  const key = requestKey();
  const result = await service.actOnSafetyEvent({
    safetyEventId,
    idempotencyKey: key,
    action: 'confirm_not_applied',
    reason: '官方订单详情和账单均未显示执行结果',
  });
  assert.equal(result.safetyEventId, safetyEventId);
  assert.equal(result.status, 'confirmed_not_applied');
  assert.equal(result.automaticRetryAllowed, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].actorRole, 'operator');

  const stored = [...pool.rows.values()][0];
  assert.equal(stored.status, 'completed');
  assert.doesNotMatch(JSON.stringify(stored), /官方订单详情|账单/);
});

test('operator cannot decide another shop approval and gets same result as missing', async () => {
  const pool = new OperatorRequestMemoryPool();
  let calls = 0;
  const business = {
    async decideApproval() {
      calls += 1;
      throw new Error('must not be called for an unavailable approval');
    },
  };
  const service = new OperatorApiService({
    pool,
    business,
    allowedShopIds: ['8647084055408379024'],
  });
  const { approvalId, body } = approvalRequest();
  const foreignApprovalId = crypto.randomUUID();
  pool.registerApproval(foreignApprovalId, '9999999999999999999');

  await assert.rejects(
    service.decideApproval({
      approvalId: foreignApprovalId,
      idempotencyKey: requestKey(),
      decision: body.decision,
      expectedCardSha256: body.expectedCardSha256,
      expectedExpiresAt: body.expectedExpiresAt,
      reason: body.reason,
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_APPROVAL_NOT_AVAILABLE'
      && error.httpStatus === 404,
  );
  await assert.rejects(
    service.decideApproval({
      approvalId,
      idempotencyKey: requestKey(),
      decision: body.decision,
      expectedCardSha256: body.expectedCardSha256,
      expectedExpiresAt: body.expectedExpiresAt,
      reason: body.reason,
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_APPROVAL_NOT_AVAILABLE'
      && error.httpStatus === 404,
  );
  assert.equal(calls, 0);
  assert.equal(pool.rows.size, 0);
});

test('operator can decide approval for any explicitly enabled shop', async () => {
  const pool = new OperatorRequestMemoryPool();
  const calls = [];
  const business = {
    async decideApproval(input) {
      calls.push(input);
      return {
        approvalId: input.approvalId,
        decision: input.decision,
        outcome: input.decision,
        dispatchId: null,
      };
    },
  };
  const service = new OperatorApiService({
    pool,
    business,
    allowedShopIds: ['8647084055408379024', '9999999999999999999'],
  });
  const { approvalId, body } = approvalRequest();
  pool.registerApproval(approvalId, '9999999999999999999');
  const result = await service.decideApproval({
    approvalId,
    idempotencyKey: requestKey(),
    decision: body.decision,
    expectedCardSha256: body.expectedCardSha256,
    expectedExpiresAt: body.expectedExpiresAt,
    reason: body.reason,
  });
  assert.equal(result.approvalId, approvalId);
  assert.equal(calls.length, 1);
});

test('operator cannot act on another shop safety event and gets same result as missing', async () => {
  const pool = new OperatorRequestMemoryPool();
  let calls = 0;
  const business = {
    async decideApproval() {
      throw new Error('unexpected approval call');
    },
    async updateSafetyEvent() {
      calls += 1;
      throw new Error('must not be called for an unavailable safety event');
    },
  };
  const service = new OperatorApiService({ pool, business });
  const foreignSafetyEventId = crypto.randomUUID();
  pool.registerSafetyEvent(foreignSafetyEventId, '9999999999999999999');

  await assert.rejects(
    service.actOnSafetyEvent({
      safetyEventId: foreignSafetyEventId,
      idempotencyKey: requestKey(),
      action: 'confirm_not_applied',
      reason: '确认未执行',
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_SAFETY_EVENT_NOT_AVAILABLE'
      && error.httpStatus === 404,
  );
  await assert.rejects(
    service.actOnSafetyEvent({
      safetyEventId: crypto.randomUUID(),
      idempotencyKey: requestKey(),
      action: 'confirm_not_applied',
      reason: '确认未执行',
    }),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_SAFETY_EVENT_NOT_AVAILABLE'
      && error.httpStatus === 404,
  );
  assert.equal(calls, 0);
  assert.equal(pool.rows.size, 0);
});

test('foreign shop cannot replay another shop completed operator request', async () => {
  const pool = new OperatorRequestMemoryPool();
  let calls = 0;
  const business = {
    async decideApproval(input) {
      calls += 1;
      return {
        approvalId: input.approvalId,
        decision: input.decision,
        outcome: input.decision,
        dispatchId: null,
      };
    },
  };
  const ownerService = new OperatorApiService({ pool, business });
  const foreignService = new OperatorApiService({
    pool,
    business,
    allowedShopIds: ['9999999999999999999'],
  });
  const { approvalId, body } = approvalRequest();
  pool.registerApproval(approvalId, '8647084055408379024');
  const key = requestKey();
  const request = {
    approvalId,
    idempotencyKey: key,
    decision: body.decision,
    expectedCardSha256: body.expectedCardSha256,
    expectedExpiresAt: body.expectedExpiresAt,
    reason: body.reason,
  };
  await ownerService.decideApproval(request);
  await assert.rejects(
    foreignService.decideApproval(request),
    (error) => error instanceof OperatorApiError
      && error.code === 'OPERATOR_APPROVAL_NOT_AVAILABLE'
      && error.httpStatus === 404,
  );
  assert.equal(calls, 1);
});

test('operator page is data-only DOM rendering and never exposes raw HTML sinks', async () => {
  const page = await fs.readFile(
    path.join(projectRoot, 'reports', 'ops-console', 'operator.html'),
    'utf8',
  );
  assert.match(page, /name="operator-csrf" content="__CSRF_TOKEN__"/);
  assert.match(page, /textContent/);
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(page, /localStorage|sessionStorage|eval\(|new Function/);
  assert.match(page, /外部结果不明/);
  assert.match(page, /executionAuthorized=false/);
});

test('operator port parsing accepts explicit CLI and environment values only', () => {
  assert.equal(parsePort([], {}), 3210);
  assert.equal(parsePort(['--port', '4321'], {}), 4321);
  assert.equal(parsePort(['--port=4322'], {}), 4322);
  assert.equal(parsePort([], { TIKTOK_SHOP_OPERATOR_PORT: '4323' }), 4323);
  assert.throws(() => parsePort(['--port', '0'], {}), /1 to 65535/);
  assert.throws(() => parsePort(['--unknown'], {}), /Unknown operator API argument/);
});

test('operator application wires the standard local vault and business store layer', () => {
  const application = createOperatorApiApplication({
    pool: new OperatorRequestMemoryPool(),
    vault: {
      getSecret() {
        return null;
      },
      setSecret() {},
    },
  });
  assert.equal(
    application.businessEncryptedStore.table,
    'business_platform.encrypted_payload',
  );
  assert.equal(application.server.listening, false);
  assert.ok(application.operations);
  assert.ok(application.business);
});

test('operator server injects CSRF into the local page with strict response headers', async () => {
  const pool = new OperatorRequestMemoryPool();
  const service = new OperatorApiService({
    pool,
    business: {
      async decideApproval() {
        throw new Error('unexpected approval call');
      },
    },
  });
  const server = await startServer(service);
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/`, {
      headers: { Connection: 'close' },
    });
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.match(
      page,
      new RegExp(`name="operator-csrf" content="${server.csrfToken}"`),
    );
    assert.doesNotMatch(page, /__CSRF_TOKEN__/);
    assert.match(response.headers.get('content-security-policy'), /object-src 'none'/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally {
    await server.close();
  }
});

test('operator idempotency migration models processing, completed and safe failed states', async () => {
  const migration = await fs.readFile(
    path.join(
      projectRoot,
      'business-platform',
      'migrations',
      '005_operator_request_idempotency.sql',
    ),
    'utf8',
  );
  assert.match(
    migration,
    /status IN \('processing', 'completed', 'failed'\)/,
  );
  assert.match(migration, /error_code text/);
  assert.match(migration, /failure_http_status smallint/);
  assert.match(migration, /failure_http_status BETWEEN 400 AND 599/);
  assert.match(migration, /'failed'[\s\S]*response IS NULL/);
});
