import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BusinessPlatformWorker,
  routeBusinessSignal,
} from '../business-platform/worker.mjs';

const SHOP_ID = '8647084055408379024';
const UUID_1 = '00000000-0000-4000-8000-000000000001';

function signal(overrides = {}) {
  return {
    signalId: UUID_1,
    sourceType: 'data_platform_anomaly',
    shopId: SHOP_ID,
    severity: 'critical',
    payloadSha256: 'a'.repeat(64),
    ...overrides,
  };
}

test('business signal routing preserves data policies and explicit schemas', () => {
  assert.deepEqual(
    routeBusinessSignal({
      signal: signal(),
      payload: { arbitrary: true },
    }),
    {
      action: 'card',
      cardType: 'data_quality',
      riskLevel: 'blocked',
      policyCode: 'data_platform.anomaly.v1',
      route: 'data_platform_maintenance',
      requiresApproval: false,
      payload: {
        schemaVersion: 'routed-signal.v1',
        sourceType: 'data_platform_anomaly',
        signalId: UUID_1,
        severity: 'critical',
        sourcePayloadSha256: 'a'.repeat(64),
      },
      summary: 'Data platform anomaly requires maintenance review',
    },
  );

  const daily = routeBusinessSignal({
    signal: signal({
      sourceType: 'data_platform_daily_report',
      severity: 'error',
    }),
    payload: {},
  });
  assert.equal(daily.cardType, 'daily_review');
  assert.equal(daily.route, 'human_review');
  assert.equal(daily.riskLevel, 'medium');
  assert.equal(daily.requiresApproval, false);

  for (const [sourceType, schemaVersion, cardType, policyCode] of [
    ['data_ticket', 'data-ticket.v1', 'data_quality', 'business.ticket.data.v1'],
    [
      'exception_ticket',
      'exception-ticket.v1',
      'order_exception',
      'business.ticket.exception.v1',
    ],
    ['tool_result', 'tool-result.v1', 'data_quality', 'business.tool_result.review.v1'],
  ]) {
    const routed = routeBusinessSignal({
      signal: signal({ sourceType, severity: 'warning' }),
      payload: { schemaVersion, privateField: 'must not be copied' },
    });
    assert.equal(routed.action, 'card');
    assert.equal(routed.cardType, cardType);
    assert.equal(routed.policyCode, policyCode);
    assert.equal(routed.route, 'human_review');
    assert.equal(routed.riskLevel, 'medium');
    assert.equal(routed.requiresApproval, false);
    assert.deepEqual(Object.keys(routed.payload), [
      'schemaVersion',
      'sourceType',
      'signalId',
      'severity',
      'sourcePayloadSha256',
    ]);
  }
});

test('operator command signals match the operator API routing contract', () => {
  const expected = {
    'customer.review': [
      'customer_request',
      'Operator requested customer-service review',
    ],
    'order.review': [
      'order_exception',
      'Operator requested order exception review',
    ],
    'warehouse.review': [
      'warehouse_operation',
      'Operator requested warehouse operation review',
    ],
    'data.review': ['data_quality', 'Operator requested data quality review'],
    'daily.review': ['daily_review', 'Operator requested daily business review'],
  };

  for (const [command, [cardType, summary]] of Object.entries(expected)) {
    const routed = routeBusinessSignal({
      signal: signal({
        sourceType: 'external_command',
        severity: 'warning',
      }),
      payload: {
        schemaVersion: 'operator-command.v1',
        command,
        shopId: SHOP_ID,
        referenceId: '12345678',
        unexpected: 'must not be copied',
      },
    });
    assert.equal(routed.action, 'card');
    assert.equal(routed.cardType, cardType);
    assert.equal(routed.riskLevel, 'low');
    assert.equal(routed.policyCode, `operator.command.v1.${command}`);
    assert.equal(routed.route, 'human_review');
    assert.equal(routed.requiresApproval, false);
    assert.equal(routed.summary, summary);
    assert.deepEqual(routed.payload, {
      schemaVersion: 'operator-command.v1',
      command,
      shopId: SHOP_ID,
      referenceId: '12345678',
    });
  }

  assert.deepEqual(
    routeBusinessSignal({
      signal: signal({ sourceType: 'external_command', shopId: '999' }),
      payload: {
        schemaVersion: 'operator-command.v1',
        command: 'order.review',
        shopId: SHOP_ID,
        referenceId: '12345678',
      },
    }),
    { action: 'failed', code: 'BUSINESS_SIGNAL_SHOP_SCOPE_INVALID' },
  );
  assert.deepEqual(
    routeBusinessSignal({
      signal: signal({ sourceType: 'external_command' }),
      payload: {
        schemaVersion: 'operator-command.v1',
        command: 'toString',
        shopId: SHOP_ID,
        referenceId: '12345678',
      },
    }),
    { action: 'failed', code: 'BUSINESS_SIGNAL_OPERATOR_COMMAND_INVALID' },
  );
  assert.deepEqual(
    routeBusinessSignal({
      signal: signal({ sourceType: 'external_command' }),
      payload: { schemaVersion: 'operator-command.v2' },
    }),
    { action: 'ignored', code: 'BUSINESS_SIGNAL_UNSUPPORTED_SCHEMA' },
  );
});

test('unknown source and schema signals are ignored without prototype routing', () => {
  assert.deepEqual(
    routeBusinessSignal({
      signal: signal({ sourceType: 'toString' }),
      payload: {},
    }),
    { action: 'ignored', code: 'BUSINESS_SIGNAL_UNSUPPORTED_SOURCE' },
  );
  assert.deepEqual(
    routeBusinessSignal({
      signal: signal({ sourceType: 'data_ticket' }),
      payload: { schemaVersion: 'data-ticket.v2' },
    }),
    { action: 'ignored', code: 'BUSINESS_SIGNAL_UNSUPPORTED_SCHEMA' },
  );
});

