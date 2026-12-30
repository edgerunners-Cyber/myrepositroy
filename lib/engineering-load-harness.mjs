import { performance } from 'node:perf_hooks';
import {
  SCHEDULE_TASK_CATALOG,
  validateScheduleCatalog,
} from '../scheduling-platform/catalog.mjs';
import {
  walkSearchPages,
} from './wms/providers/boostware/pagination.mjs';

export const LOAD_TIERS = Object.freeze({
  smoke: Object.freeze({
    schedulerTasks: 40,
    schedulerWorkers: 8,
    wmsRows: 10_000,
  }),
  standard: Object.freeze({
    schedulerTasks: 200,
    schedulerWorkers: 24,
    wmsRows: 100_000,
  }),
  stress: Object.freeze({
    schedulerTasks: 500,
    schedulerWorkers: 32,
    wmsRows: 250_000,
  }),
  extreme: Object.freeze({
    schedulerTasks: 2_000,
    schedulerWorkers: 48,
    wmsRows: 1_000_000,
  }),
});

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function rounded(value) {
  return Number(value.toFixed(3));
}

export function resolveLoadTier(name = 'standard') {
  const normalized = String(name ?? '').trim().toLowerCase();
  if (!Object.hasOwn(LOAD_TIERS, normalized)) {
    throw new Error(
      `Load tier must be one of: ${Object.keys(LOAD_TIERS).join(', ')}`,
    );
  }
  return {
    name: normalized,
    ...LOAD_TIERS[normalized],
  };
}

export function percentile(values, ratio) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new Error('Percentile ratio must be between 0 and 1');
  }
  const sorted = values
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * ratio;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return rounded(sorted[lower]);
  const weight = position - lower;
  return rounded(
    sorted[lower] * (1 - weight) + sorted[upper] * weight,
  );
}

export function summarizeDurations(values) {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length === 0) {
    return {
      count: 0,
      min_ms: null,
      mean_ms: null,
      p50_ms: null,
      p95_ms: null,
      p99_ms: null,
      max_ms: null,
    };
  }
  let sum = 0;
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const value of finite) {
    sum += value;
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
  }
  return {
    count: finite.length,
    min_ms: rounded(minimum),
    mean_ms: rounded(sum / finite.length),
    p50_ms: percentile(finite, 0.5),
    p95_ms: percentile(finite, 0.95),
    p99_ms: percentile(finite, 0.99),
    max_ms: rounded(maximum),
  };
}

export function buildSyntheticScheduleCatalog({
  templateCatalog = SCHEDULE_TASK_CATALOG,
  taskCount,
} = {}) {
  const count = positiveInteger(taskCount, 'Synthetic scheduler task count');
  const template = templateCatalog.tasks.find(
    (task) => task.state === 'enabled' && task.executionMode === 'collector',
  );
  if (!template) {
    throw new Error('Synthetic scheduler template task missing');
  }
  const width = String(count).length;
  const tasks = Array.from({ length: count }, (_, index) => {
    const ordinal = String(index + 1).padStart(width, '0');
    return {
      taskId: `bench.${ordinal}.task`,
      connectorId: 'benchmark',
      capabilityId: `benchmark.task.${ordinal}`,
      dataset: `benchmark.dataset.${ordinal}`,
      state: 'enabled',
      executionMode: 'collector',
      schedule: {
        timezone: 'UTC',
        intervalMinutes: 15,
        maximumAgeMinutes: 1440,
        missedRunPolicy: 'record_gap_only',
        catchUp: false,
        overlapPolicy: 'singleton',
        leaseSeconds: 900,
      },
      retry: {
        backoff: 'exponential',
        baseSeconds: 60,
        maximumSeconds: 3600,
        maximumAttempts: 3,
      },
      dependsOn: [],
      internalOnly: true,
      externalWriteAllowed: false,
    };
  });
  const catalog = {
    schemaVersion: 'schedule-task-catalog.v1',
    catalogVersion: '2026-12-29.99',
    derivedFromSourceCatalogVersion: '2026-12-29.99',
    tasks: tasks.sort((left, right) => left.taskId.localeCompare(right.taskId)),
  };
  validateScheduleCatalog(catalog);
  return catalog;
}

export async function runWmsPaginationBenchmark({
  rows,
  pageLimit = 100,
  maxConcurrency = 4,
} = {}) {
  const totalRows = positiveInteger(rows, 'WMS benchmark rows');
  const limit = positiveInteger(pageLimit, 'WMS page limit');
  const concurrency = positiveInteger(
    maxConcurrency,
    'WMS benchmark concurrency',
  );
  const expectedPages = Math.ceil(totalRows / limit);
  const rssBefore = process.memoryUsage().rss;
  let peakRss = rssBefore;
  let active = 0;
  let maxActive = 0;
  let pagesRead = 0;
  let processedRows = 0;
  let orderPreserved = true;
  let droppedRows = 0;
  const startedAt = performance.now();

  for await (const page of walkSearchPages({
    dataset: 'outbound_order',
    pageLimit: limit,
    maxConcurrency: concurrency,
    fetchPage: async ({ page: pageNumber, limit: requestedLimit }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await Promise.resolve();
        const startIndex = (pageNumber - 1) * requestedLimit;
        const count = Math.min(
          requestedLimit,
          Math.max(0, totalRows - startIndex),
        );
        const records = Array.from(
          { length: count },
          (_, index) => startIndex + index + 1,
        );
        return {
          response: { page: pageNumber },
          json: {
            data: {
              data: records,
              metadata: {
                total: totalRows,
                page: pageNumber,
                limit: requestedLimit,
              },
            },
          },
        };
      } finally {
        active -= 1;
      }
    },
  })) {
    pagesRead += 1;
    processedRows += page.records.length;
    if (page.metadata.page !== pagesRead) orderPreserved = false;
    const expectedFirst = (pagesRead - 1) * limit;
    const expectedCount = Math.max(
      0,
      Math.min(limit, totalRows - expectedFirst),
    );
    if (page.records.length !== expectedCount) droppedRows += 1;
    if (
      expectedCount > 0
      && (
        page.records[0] !== expectedFirst + 1
        || page.records.at(-1) !== expectedFirst + expectedCount
      )
    ) {
      orderPreserved = false;
    }
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }

  const durationMs = rounded(performance.now() - startedAt);
  const checks = {
    complete_rows: processedRows === totalRows,
    expected_page_count: pagesRead === expectedPages,
    ordered: orderPreserved,
    concurrency_bounded: maxActive <= concurrency && maxActive >= 1,
    no_dropped_page: droppedRows === 0,
  };
  return {
    dataset: 'outbound_order',
    rows: totalRows,
    page_limit: limit,
    max_concurrency: concurrency,
    pages_expected: expectedPages,
    pages_read: pagesRead,
    processed_rows: processedRows,
    max_active_pages: maxActive,
    order_preserved: orderPreserved,
    dropped_pages: droppedRows,
    duration_ms: durationMs,
    rows_per_second: durationMs > 0
      ? rounded(totalRows / (durationMs / 1000))
      : null,
    rss_before_bytes: rssBefore,
    peak_rss_bytes: peakRss,
    rss_delta_bytes: Math.max(0, peakRss - rssBefore),
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
