import { summarizeDurations } from './engineering-load-harness.mjs';

export const SOAK_DEFAULTS = Object.freeze({
  durationSeconds: 120,
  tasks: 80,
  workers: 16,
  pacingMs: 250,
});

function boundedInteger(value, fallback, minimum, maximum, label) {
  const normalized = value === undefined || value === null || value === ''
    ? fallback
    : Number(value);
  if (
    !Number.isSafeInteger(normalized)
    || normalized < minimum
    || normalized > maximum
  ) {
    throw new Error(
      `${label} must be an integer from ${minimum} to ${maximum}`,
    );
  }
  return normalized;
}

export function resolveSoakOptions({
  durationSeconds = SOAK_DEFAULTS.durationSeconds,
  tasks = SOAK_DEFAULTS.tasks,
  workers = SOAK_DEFAULTS.workers,
  pacingMs = SOAK_DEFAULTS.pacingMs,
} = {}) {
  return Object.freeze({
    durationSeconds: boundedInteger(
      durationSeconds,
      SOAK_DEFAULTS.durationSeconds,
      5,
      600,
      'Soak duration seconds',
    ),
    tasks: boundedInteger(tasks, SOAK_DEFAULTS.tasks, 4, 500, 'Soak tasks'),
    workers: boundedInteger(
      workers,
      SOAK_DEFAULTS.workers,
      1,
      64,
      'Soak workers',
    ),
    pacingMs: boundedInteger(
      pacingMs,
      SOAK_DEFAULTS.pacingMs,
      0,
      5000,
      'Soak pacing milliseconds',
    ),
  });
}

export function compareLatencyWindows(values, { parts = 6 } = {}) {
  if (!Array.isArray(values)) {
    throw new Error('Latency values must be an array');
  }
  if (!Number.isSafeInteger(parts) || parts < 2 || parts > 20) {
    throw new Error('Latency comparison parts must be an integer from 2 to 20');
  }
  if (values.length < parts) {
    return {
      comparable: false,
      parts,
      samples: values.length,
      first: summarizeDurations([]),
      last: summarizeDurations([]),
      p95_delta_percent: null,
      p99_delta_percent: null,
    };
  }
  const size = Math.floor(values.length / parts);
  const firstSlice = values.slice(0, size);
  const lastSlice = values.slice(values.length - size);
  const first = summarizeDurations(firstSlice);
  const last = summarizeDurations(lastSlice);
  const delta = (before, after) => (
    Number.isFinite(before)
    && Number.isFinite(after)
    && before > 0
      ? Number((((after - before) / before) * 100).toFixed(3))
      : null
  );
  return {
    comparable: true,
    parts,
    samples: values.length,
    first,
    last,
    p95_delta_percent: delta(first.p95_ms, last.p95_ms),
    p99_delta_percent: delta(first.p99_ms, last.p99_ms),
  };
}

export function memoryEnvelope({
  rssBefore,
  peakRss,
  rssAfter,
} = {}) {
  for (const [label, value] of [
    ['RSS before', rssBefore],
    ['Peak RSS', peakRss],
    ['RSS after', rssAfter],
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label} must be a non-negative integer`);
    }
  }
  const peakDelta = Math.max(0, peakRss - rssBefore);
  const retainedDelta = rssAfter - rssBefore;
  return {
    rss_before_bytes: rssBefore,
    peak_rss_bytes: peakRss,
    rss_after_bytes: rssAfter,
    peak_rss_delta_bytes: peakDelta,
    retained_rss_delta_bytes: retainedDelta,
    peak_delta_percent: rssBefore > 0
      ? Number(((peakDelta / rssBefore) * 100).toFixed(3))
      : null,
  };
}
