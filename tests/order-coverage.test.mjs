import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyOrderDateCoverage,
  mergeOrderCoverageWindows,
  resolveOrderCollectionCoverage,
} from '../lib/order-collection.mjs';

function epoch(value) {
  return Math.floor(Date.parse(value) / 1000);
}

function completeMetadata(overrides = {}) {
  return {
    mode: 'incremental',
    sortField: 'update_time',
    windowStartEpoch: epoch('2026-12-29T01:15:22Z'),
    upperBoundaryEpoch: epoch('2026-12-30T02:15:16Z'),
    firstTotalCount: 8,
    lastTotalCount: 8,
    counts: {
      pages: 1,
      ordersReturned: 8,
      distinctOrderIds: 8,
      duplicateOrderAppearances: 0,
      qualityIssues: 0,
    },
    ...overrides,
  };
}

test('complete order run proves coverage through its upper boundary', () => {
  const coverage = resolveOrderCollectionCoverage(completeMetadata());
  assert.equal(coverage.verified, true);
  assert.equal(coverage.status, 'complete');
  assert.equal(coverage.mode, 'incremental');
  assert.equal(coverage.sort_field, 'update_time');
  assert.equal(coverage.window_start_at, '2026-12-29T01:15:22.000Z');
  assert.equal(coverage.covered_through_at, '2026-12-30T02:15:16.000Z');
  assert.equal(coverage.api_total_count, 8);
  assert.equal(coverage.returned_count, 8);
  assert.equal(coverage.distinct_count, 8);
});

test('incomplete, mismatched, duplicate, or low-quality runs cannot prove coverage', () => {
  assert.equal(resolveOrderCollectionCoverage(null).reason, 'missing_metadata');
  assert.equal(
    resolveOrderCollectionCoverage(completeMetadata({
      counts: {
        pages: 0,
        ordersReturned: 8,
        distinctOrderIds: 8,
      },
    })).reason,
    'invalid_counts',
  );
  assert.equal(
    resolveOrderCollectionCoverage(completeMetadata({
      lastTotalCount: 9,
    })).reason,
    'count_mismatch',
  );
  assert.equal(
    resolveOrderCollectionCoverage(completeMetadata({
      counts: {
        pages: 1,
        ordersReturned: 8,
        distinctOrderIds: 8,
        duplicateOrderAppearances: 1,
        qualityIssues: 0,
      },
    })).reason,
    'duplicate_orders',
  );
  assert.equal(
    resolveOrderCollectionCoverage(completeMetadata({
      counts: {
        pages: 1,
        ordersReturned: 8,
        distinctOrderIds: 8,
        duplicateOrderAppearances: 0,
        qualityIssues: 1,
      },
    })).reason,
    'quality_issues',
  );
});

test('overlapping incremental windows merge into continuous coverage', () => {
  const merged = mergeOrderCoverageWindows([
    {
      startEpoch: epoch('2026-12-28T16:00:00Z'),
      endEpoch: epoch('2026-12-29T08:00:00Z'),
      runId: 'a',
    },
    {
      startEpoch: epoch('2026-12-29T08:00:00Z'),
      endEpoch: epoch('2026-12-30T02:15:16Z'),
      runId: 'b',
    },
  ]);
  assert.deepEqual(merged, [{
    startEpoch: epoch('2026-12-28T16:00:00Z'),
    endEpoch: epoch('2026-12-30T02:15:16Z'),
    runId: 'b',
  }]);
});

test('a fully queried Singapore day with no new orders is verified zero', () => {
  const result = classifyOrderDateCoverage({
    businessDate: '2026-12-29',
    localCount: 0,
    coverageWindows: [{
      startEpoch: epoch('2026-12-28T16:00:00Z'),
      endEpoch: epoch('2026-12-30T02:15:16Z'),
    }],
  });
  assert.equal(result.status, 'covered_zero');
  assert.equal(result.local_count, 0);
  assert.equal(result.day_complete, true);
  assert.equal(result.covered_through_at, '2026-12-30T02:15:16.000Z');
});

test('current day coverage is partial zero until the full day is queried', () => {
  const result = classifyOrderDateCoverage({
    businessDate: '2026-12-30',
    localCount: 0,
    coverageWindows: [{
      startEpoch: epoch('2026-12-29T16:00:00Z'),
      endEpoch: epoch('2026-12-30T02:15:16Z'),
    }],
  });
  assert.equal(result.status, 'covered_partial_zero');
  assert.equal(result.day_complete, false);
  assert.equal(result.covered_through_at, '2026-12-30T02:15:16.000Z');
});

test('a day outside successful coverage remains explicitly unverified', () => {
  const result = classifyOrderDateCoverage({
    businessDate: '2026-12-30',
    localCount: 0,
    coverageWindows: [{
      startEpoch: epoch('2026-12-30T02:00:00Z'),
      endEpoch: epoch('2026-12-30T03:00:00Z'),
    }],
  });
  assert.equal(result.status, 'not_yet_covered');
  assert.equal(result.coverage_started, false);
  assert.equal(result.covered_through_at, null);
});

test('observed orders remain observed independently of zero-day proof', () => {
  const result = classifyOrderDateCoverage({
    businessDate: '2026-12-28',
    localCount: 1,
    coverageWindows: [{
      startEpoch: epoch('2026-12-28T16:00:00Z'),
      endEpoch: epoch('2026-12-30T02:15:16Z'),
    }],
  });
  assert.equal(result.status, 'observed');
  assert.equal(result.local_count, 1);
  assert.equal(result.coverage_started, false);
});
