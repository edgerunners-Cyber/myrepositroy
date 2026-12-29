import assert from 'node:assert/strict';
import test from 'node:test';
import {
  idsToRefresh,
  resolveDetailConcurrency,
} from '../lib/wms/core/detail-refresh-policy.mjs';

test('detail refresh defaults to manifest concurrency without exceeding four', () => {
  const maximum = 4;
  assert.equal(resolveDetailConcurrency(null, maximum), maximum);
  assert.equal(resolveDetailConcurrency(4, maximum), 4);
  assert.throws(() => resolveDetailConcurrency(5, maximum), /between 1 and 4/);
});

test('partial detail run never counts as completed refresh', async () => {
  let capturedSql = '';
  const pool = {
    query: async (sql) => {
      capturedSql = sql;
      return { rows: [{ external_id: 'record-1' }] };
    },
  };

  assert.deepEqual(
    await idsToRefresh(pool, 'source-1', 'outbound_order'),
    ['record-1'],
  );
  assert.match(capturedSql, /AND run\.status = 'succeeded'/);
  assert.doesNotMatch(capturedSql, /run\.status IN/);
});

test('detail refresh skips unchanged completed records but retries newer changes', async () => {
  let capturedSql = '';
  const pool = {
    query: async (sql) => {
      capturedSql = sql;
      return {
        rows: [
          { external_id: 'unchanged-completed' },
          { external_id: 'newer-change' },
          { external_id: '' },
        ],
      };
    },
  };

  assert.deepEqual(
    await idsToRefresh(pool, 'source-1', 'asn'),
    ['unchanged-completed', 'newer-change'],
  );
  assert.match(capturedSql, /stage\.staged_at >= latest\.fetched_at/);
  assert.match(capturedSql, /latest\.change_kind <> 'removed'/);
});

test('detail refresh drains the oldest pending changes first', async () => {
  let capturedSql = '';
  const pool = {
    query: async (sql) => {
      capturedSql = sql;
      return { rows: [] };
    },
  };

  await idsToRefresh(pool, 'source-1', 'outbound_order');
  assert.match(
    capturedSql,
    /ORDER BY MIN\(pending\.fetched_at\), pending\.external_id/,
  );
  assert.match(capturedSql, /GROUP BY pending\.external_id/);
});
