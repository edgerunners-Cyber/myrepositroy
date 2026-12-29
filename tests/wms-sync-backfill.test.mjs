import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WMS_SCHEMA_VERSION,
  WmsSyncService,
} from '../lib/wms/core/sync-service.mjs';

const context = {
  providerCode: 'boostware',
  sourceAccountId: '00000000-0000-0000-0000-000000000001',
  adapterVersion: 'test',
};
const hash = 'a'.repeat(64);

test('concurrent WMS sync is rejected before creating a run', async () => {
  const service = Object.create(WmsSyncService.prototype);
  service.clock = () => Date.parse('2026-12-29T00:00:00.000Z');
  const queries = [];
  let released = null;
  const client = {
    query: async (sql) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: false }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    release: (destroy) => {
      released = destroy;
    },
  };
  service.pool = {
    connect: async () => client,
  };
  await assert.rejects(
    () => service.syncSnapshot({
      sourceAccountId: '00000000-0000-4000-8000-000000000001',
      dataset: 'inventory_balance',
    }),
    (error) => error.code === 'WMS_SYNC_IN_PROGRESS',
  );
  assert.equal(
    queries.some((sql) => sql.includes('INSERT INTO wms.sync_run')),
    false,
  );
  assert.equal(queries.length, 1);
  assert.equal(released, false);
});

test('current observation is state baseline even without a change event', async () => {
  const service = Object.create(WmsSyncService.prototype);
  const client = {
    query: async (sql) => {
      if (sql.includes('FROM wms.change_event')) return { rows: [] };
      return {
        rows: [{
          record_key: 'order-1',
          record_hash: hash,
          schema_version: 1,
        }],
      };
    },
  };
  const states = await service.loadLatestStates(client, {
    sourceAccountId: context.sourceAccountId,
    dataset: 'outbound_order',
  });
  assert.deepEqual(states.get('order-1'), {
    record_key: 'order-1',
    change_kind: 'observed',
    current_hash: hash,
    previous_hash: null,
    observation_schema_version: 1,
  });
});

test('same-hash schema 1 observation is backfilled once without a change event', async () => {
  const service = Object.create(WmsSyncService.prototype);
  let inserts = 0;
  service.insertObservations = async () => {
    inserts += 1;
    return 3;
  };
  const root = {
    recordKey: 'order-1',
    recordHash: hash,
    observations: [],
  };
  const input = {
    root,
    context,
    dataset: 'outbound_order',
    runId: 'run-1',
    sourceEndpoint: 'test',
    sourceObjectSha256: hash,
    fetchedAt: '2026-12-28T05:00:00.000Z',
  };
  const old = {
    change_kind: 'observed',
    current_hash: hash,
    observation_schema_version: 1,
  };
  assert.equal(service.needsSchemaBackfill('outbound_order', old), true);
  assert.equal(
    service.needsSchemaBackfill('shipment_package', old),
    false,
  );
  const first = await service.applyOneRoot({}, {
    ...input,
    latest: old,
  });
  assert.equal(first.outcome, 'backfilled');
  assert.equal(first.backfilledCount, 1);
  assert.equal(first.createdCount, undefined);
  assert.equal(first.updatedCount, undefined);

  const current = {
    ...old,
    observation_schema_version: WMS_SCHEMA_VERSION,
  };
  assert.equal(service.needsSchemaBackfill('outbound_order', current), false);
  const second = await service.applyOneRoot({}, {
    ...input,
    latest: current,
  });
  assert.deepEqual(second, { outcome: 'unchanged', inserted: 0 });
  assert.equal(inserts, 1);
});

test('backfill-only batch writes observations but no change_event or business counters', async () => {
  const service = Object.create(WmsSyncService.prototype);
  service.insertPreparedObservationRows = async () => 2;
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  const result = await service.tryPersistRootBatch(client, {
    items: [{
      root: { recordKey: 'order-1', recordHash: hash, observations: [] },
      sourceEndpoint: 'test',
      sourceObjectSha256: hash,
      fetchedAt: '2026-12-28T05:00:00.000Z',
      backfillOnly: true,
      changeKind: null,
      previousHash: null,
    }],
    context,
    dataset: 'outbound_order',
    runId: 'run-1',
    batchId: 0,
  });
  assert.deepEqual(result, {
    ok: true,
    inserted: 2,
    createdCount: 0,
    updatedCount: 0,
    backfilledCount: 1,
  });
  assert.equal(
    queries.some((query) => /INSERT\s+INTO\s+wms\.change_event/.test(query.sql)),
    false,
  );
});

test('completed snapshot resolves prior persistence issues for its dataset', async () => {
  const service = Object.create(WmsSyncService.prototype);
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      return { rowCount: 1 };
    },
  };
  await service.resolvePersistenceIssues(client, {
    context,
    dataset: 'return_order',
    resolvedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /rule_code = 'observation_not_persisted'/);
  assert.deepEqual(queries[0].params, [
    context.sourceAccountId,
    'return_order',
    '2026-12-28T06:00:00.000Z',
  ]);
});
