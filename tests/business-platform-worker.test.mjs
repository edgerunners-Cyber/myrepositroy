import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUSINESS_SIGNAL_ROUTES,
  BusinessPlatformWorker,
} from '../business-platform/worker.mjs';

test('business platform worker routes only declared data signals with exact scope', async () => {
  const calls = [];
  const worker = new BusinessPlatformWorker({
    pool: {
      async query(sql, params) {
        assert.match(sql, /status = 'received'/);
        assert.deepEqual(params[0], Object.keys(BUSINESS_SIGNAL_ROUTES));
        assert.equal(params[1], 50);
        return {
          rows: [
            {
              signal_id: '00000000-0000-4000-8000-000000000001',
              source_type: 'data_platform_anomaly',
              severity: 'critical',
              payload_sha256: 'a'.repeat(64),
            },
            {
              signal_id: '00000000-0000-4000-8000-000000000002',
              source_type: 'data_platform_daily_report',
              severity: 'info',
              payload_sha256: 'b'.repeat(64),
            },
          ],
        };
      },
    },
    business: {
      async createCard(input) {
        calls.push(input);
        if (calls.length === 2) {
          const error = new Error('synthetic conflict');
          error.code = '23505';
          throw error;
        }
        return { cardId: '00000000-0000-4000-8000-000000000010' };
      },
    },
  });

  const result = await worker.runOnce();
  assert.deepEqual(
    {
      inspected: result.inspected,
      routed: result.routed,
      failed: result.failed,
    },
    { inspected: 2, routed: 1, failed: 1 },
  );
  assert.deepEqual(calls[0].payload, {
    schemaVersion: 'routed-signal.v1',
    sourceType: 'data_platform_anomaly',
    signalId: '00000000-0000-4000-8000-000000000001',
    severity: 'critical',
    sourcePayloadSha256: 'a'.repeat(64),
  });
  assert.equal(calls[0].cardType, 'data_quality');
  assert.equal(calls[0].riskLevel, 'blocked');
  assert.equal(calls[0].route, 'data_platform_maintenance');
  assert.equal(calls[0].requiresApproval, false);
  assert.equal(calls[1].cardType, 'daily_review');
  assert.equal(calls[1].route, 'human_review');
  assert.deepEqual(result.failures, [{
    signalId: '00000000-0000-4000-8000-000000000002',
    code: '23505',
  }]);
});

test('business platform worker rejects unsafe batch sizes', async () => {
  const worker = new BusinessPlatformWorker({
    pool: { async query() { throw new Error('must not query'); } },
    business: { async createCard() {} },
  });
  await assert.rejects(() => worker.runOnce({ limit: 201 }), /1\.\.200/);
});
