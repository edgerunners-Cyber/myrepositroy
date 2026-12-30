import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareLatencyWindows,
  memoryEnvelope,
  resolveSoakOptions,
  SOAK_DEFAULTS,
} from '../lib/engineering-soak-chaos.mjs';
import { summarizeDurations } from '../lib/engineering-load-harness.mjs';

test('soak options resolve defaults and reject out-of-range requests', () => {
  assert.deepEqual(resolveSoakOptions(), SOAK_DEFAULTS);
  const selected = resolveSoakOptions({
    durationSeconds: '5',
    tasks: '8',
    workers: '2',
    pacingMs: '0',
  });
  assert.equal(selected.durationSeconds, 5);
  assert.equal(selected.tasks, 8);
  assert.equal(selected.workers, 2);
  assert.equal(selected.pacingMs, 0);
  assert.throws(
    () => resolveSoakOptions({ durationSeconds: 4 }),
    /Soak duration seconds/,
  );
  assert.throws(() => resolveSoakOptions({ tasks: 501 }), /Soak tasks/);
  assert.throws(() => resolveSoakOptions({ workers: 0 }), /Soak workers/);
});

test('latency windows compare the beginning and end of a soak', () => {
  const values = [
    10, 11, 12, 13, 14, 15,
    16, 17, 18, 19, 20, 21,
    22, 23, 24, 25, 26, 27,
  ];
  const comparison = compareLatencyWindows(values, { parts: 6 });
  assert.equal(comparison.comparable, true);
  assert.equal(comparison.first.count, 3);
  assert.equal(comparison.last.count, 3);
  assert.equal(comparison.first.p95_ms, 11.9);
  assert.equal(comparison.last.p95_ms, 26.9);
  assert.ok(comparison.p95_delta_percent > 0);
  assert.ok(comparison.p99_delta_percent > 0);

  const insufficient = compareLatencyWindows([1, 2, 3], { parts: 6 });
  assert.equal(insufficient.comparable, false);
  assert.equal(insufficient.p95_delta_percent, null);
});

test('memory envelope reports peak and retained growth', () => {
  assert.deepEqual(memoryEnvelope({
    rssBefore: 100,
    peakRss: 150,
    rssAfter: 120,
  }), {
    rss_before_bytes: 100,
    peak_rss_bytes: 150,
    rss_after_bytes: 120,
    peak_rss_delta_bytes: 50,
    retained_rss_delta_bytes: 20,
    peak_delta_percent: 50,
  });
  assert.throws(
    () => memoryEnvelope({ rssBefore: -1, peakRss: 1, rssAfter: 1 }),
    /RSS before/,
  );
});

test('large duration samples summarize without argument stack overflow', () => {
  const values = Array.from({ length: 200_000 }, (_, index) => index);
  const summary = summarizeDurations(values);
  assert.equal(summary.count, 200_000);
  assert.equal(summary.min_ms, 0);
  assert.equal(summary.max_ms, 199_999);
  assert.equal(summary.p50_ms, 99_999.5);
});
