import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  STREAM_DEFINITIONS,
  applyIncrementalVersions,
  buildChangeEventKey,
  classifySkuIdentityIntegrity,
  classifyFreshness,
  highestIntegritySeverity,
  inspectSourceObjectBytes,
  isOfficialToolCallFailure,
  renderDailyBrief,
  resolveFreshnessObservation,
  selectObjectsToVerify,
  shouldRunFullIntegrity,
  shouldRecoverStaleRun,
} from '../lib/ops-maintenance.mjs';
import { COMMERCE_MODULE_NAMES } from '../lib/commerce-module-projection.mjs';

const stream = STREAM_DEFINITIONS.find(
  (candidate) => candidate.streamKey === 'shop.sg.orders',
);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function observedVersion({
  hash,
  firstSeenAt,
  runId,
}) {
  return {
    shop_id: stream.accountRef,
    order_id: 'order-1',
    record_hash: hash,
    first_seen_at: firstSeenAt,
    current_run_id: runId,
    source_object_sha256: 'c'.repeat(64),
  };
}

test('A1 registry excludes finance and warehouse streams', () => {
  assert.equal(
    STREAM_DEFINITIONS.some((item) => item.streamKey.includes('finance')),
    false,
  );
  assert.equal(
    STREAM_DEFINITIONS.some((item) => item.streamKey.includes('warehouse')),
    false,
  );
  assert.equal(
    STREAM_DEFINITIONS.every((item) => item.ingestWatermarkColumn),
    true,
  );
});

