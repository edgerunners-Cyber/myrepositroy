import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSyntheticScheduleCatalog,
  LOAD_TIERS,
  percentile,
  resolveLoadTier,
  runWmsPaginationBenchmark,
  summarizeDurations,
} from '../lib/engineering-load-harness.mjs';
import {
  validateScheduleCatalog,
} from '../scheduling-platform/catalog.mjs';

test('load tiers resolve and unknown tiers fail closed', () => {
  assert.deepEqual(
    Object.keys(LOAD_TIERS),
    ['smoke', 'standard', 'stress', 'extreme'],
  );
  assert.equal(resolveLoadTier('extreme').name, 'extreme');
  assert.equal(resolveLoadTier(' smoke ').schedulerWorkers, 8);
  assert.throws(() => resolveLoadTier('unbounded'), /Load tier/);
});

test('duration summaries calculate stable percentile envelope', () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.95), 4.8);
  const summary = summarizeDurations([1, 2, 3, 4, 5]);
  assert.equal(summary.count, 5);
  assert.equal(summary.mean_ms, 3);
  assert.equal(summary.p99_ms, 4.96);
  assert.equal(summary.max_ms, 5);
});

test('synthetic scheduler catalog is valid and write-disabled', () => {
  const catalog = buildSyntheticScheduleCatalog({ taskCount: 12 });
  validateScheduleCatalog(catalog);
  assert.equal(catalog.tasks.length, 12);
  assert.equal(
    catalog.tasks.every(
      (task) =>
        task.state === 'enabled'
        && task.externalWriteAllowed === false
        && task.internalOnly === true,
    ),
    true,
  );
  assert.equal(new Set(catalog.tasks.map((task) => task.taskId)).size, 12);
});

test('WMS pagination benchmark preserves rows, order and concurrency', async () => {
  const result = await runWmsPaginationBenchmark({
    rows: 2_500,
    pageLimit: 100,
    maxConcurrency: 4,
  });
  assert.equal(result.ok, true);
  assert.equal(result.pages_read, 25);
  assert.equal(result.processed_rows, 2_500);
  assert.equal(result.order_preserved, true);
  assert.ok(result.max_active_pages >= 1);
  assert.ok(result.max_active_pages <= 4);
  assert.equal(Object.values(result.checks).every(Boolean), true);
});
