import assert from 'node:assert/strict';
import test from 'node:test';
import {
  orderCursorCanAdvance,
  selectCompletedOrderWatermark,
} from '../lib/order-collection.mjs';
import {
  packageRowTimeInWindow,
  packageWindowComplete,
  packageWindowNeedsSplit,
  parsePackageCollectorOptions,
  resolvePackageCollectionPlan,
} from '../lib/package-collection.mjs';
import {
  _private as clientPrivate,
} from '../lib/tiktok-client.mjs';
import {
  parseTrackingCollectorOptions,
  trackingRefreshReason,
} from '../lib/tracking-collection.mjs';

const NOW = 1_800_000_000;
const fullCursor = (overrides = {}) => ({
  cursor: {
    complete: true,
    coverage_from: NOW - 90 * 86400,
    coverage_to: NOW - 3600,
  },
  watermark: new Date((NOW - 3600) * 1000),
  last_success_at: new Date((NOW - 3600) * 1000),
  ...overrides,
});

test('package plan bootstraps full history and then uses incremental updates', () => {
  assert.equal(
    resolvePackageCollectionPlan({
      requestedMode: 'auto',
      fullCursor: null,
      incrementalCursor: null,
      historyStartEpoch: NOW - 90 * 86400,
      nowEpochSeconds: NOW,
      lookbackSeconds: 1440 * 60,
      reconcileIntervalSeconds: 168 * 3600,
    }).mode,
    'full',
  );
  const incremental = resolvePackageCollectionPlan({
    requestedMode: 'auto',
    fullCursor: fullCursor(),
    incrementalCursor: null,
    historyStartEpoch: NOW - 90 * 86400,
    nowEpochSeconds: NOW,
    lookbackSeconds: 1440 * 60,
    reconcileIntervalSeconds: 168 * 3600,
    indexLagSeconds: 120,
  });
  assert.equal(incremental.mode, 'incremental');
  assert.equal(incremental.windowEndEpoch, NOW - 120);
  assert.equal(
    incremental.windowStartEpoch,
    NOW - 3600 - 1440 * 60,
  );
  assert.equal(incremental.windows.length, 1);
});

test('package plan runs weekly reconciliation and refuses missing baseline', () => {
  const reconcile = resolvePackageCollectionPlan({
    requestedMode: 'auto',
    fullCursor: fullCursor({
      last_success_at: new Date((NOW - 8 * 86400) * 1000),
    }),
    incrementalCursor: {
      cursor: { complete: true },
      watermark: new Date((NOW - 3600) * 1000),
    },
    historyStartEpoch: NOW - 90 * 86400,
    nowEpochSeconds: NOW,
    lookbackSeconds: 1440 * 60,
    reconcileIntervalSeconds: 168 * 3600,
  });
  assert.equal(reconcile.mode, 'full');
  assert.equal(reconcile.reconcileDue, true);
  assert.throws(
    () => resolvePackageCollectionPlan({
      requestedMode: 'incremental',
      fullCursor: null,
      incrementalCursor: null,
      historyStartEpoch: NOW - 90 * 86400,
      nowEpochSeconds: NOW,
      lookbackSeconds: 60,
      reconcileIntervalSeconds: 3600,
    }),
    /complete baseline/,
  );
});

test('package cap and completeness require exact stable counts', () => {
  assert.equal(packageWindowNeedsSplit(9_999), false);
  assert.equal(packageWindowNeedsSplit(10_000), true);
  assert.equal(packageWindowComplete({
    totalCount: 50,
    observedCount: 50,
    distinctCount: 50,
    consistentTotalCount: 50,
  }), true);
  assert.equal(packageWindowComplete({
    totalCount: 50,
    observedCount: 51,
    distinctCount: 50,
    consistentTotalCount: 50,
  }), false);
  assert.equal(packageWindowComplete({
    totalCount: 50,
    observedCount: 50,
    distinctCount: 49,
    consistentTotalCount: 50,
  }), false);
  assert.equal(packageWindowComplete({
    totalCount: 50,
    observedCount: 50,
    distinctCount: 50,
    consistentTotalCount: 49,
  }), false);
});

test('package row filter accepts seconds and rejects out-of-window rows', () => {
  const options = {
    sortField: 'update_time',
    timeGe: 1_800_000_000,
    timeLt: 1_800_000_100,
  };
  assert.equal(packageRowTimeInWindow({ update_time: 1_800_000_000 }, options), true);
  assert.equal(packageRowTimeInWindow({ update_time: 1_800_000_099 }, options), true);
  assert.equal(packageRowTimeInWindow({ update_time: 1_800_000_100 }, options), false);
  assert.equal(packageRowTimeInWindow({ update_time: 1_799_999_999 }, options), false);
  assert.equal(packageRowTimeInWindow({ update_time: 1_800_000_050_000 }, options), true);
});

