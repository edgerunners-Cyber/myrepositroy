import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  AUTHORITATIVE_FULL_SNAPSHOT_STREAMS,
  authoritativeRecordKey,
  finalizeAuthoritativeFullSnapshot,
  reconcileAuthoritativeSnapshot,
  reconcileAuthoritativeFullSnapshot,
  supportsAuthoritativeFullSnapshot,
} from '../lib/full-snapshot-reconciliation.mjs';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function state(recordKey, overrides = {}) {
  return {
    record_key: recordKey,
    entity: { shop_id: 'shop-sg', product_id: recordKey },
    record_hash: HASH_A,
    first_seen_at: new Date('2026-12-20T00:00:00Z'),
    last_run_id: '10000000-0000-0000-0000-000000000001',
    source_object_sha256: 'c'.repeat(64),
    entity_present: true,
    absent_since: null,
    absent_run_id: null,
    ...overrides,
  };
}

function observed(recordKey, hash = HASH_A) {
  return {
    record_key: recordKey,
    entity: { shop_id: 'shop-sg', product_id: recordKey },
    record_hash: hash,
    source_object_sha256: 'd'.repeat(64),
  };
}

test('only authoritative full-catalog streams are enrolled for deletion', () => {
  assert.deepEqual(
    Object.keys(AUTHORITATIVE_FULL_SNAPSHOT_STREAMS).sort(),
    ['shop.sg.inventory', 'shop.sg.products', 'shop.sg.skus'],
  );
  assert.equal(supportsAuthoritativeFullSnapshot('shop.sg.orders'), false);
  assert.equal(supportsAuthoritativeFullSnapshot('ads.account.campaigns'), false);
});

test('full snapshot keys use every declared identity column', () => {
  assert.deepEqual(
    authoritativeRecordKey('shop.sg.inventory', {
      shop_id: 'shop-sg',
      product_id: 'p1',
      sku_id: 's1',
      warehouse_id: 'w1',
    }),
    {
      recordKey: 'shop-sg|p1|s1|w1',
      entity: {
        shop_id: 'shop-sg',
        product_id: 'p1',
        sku_id: 's1',
        warehouse_id: 'w1',
      },
    },
  );
});

test('complete snapshot [A,B] -> [A] emits exactly one disappearance for B', () => {
  const result = reconcileAuthoritativeSnapshot({
    streamKey: 'shop.sg.products',
    states: [state('A'), state('B')],
    observed: [observed('A')],
    runId: '20000000-0000-0000-0000-000000000002',
    observedAt: '2026-12-28T10:00:00Z',
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].recordKey, 'B');
  assert.equal(result.events[0].classification, 'entity_disappeared');
  assert.equal(result.stateUpdates.length, 1);
  assert.equal(result.stateUpdates[0].recordKey, 'B');
  assert.equal(result.stateUpdates[0].entityPresent, false);
  assert.equal(result.stateUpdates[0].absentRunId, '20000000-0000-0000-0000-000000000002');
});

test('already absent records do not emit duplicate disappearance events', () => {
  const result = reconcileAuthoritativeSnapshot({
    streamKey: 'shop.sg.products',
    states: [
      state('A'),
      state('B', {
        entity_present: false,
        absent_since: new Date('2026-12-27T10:00:00Z'),
        absent_run_id: '10000000-0000-0000-0000-000000000001',
      }),
    ],
    observed: [observed('A')],
    runId: '20000000-0000-0000-0000-000000000002',
    observedAt: '2026-12-28T10:00:00Z',
  });
  assert.equal(result.events.length, 0);
  assert.equal(result.stateUpdates.length, 0);
});

test('a previously absent record reappearing emits reappearance evidence', () => {
  const result = reconcileAuthoritativeSnapshot({
    streamKey: 'shop.sg.products',
    states: [
      state('A'),
      state('B', {
        entity_present: false,
        absent_since: new Date('2026-12-27T10:00:00Z'),
        absent_run_id: '10000000-0000-0000-0000-000000000001',
      }),
    ],
    observed: [observed('A'), observed('B', HASH_B)],
    runId: '20000000-0000-0000-0000-000000000002',
    observedAt: '2026-12-28T10:00:00Z',
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].recordKey, 'B');
  assert.equal(result.events[0].classification, 'entity_reappeared');
  assert.equal(result.events[0].previousHash, HASH_A);
  assert.equal(result.events[0].currentHash, HASH_B);
  assert.equal(result.stateUpdates[0].entityPresent, true);
  assert.equal(result.stateUpdates[0].absentSince, null);
  assert.equal(result.stateUpdates[0].absentRunId, null);
});