test('business platform worker scans all received signals and aggregates outcomes', async () => {
  const queried = [];
  let routeCallbackSeen = false;
  const rows = ['1', '2', '3', '4', '5', '6', '7', '8'].map((suffix) => ({
    signal_id: `00000000-0000-4000-8000-00000000000${suffix}`,
    source_type: suffix === '1'
      ? 'data_platform_anomaly'
      : 'data_platform_daily_report',
    shop_id: SHOP_ID,
    severity: suffix === '1' ? 'critical' : 'info',
    payload_sha256: suffix.padEnd(64, 'a'),
    received_at: `2026-01-01T00:00:0${suffix}Z`,
  }));
  const outcomes = [
    () => ({ outcome: 'carded', cardId: 'card-1', duplicate: false }),
    () => ({ outcome: 'already_carded', cardId: 'card-2', duplicate: true }),
    () => ({ outcome: 'ignored', code: 'UNSUPPORTED' }),
    () => ({ outcome: 'failed', code: 'SAFE_FAILURE' }),
    () => { throw Object.assign(new Error('token=secret'), { code: 'bad code' }); },
    () => ({ outcome: 'already_terminal', status: 'ignored' }),
    () => ({ outcome: 'already_terminal', status: 'failed' }),
    () => ({ outcome: 'unexpected' }),
  ];
  const worker = new BusinessPlatformWorker({
    pool: {
      async query(sql, params) {
        queried.push({ sql, params });
        return { rows };
      },
    },
    business: {
      async routeSignal(signalId, route) {
        const index = rows.findIndex((row) => row.signal_id === signalId);
        if (index === 0) {
          const decision = route({
            signal: {
              signalId,
              sourceType: rows[index].source_type,
              shopId: rows[index].shop_id,
              severity: rows[index].severity,
              payloadSha256: rows[index].payload_sha256,
              receivedAt: rows[index].received_at,
            },
            payload: { arbitrary: true },
          });
          routeCallbackSeen = decision.action === 'card';
        }
        return outcomes[index]();
      },
    },
  });

  const result = await worker.runOnce({ limit: 8 });
  assert.equal(routeCallbackSeen, true);
  assert.equal(queried.length, 1);
  assert.match(queried[0].sql, /WHERE status = 'received'/);
  assert.doesNotMatch(queried[0].sql, /source_type\s*=\s*ANY/);
  assert.deepEqual(queried[0].params, [8]);
  assert.deepEqual(
    {
      inspected: result.inspected,
      routed: result.routed,
      ignored: result.ignored,
      failed: result.failed,
      duplicates: result.duplicates,
    },
    {
      inspected: 8,
      routed: 2,
      ignored: 2,
      failed: 4,
      duplicates: 1,
    },
  );
  assert.deepEqual(result.cards, [
    { signalId: rows[0].signal_id, cardId: 'card-1', duplicate: false },
    { signalId: rows[1].signal_id, cardId: 'card-2', duplicate: true },
  ]);
  assert.deepEqual(result.failures, [
    { signalId: rows[3].signal_id, code: 'SAFE_FAILURE' },
    { signalId: rows[4].signal_id, code: 'BUSINESS_SIGNAL_ROUTE_FAILED' },
    { signalId: rows[6].signal_id, code: 'BUSINESS_SIGNAL_PREVIOUSLY_FAILED' },
    { signalId: rows[7].signal_id, code: 'BUSINESS_SIGNAL_ROUTE_RESULT_INVALID' },
  ]);
  assert.equal(JSON.stringify(result).includes('token=secret'), false);
});

test('business platform worker requires atomic routing and strict batch sizes', async () => {
  assert.throws(
    () => new BusinessPlatformWorker({
      pool: { async query() { return { rows: [] }; } },
      business: {},
    }),
    /requires business\.routeSignal/,
  );

  let calls = 0;
  const worker = new BusinessPlatformWorker({
    pool: {
      async query(sql, params) {
        calls += 1;
        assert.match(sql, /WHERE status = 'received'/);
        assert.deepEqual(params, [50]);
        return { rows: [] };
      },
    },
    business: { async routeSignal() {} },
  });
  assert.deepEqual(await worker.runOnce(), {
    inspected: 0,
    routed: 0,
    ignored: 0,
    failed: 0,
    duplicates: 0,
    cards: [],
    failures: [],
  });
  assert.equal(calls, 1);

  for (const limit of [0, 201, 1.5, 'invalid', null]) {
    await assert.rejects(() => worker.runOnce({ limit }), /1\.\.200/);
  }
  assert.equal(calls, 1);
});

test('business platform worker expires due approvals after routing', async () => {
  const calls = [];
  const worker = new BusinessPlatformWorker({
    pool: {
      async query() {
        calls.push('signals');
        return { rows: [] };
      },
    },
    business: {
      async routeSignal() {
        calls.push('route');
      },
      async expireDueApprovals({ limit }) {
        calls.push(`expire:${limit}`);
        return {
          inspected: 1,
          expired: 1,
          approvalIds: ['00000000-0000-4000-8000-000000000010'],
        };
      },
    },
  });

  const result = await worker.runOnce({ limit: 7 });
  assert.deepEqual(calls, ['signals', 'expire:7']);
  assert.deepEqual(result.approvalExpiry, {
    inspected: 1,
    expired: 1,
    approvalIds: ['00000000-0000-4000-8000-000000000010'],
  });
});