test('stale-run recovery never closes a live process on heartbeat age alone', () => {
  const now = new Date('2026-12-28T09:00:00.000Z');
  assert.equal(
    shouldRecoverStaleRun({
      pid: 1234,
      pidAlive: true,
      lastHeartbeatAt: '2026-12-28T08:40:00.000Z',
      now,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStaleRun({
      pid: 1234,
      pidAlive: true,
      lastHeartbeatAt: '2026-12-28T08:59:00.000Z',
      now,
    }),
    false,
  );
});

test('stale-run recovery closes a dead PID and handles legacy runs conservatively', () => {
  const now = new Date('2026-12-28T09:00:00.000Z');
  assert.equal(
    shouldRecoverStaleRun({
      pid: 1234,
      pidAlive: false,
      lastHeartbeatAt: '2026-12-28T08:45:00.000Z',
      now,
    }),
    true,
  );
  assert.equal(
    shouldRecoverStaleRun({
      pid: null,
      lastHeartbeatAt: '2026-12-28T08:45:00.000Z',
      now,
    }),
    false,
  );
  assert.equal(
    shouldRecoverStaleRun({
      pid: null,
      lastHeartbeatAt: '2026-12-28T07:59:59.000Z',
      now,
    }),
    true,
  );
});

test('first observation establishes state without a false change event', () => {
  const row = observedVersion({
    hash: HASH_A,
    firstSeenAt: new Date('2026-12-25T01:00:00Z'),
    runId: 'run-1',
  });
  const result = applyIncrementalVersions(stream, [row], []);
  assert.equal(result.events.length, 0);
  assert.equal(result.states.length, 1);
  assert.equal(result.states[0].recordHash, HASH_A);
});

test('same hash updates nothing and a new hash emits one transition', () => {
  const firstSeenAt = new Date('2026-12-25T01:00:00Z');
  const state = {
    record_key: `${stream.accountRef}|order-1`,
    entity: {
      shop_id: stream.accountRef,
      order_id: 'order-1',
    },
    record_hash: HASH_A,
    first_seen_at: firstSeenAt,
    last_run_id: 'run-1',
    source_object_sha256: 'c'.repeat(64),
  };
  const unchanged = applyIncrementalVersions(stream, [
    observedVersion({
      hash: HASH_A,
      firstSeenAt,
      runId: 'run-2',
    }),
  ], [state]);
  assert.equal(unchanged.events.length, 0);
  assert.equal(unchanged.states.length, 0);

  const changed = applyIncrementalVersions(stream, [
    observedVersion({
      hash: HASH_B,
      firstSeenAt: new Date('2026-12-25T02:00:00Z'),
      runId: 'run-2',
    }),
  ], [state]);
  assert.equal(changed.events.length, 1);
  assert.equal(changed.events[0].previous_hash, HASH_A);
  assert.equal(changed.events[0].current_hash, HASH_B);
  assert.equal(changed.states.length, 1);
});

test('repeated transitions at different times have distinct event keys', () => {
  const makeTransition = (time, runId) => ({
    ...observedVersion({
      hash: HASH_B,
      firstSeenAt: new Date(time),
      runId,
    }),
    previous_hash: HASH_A,
    current_hash: HASH_B,
  });
  const firstKey = buildChangeEventKey(
    stream,
    makeTransition('2026-12-25T02:00:00Z', 'run-2'),
  );
  const secondKey = buildChangeEventKey(
    stream,
    makeTransition('2026-12-26T02:00:00Z', 'run-3'),
  );
  assert.notEqual(firstKey, secondKey);
});

test('freshness classification uses the registered SLA', () => {
  const now = new Date('2026-12-25T04:00:00Z');
  assert.equal(
    classifyFreshness('2026-12-25T03:00:00Z', now, 60).status,
    'fresh',
  );
  assert.equal(
    classifyFreshness('2026-12-25T02:30:00Z', now, 60).status,
    'late',
  );
  assert.equal(
    classifyFreshness('2026-12-25T01:59:59Z', now, 60).status,
    'stale',
  );
  assert.equal(classifyFreshness(null, now, 60).status, 'never');
});

test('full integrity scan is due at the 24 hour boundary', () => {
  const now = new Date('2026-12-26T00:00:00Z');
  assert.equal(shouldRunFullIntegrity(null, now), true);
  assert.equal(
    shouldRunFullIntegrity('2026-12-25T00:00:01Z', now),
    false,
  );
  assert.equal(
    shouldRunFullIntegrity('2026-12-25T00:00:00Z', now),
    true,
  );
});

test('integrity severity keeps the most serious finding', () => {
  assert.equal(highestIntegritySeverity([]), null);
  assert.equal(
    highestIntegritySeverity([
      'source_status_check_failed',
      'record_hash_mismatch',
    ]),
    'P0',
  );
  assert.equal(
    highestIntegritySeverity(['ads_response_count_mismatch']),
    'P1',
  );
});

test('only an errored official Ads tool call fails the stream', () => {
  assert.equal(isOfficialToolCallFailure('error'), true);
  assert.equal(isOfficialToolCallFailure('succeeded'), false);
  assert.equal(isOfficialToolCallFailure('empty'), false);
  assert.equal(isOfficialToolCallFailure('skipped'), false);
  assert.equal(isOfficialToolCallFailure(null), false);
});

test('SKU identity keeps historical-only official identities out of errors', () => {
  const result = classifySkuIdentityIntegrity({
    identityRows: [
      {
        shop_id: 'shop-1',
        product_id: 'product-current',
        sku_id: 'sku-current',
        in_current_catalog: true,
        in_official_order_history: true,
      },
      {
        shop_id: 'shop-1',
        product_id: 'product-removed',
        sku_id: 'sku-removed',
        in_current_catalog: false,
        in_official_order_history: true,
      },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.metrics.current_catalog_sku_count, 1);
  assert.equal(result.metrics.official_order_identity_sku_count, 2);
  assert.equal(result.metrics.historical_order_only_sku_count, 1);
  assert.equal(result.metrics.identity_conflict_count, 0);
});

test('SKU identity blocks missing IDs and one SKU mapped to multiple Products', () => {
  const result = classifySkuIdentityIntegrity({
    identityRows: [
      {
        shop_id: 'shop-1',
        product_id: 'product-a',
        sku_id: 'sku-duplicate',
        in_current_catalog: true,
        in_official_order_history: false,
      },
      {
        shop_id: 'shop-1',
        product_id: 'product-b',
        sku_id: 'sku-duplicate',
        in_current_catalog: true,
        in_official_order_history: false,
      },
    ],
    orderRows: [
      { shop_id: 'shop-1', product_id: null, sku_id: 'sku-no-product' },
      { shop_id: 'shop-1', product_id: 'product-no-sku', sku_id: null },
    ],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.findings, {
    sku_identity_missing_product_id: 1,
    sku_identity_missing_sku_id: 1,
    sku_identity_multiple_product_ids: 1,
  });
  assert.equal(result.metrics.identity_conflict_count, 3);
  assert.deepEqual(
    result.samples.find(
      (sample) => sample.code === 'sku_identity_multiple_product_ids',
    ).product_ids,
    ['product-a', 'product-b'],
  );
});

test('source object inspection checks hash, size and JSON', () => {
  const bytes = Buffer.from('{"ok":true}', 'utf8');
  const expectedSha256 = crypto
    .createHash('sha256')
    .update(bytes)
    .digest('hex');
  assert.deepEqual(
    inspectSourceObjectBytes(bytes, expectedSha256, bytes.length).codes,
    [],
  );
  assert.equal(
    inspectSourceObjectBytes(
      bytes,
      '0'.repeat(64),
      bytes.length + 1,
    ).codes.includes('source_object_hash_mismatch'),
    true,
  );
  assert.equal(
    inspectSourceObjectBytes(
      bytes,
      expectedSha256,
      bytes.length + 1,
    ).codes.includes('source_object_size_mismatch'),
    true,
  );
  const invalidJson = Buffer.from('{', 'utf8');
  const invalidSha256 = crypto
    .createHash('sha256')
    .update(invalidJson)
    .digest('hex');
  assert.deepEqual(
    inspectSourceObjectBytes(
      invalidJson,
      invalidSha256,
      invalidJson.length,
    ).codes,
    ['source_object_invalid_json'],
  );
});

test('object verification reuses only valid checks and retries failures', () => {
  const objects = [
    { sha256: HASH_A, byte_size: 10 },
    { sha256: HASH_B, byte_size: 20 },
  ];
  const checks = new Map([
    [HASH_A, {
      status: 'ok',
      actual_sha256: HASH_A,
      actual_byte_size: 10,
    }],
    [HASH_B, {
      status: 'error',
      actual_sha256: null,
      actual_byte_size: null,
    }],
  ]);
  assert.deepEqual(
    selectObjectsToVerify(objects, checks).map((item) => item.sha256),
    [HASH_B],
  );
  assert.deepEqual(
    selectObjectsToVerify(objects, checks, {
      forceFull: true,
    }).map((item) => item.sha256),
    [HASH_A, HASH_B],
  );
  assert.deepEqual(
    selectObjectsToVerify(objects, checks, {
      forceFull: true,
      verifiedThisRun: new Set([HASH_A]),
    }).map((item) => item.sha256),
    [HASH_B],
  );
});

test('daily brief shows eight commerce modules before stream freshness', () => {
  const brief = renderDailyBrief({
    generatedAt: '2026-12-28T03:00:00Z',
    status: {
      streams: [
        {
          stream_key: 'shop.sg.products',
          status: 'fresh',
          last_observed_at: '2026-12-28T02:59:00Z',
          age_seconds: 60,
          row_count: 1,
          collector_script: 'collect-products.mjs',
        },
        {
          stream_key: 'ads.account.identity_videos',
          status: 'fresh',
          last_observed_at: '2026-12-28T02:59:00Z',
          age_seconds: 60,
          row_count: 1,
          collector_script: 'collect-ads.mjs',
        },
      ],
      workOrderCounts: { open: 0, p0: 0, p1: 0, p2: 0, p3: 0 },
      openWorkOrders: [],
    },
    changes24h: [],
    recentChanges: [],
    slowRuns: [],
    slowEndpoints: [],
    contentAuthorization: {
      latestRecordCount: 9,
      authorizedCount: 2,
      noResponseCount: 1,
      unknownAuthCount: 6,
      itemIdCount: 7,
      identityIdCount: 3,
      latestObservedAt: '2026-12-28T02:00:00Z',
    },
    financeCoverage: {
      statementCount: 1,
      transactionCount: 2,
      unsettledCount: 3,
      paymentCount: 4,
      totalSnapshotCount: 10,
      latestFetchedAt: '2026-12-28T02:10:00Z',
    },
  });

  assert.ok(
    brief.indexOf('## 模块化经营摘要') < brief.indexOf('## 数据流时效'),
  );
  for (const moduleName of COMMERCE_MODULE_NAMES) {
    assert.equal(brief.includes(moduleName), true);
  }
  assert.equal(brief.includes('未知授权 6（不是未授权）'), true);
  assert.equal(brief.includes('官方平台快照 10'), true);
  assert.equal(brief.includes('没有异常不等于业务完成。'), true);
  assert.equal(brief.includes('数据缺失不等于零。'), true);
  assert.equal(brief.includes('平台结算不等于真实利润。'), true);
  assert.equal(brief.includes('审批记录不等于写授权。'), true);
  assert.equal(brief.includes('SECRET'), false);
});

test('successful empty collector run advances snapshot freshness', () => {
  const row = {
    last_observed_at: '2026-12-27T16:30:35.000Z',
    latest_run_id: 'record-run',
    latest_collector_run_id: 'collector-run',
    latest_collector_status: 'succeeded',
    last_successful_collector_at: '2026-12-28T07:50:27.000Z',
  };
  const observation = resolveFreshnessObservation('snapshot_versions', row);
  assert.equal(observation.lastObserved, '2026-12-28T07:50:27.000Z');
  assert.equal(observation.latestRunId, 'collector-run');
  assert.equal(observation.lastSuccessfulCollectorAt, row.last_successful_collector_at);
  assert.equal(
    classifyFreshness(observation.lastObserved, new Date('2026-12-28T08:00:00Z'), 2880).status,
    'fresh',
  );
});

test('failed or partial collector runs cannot advance snapshot freshness', () => {
  const row = {
    last_observed_at: '2026-12-27T16:30:35.000Z',
    latest_run_id: 'record-run',
    latest_collector_run_id: 'failed-run',
    latest_collector_status: 'partial',
    last_successful_collector_at: null,
  };
  const observation = resolveFreshnessObservation('snapshot_versions', row);
  assert.equal(observation.lastObserved, '2026-12-27T16:30:35.000Z');
  assert.equal(observation.latestRunId, 'record-run');
  assert.equal(observation.lastSuccessfulCollectorAt, null);
  assert.equal(
    classifyFreshness(observation.lastObserved, new Date('2026-12-28T08:00:00Z'), 180).status,
    'stale',
  );
});

test('no records and no successful collector run stays never fresh', () => {
  const observation = resolveFreshnessObservation('snapshot_versions', {});
  assert.equal(observation.lastObserved, null);
  assert.equal(
    classifyFreshness(observation.lastObserved, new Date('2026-12-28T08:00:00Z'), 180).status,
    'never',
  );
});