test('a reappearing record merges current keys into the complete previous entity', () => {
  const result = reconcileAuthoritativeSnapshot({
    streamKey: 'shop.sg.products',
    states: [
      state('A'),
      state('B', {
        entity: {
          shop_id: 'shop-sg',
          product_id: 'B',
          title: 'Retained product title',
          status: 'ACTIVE',
        },
        entity_present: false,
        absent_since: new Date('2026-12-27T10:00:00Z'),
        absent_run_id: '10000000-0000-0000-0000-000000000001',
      }),
    ],
    observed: [
      observed('A'),
      {
        record_key: 'B',
        entity: { shop_id: 'shop-sg', product_id: 'B' },
        record_hash: HASH_B,
        source_object_sha256: 'e'.repeat(64),
      },
    ],
    runId: '20000000-0000-0000-0000-000000000002',
    observedAt: '2026-12-28T10:00:00Z',
  });
  const expectedEntity = {
    shop_id: 'shop-sg',
    product_id: 'B',
    title: 'Retained product title',
    status: 'ACTIVE',
  };
  assert.deepEqual(result.events[0].entity, expectedEntity);
  assert.deepEqual(result.stateUpdates[0].entity, expectedEntity);
});

function recordingClient({ observedCounts = {} } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('SELECT count(*)::integer AS observed_count')) {
        return {
          rows: [{ observed_count: observedCounts[params[0]] ?? 0 }],
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test('identity-incomplete snapshots atomically fail every enrolled stream', async () => {
  const client = recordingClient();
  const streamKeys = [
    'shop.sg.products',
    'shop.sg.skus',
    'shop.sg.inventory',
  ];
  const result = await finalizeAuthoritativeFullSnapshot(client, {
    streamKeys,
    runId: '20000000-0000-0000-0000-000000000002',
    metadata: { mode: 'authoritative_full_catalog' },
    identityFailureCount: 1,
  });
  assert.equal(result.complete, false);
  assert.equal(result.failureReason, 'authoritative_snapshot_identity_incomplete');
  const failedUpdates = client.calls.filter((call) =>
    call.sql.includes("SET status = 'failed'"),
  );
  assert.equal(failedUpdates.length, streamKeys.length);
  assert.deepEqual(
    failedUpdates.map((call) => call.params[0]).sort(),
    [...streamKeys].sort(),
  );
  assert.equal(
    client.calls.some((call) => call.sql.includes('AS observed_count')),
    false,
  );
});

test('any incomplete stream forces all streams to failed instead of completed', async () => {
  const client = recordingClient({
    observedCounts: {
      'shop.sg.products': 0,
      'shop.sg.skus': 1,
      'shop.sg.inventory': 1,
    },
  });
  const streamKeys = [
    'shop.sg.products',
    'shop.sg.skus',
    'shop.sg.inventory',
  ];
  const result = await finalizeAuthoritativeFullSnapshot(client, {
    streamKeys,
    runId: '20000000-0000-0000-0000-000000000002',
    metadata: { mode: 'authoritative_full_catalog' },
  });
  assert.equal(result.complete, false);
  assert.deepEqual(result.incompleteStreams, ['shop.sg.products']);
  const globalFailureUpdates = client.calls.filter((call) => {
    if (!call.sql.includes("SET status = 'failed'")) return false;
    const payload = JSON.parse(call.params[2]);
    return payload.failure_reason === 'authoritative_snapshot_incomplete_fail_closed';
  });
  assert.equal(globalFailureUpdates.length, streamKeys.length);
});

test('reconciliation only consumes a snapshot whose ingestion run succeeded', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  };
  const result = await reconcileAuthoritativeFullSnapshot(
    client,
    { streamKey: 'shop.sg.products' },
    '2026-12-28T10:00:00Z',
  );
  assert.deepEqual(result, { checked: true, events: 0, runId: null });
  assert.match(calls[0].sql, /ingestion_run\.status = 'succeeded'/);
});

test('product collector finalizes the authoritative snapshot before success bookkeeping', () => {
  const source = fs.readFileSync(
    new URL('../scripts/collect-products.mjs', import.meta.url),
    'utf8',
  );
  const snapshotFinalization = source.indexOf(
    'finalizeAuthoritativeFullSnapshot(client, {',
  );
  const cursorAdvance = source.indexOf(
    "INSERT INTO meta.collection_cursor",
  );
  const successAcknowledgement = source.indexOf("status: 'succeeded'");
  assert.ok(snapshotFinalization >= 0);
  assert.ok(cursorAdvance > snapshotFinalization);
  assert.ok(successAcknowledgement > cursorAdvance);
  assert.match(source, /if \(!snapshotOutcome\.complete\)/);
  assert.match(source, /snapshotError\.code = snapshotOutcome\.failureReason/);
});

test('empty authoritative snapshots fail closed and never delete the catalog', () => {
  assert.throws(
    () => reconcileAuthoritativeSnapshot({
      streamKey: 'shop.sg.products',
      states: [state('A')],
      observed: [],
      runId: '20000000-0000-0000-0000-000000000002',
      observedAt: '2026-12-28T10:00:00Z',
    }),
    /at least one observed record/,
  );
});

test('does not infer disappearance without an authoritative run id and time', () => {
  assert.throws(
    () => reconcileAuthoritativeSnapshot({
      streamKey: 'shop.sg.products',
      states: [state('A')],
      observed: [observed('A')],
      runId: null,
      observedAt: '2026-12-28T10:00:00Z',
    }),
    /requires runId and observedAt/,
  );
});