test('package options reject unknown flags', () => {
  assert.deepEqual(parsePackageCollectorOptions([]), {
    requestedMode: 'auto',
    lookbackSeconds: 86_400,
    reconcileIntervalSeconds: 604_800,
    indexLagSeconds: 120,
    concurrency: 32,
    intervalMs: 25,
  });
  assert.equal(
    parsePackageCollectorOptions([
      '--concurrency=32',
      '--interval-ms=75',
    ]).concurrency,
    32,
  );
  assert.throws(
    () => parsePackageCollectorOptions(['--concurrency=33']),
    /1 to 32/,
  );
  assert.throws(
    () => parsePackageCollectorOptions(['--unknown=1']),
    /Unsupported collector argument/,
  );
});

test('orders retain lookback and only avoid advancing on incomplete pages', () => {
  const baselineCursor = {
    cursor: { complete: true },
    watermark: new Date((NOW - 3600) * 1000),
  };
  const selected = selectCompletedOrderWatermark({
    baselineCursor,
    incrementalCursor: {
      cursor: { complete: false },
      watermark: new Date((NOW - 60) * 1000),
    },
    lookbackSeconds: 86_400,
    upperBoundaryEpoch: NOW,
  });
  assert.equal(selected.previousWatermark, baselineCursor.watermark);
  assert.equal(selected.windowStartEpoch, NOW - 3600 - 86_400);
  assert.throws(
    () => selectCompletedOrderWatermark({
      baselineCursor: { cursor: { complete: false }, watermark: new Date() },
      incrementalCursor: null,
      lookbackSeconds: 60,
      upperBoundaryEpoch: NOW,
    }),
    /completed baseline/,
  );
  assert.equal(orderCursorCanAdvance({
    paginationComplete: true,
    firstTotalCount: 12,
    lastTotalCount: 12,
    returnedCount: 12,
    distinctCount: 12,
  }), true);
  assert.equal(orderCursorCanAdvance({
    paginationComplete: true,
    firstTotalCount: 12,
    lastTotalCount: 13,
    returnedCount: 12,
    distinctCount: 12,
  }), false);
});

test('client classifies official rate limits without treating 503 as rate limit', () => {
  assert.equal(clientPrivate.isRateLimitResponse(429, null), true);
  assert.equal(clientPrivate.isRateLimitResponse(200, 36009002), true);
  assert.equal(clientPrivate.isRateLimitResponse(503, null), false);
  assert.equal(clientPrivate.isRetryableResponse(503, null), true);
  assert.equal(clientPrivate.isRetryableResponse(429, null), true);
  assert.equal(clientPrivate.isRetryableResponse(400, 11007009), false);
});

test('Retry-After supports seconds and HTTP dates with bounded jitter', () => {
  assert.equal(clientPrivate.parseRetryAfter('3', 0), 3000);
  assert.equal(
    clientPrivate.parseRetryAfter(
      'Wed, 21 Oct 2015 07:28:02 GMT',
      Date.parse('2015-10-21T07:28:00Z'),
    ),
    2000,
  );
  assert.equal(clientPrivate.parseRetryAfter('invalid', 0), null);
  assert.equal(
    clientPrivate.jitteredBackoff({
      attempt: 2,
      baseMs: 1000,
      maximumMs: 10_000,
      random: () => 0,
    }),
    1000,
  );
  assert.equal(
    clientPrivate.jitteredBackoff({
      attempt: 2,
      baseMs: 1000,
      maximumMs: 10_000,
      random: () => 1,
    }),
    2000,
  );
});

test('tracking options bound concurrency and parse refresh policy', () => {
  assert.deepEqual(parseTrackingCollectorOptions([]), {
    limit: null,
    intervalMs: 25,
    concurrency: 32,
    refreshActiveSeconds: 21_600,
    refreshTerminalSeconds: 604_800,
    failedRetrySeconds: 3600,
  });
  assert.equal(
    parseTrackingCollectorOptions([
      '--limit=25',
      '--interval-ms=100',
      '--concurrency=2',
    ]).limit,
    25,
  );
  assert.throws(
    () => parseTrackingCollectorOptions(['--concurrency=33']),
    /from 1 to 32/,
  );
  assert.throws(
    () => parseTrackingCollectorOptions(['--interval-ms=19']),
    /at least 20/,
  );
});

test('tracking selection refreshes due states and skips quiet unsupported', () => {
  const base = {
    lastAttemptAt: NOW - 7200,
    lastSuccessAt: NOW - 7200,
    packageFingerprint: 'a'.repeat(32),
    lastPackageFingerprint: 'a'.repeat(32),
    packageActive: true,
    now: NOW,
    refreshActiveSeconds: 21_600,
    refreshTerminalSeconds: 604_800,
    failedRetrySeconds: 3600,
  };
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: null,
  }), 'uncollected');
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'failed',
  }), 'failed_retry');
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'unsupported',
  }), null);
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'unsupported',
    packageFingerprint: 'b'.repeat(32),
  }), 'unsupported_package_changed');
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'succeeded',
  }), null);
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'succeeded',
    packageFingerprint: 'b'.repeat(32),
  }), 'package_changed');
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'empty',
    lastSuccessAt: NOW - 21_600,
  }), 'active_refresh');
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'succeeded',
    packageActive: false,
    lastSuccessAt: NOW - 60_000,
  }), null);
  assert.equal(trackingRefreshReason({
    ...base,
    collectionStatus: 'succeeded',
    packageActive: false,
    lastSuccessAt: NOW - 604_800,
  }), 'terminal_refresh');
});
