import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  buildSyntheticScheduleCatalog,
  resolveLoadTier,
  runWmsPaginationBenchmark,
  summarizeDurations,
} from '../lib/engineering-load-harness.mjs';
import {
  SchedulingPlatformRuntimeService,
} from '../scheduling-platform/runtime-service.mjs';
import {
  SchedulingPlatformService,
} from '../scheduling-platform/service.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BASE_MS = new Date('2026-12-29T00:00:00.000Z').getTime();

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function migrationFiles() {
  const roots = [
    path.join(projectRoot, 'database', 'migrations'),
    path.join(projectRoot, 'business-platform', 'migrations'),
    path.join(projectRoot, 'tool-factory', 'migrations'),
    path.join(projectRoot, 'operations-platform', 'migrations'),
    path.join(projectRoot, 'intelligence-platform', 'migrations'),
    path.join(projectRoot, 'source-platform', 'migrations'),
    path.join(projectRoot, 'scheduling-platform', 'migrations'),
    path.join(projectRoot, 'agent-platform', 'migrations'),
    path.join(projectRoot, 'collaboration-platform', 'migrations'),
    path.join(projectRoot, 'observability-platform', 'migrations'),
  ];
  return roots.flatMap((directory) => (
    fs.readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => path.join(directory, name))
  ));
}

async function switchDatabase(name, poolMax) {
  await closePool();
  process.env.TIKTOK_SHOP_PG_DATABASE = name;
  process.env.TIKTOK_SHOP_PG_POOL_MAX = String(poolMax);
  return getPool();
}

async function applyMigrations(pool) {
  const client = await pool.connect();
  try {
    for (const file of migrationFiles()) {
      await client.query(fs.readFileSync(file, 'utf8'));
    }
  } finally {
    client.release();
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => run(),
    ),
  );
  return results;
}

function rounded(value) {
  return Number(value.toFixed(3));
}

async function runSchedulerBenchmark({ tasks, workers }) {
  const databaseName =
    `tiktok_shop_engineering_load_${process.pid}_${Date.now().toString(36)}`
      .toLowerCase();
  assert.match(
    databaseName,
    /^tiktok_shop_engineering_load_[a-z0-9_]+$/,
  );
  let created = false;
  let databaseRemoved = false;
  let benchmarkResult = null;
  const rssBefore = process.memoryUsage().rss;
  let peakRss = rssBefore;
  const rssTimer = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 10);
  const suiteStarted = performance.now();
  try {
    const admin = await switchDatabase('postgres', 2);
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(
      databaseName,
      Math.min(64, Math.max(16, workers + 8)),
    );
    const migrationStart = performance.now();
    await applyMigrations(pool);
    const migrationsMs = rounded(performance.now() - migrationStart);

    const catalog = buildSyntheticScheduleCatalog({ taskCount: tasks });
    const taskIds = catalog.tasks.map((task) => task.taskId);
    const service = new SchedulingPlatformService({ pool });
    const runtime = new SchedulingPlatformRuntimeService({ pool });

    const publishStart = performance.now();
    await service.publishScheduleCatalog(catalog);
    const publishMs = rounded(performance.now() - publishStart);

    const syncStart = performance.now();
    const synced = await runtime.syncTaskSchedules({
      catalog,
      at: new Date(BASE_MS - 2000),
    });
    const syncMs = rounded(performance.now() - syncStart);
    assert.equal(synced.inserted, tasks);

    const requeueAt = new Date(BASE_MS - 1000);
    const requeueLatencies = [];
    const requeueStart = performance.now();
    await mapWithConcurrency(taskIds, workers, async (taskId) => {
      const started = performance.now();
      const result = await runtime.requeueTask({
        taskId,
        actorRef: 'load-benchmark-operator',
        reasonCode: 'LOAD_BENCHMARK_REQUEUE',
        at: requeueAt,
      });
      requeueLatencies.push(performance.now() - started);
      assert.equal(result.runtimeState, 'scheduled');
    });
    const requeueDurationMs = rounded(performance.now() - requeueStart);

    const claimLatencies = [];
    const emptyClaimLatencies = [];
    const claimed = [];
    const claimAt = new Date(BASE_MS);
    const claimStart = performance.now();
    async function claimWorker(workerIndex) {
      for (;;) {
        const started = performance.now();
        const claimedTask = await runtime.claimNextDueTask({
          catalog,
          owner: `load-worker-${workerIndex + 1}`,
          executorTaskIds: taskIds,
          at: claimAt,
        });
        const elapsed = performance.now() - started;
        if (!claimedTask) {
          emptyClaimLatencies.push(elapsed);
          break;
        }
        claimLatencies.push(elapsed);
        claimed.push(claimedTask);
      }
    }
    await Promise.all(
      Array.from({ length: workers }, (_, index) => claimWorker(index)),
    );
    const claimDurationMs = rounded(performance.now() - claimStart);

    const uniqueTaskIds = new Set(claimed.map((item) => item.task.taskId));
    const uniqueRunIds = new Set(claimed.map((item) => item.run.runId));
    const leaseOwners = new Set(claimed.map((item) => item.run.leaseOwner));
    const duplicateClaims = claimed.length - uniqueTaskIds.size;
    const missingClaims = tasks - uniqueTaskIds.size;
    assert.equal(missingClaims, 0, 'Every synthetic task must be claimed');
    assert.equal(duplicateClaims, 0, 'A schedule must never be claimed twice');
    assert.equal(uniqueRunIds.size, tasks);

    const finishLatencies = [];
    const finishStart = performance.now();
    await mapWithConcurrency(claimed, workers, async ({ task, run }, index) => {
      const started = performance.now();
      const finished = await runtime.finishLease({
        taskId: task.taskId,
        leaseToken: run.leaseToken,
        runId: run.runId,
        status: 'succeeded',
        at: new Date(BASE_MS + 60_000 + index),
        catalog,
      });
      finishLatencies.push(performance.now() - started);
      assert.equal(finished.runtimeState, 'scheduled');
    });
    const finishDurationMs = rounded(performance.now() - finishStart);

    const writes = (await pool.query(
      `SELECT count(*)::int AS count
         FROM scheduling_platform.task_run
        WHERE external_writes <> 0`,
    )).rows[0].count;
    assert.equal(writes, 0);

    const durationMs = rounded(performance.now() - suiteStarted);
    const checks = {
      every_task_claimed_once: claimed.length === tasks
        && uniqueTaskIds.size === tasks
        && duplicateClaims === 0,
      every_lease_finished: finishLatencies.length === tasks,
      no_external_writes: writes === 0,
      concurrency_bounded: workers >= 1 && workers <= 64,
    };
    benchmarkResult = {
      tasks,
      workers,
      migrations: migrationFiles().length,
      migrations_ms: migrationsMs,
      publish_ms: publishMs,
      sync_ms: syncMs,
      requeue: {
        count: requeueLatencies.length,
        duration_ms: requeueDurationMs,
        ops_per_second: requeueDurationMs > 0
          ? rounded(requeueLatencies.length / (requeueDurationMs / 1000))
          : null,
        latency_ms: summarizeDurations(requeueLatencies),
      },
      claims: {
        successful: claimed.length,
        unique_tasks: uniqueTaskIds.size,
        duplicate_claims: duplicateClaims,
        lease_owners_used: leaseOwners.size,
        duration_ms: claimDurationMs,
        successful_ops_per_second: claimDurationMs > 0
          ? rounded(claimed.length / (claimDurationMs / 1000))
          : null,
        successful_latency_ms: summarizeDurations(claimLatencies),
        empty_probe_calls: emptyClaimLatencies.length,
        empty_probe_latency_ms: summarizeDurations(emptyClaimLatencies),
      },
      finishes: {
        count: finishLatencies.length,
        duration_ms: finishDurationMs,
        ops_per_second: finishDurationMs > 0
          ? rounded(finishLatencies.length / (finishDurationMs / 1000))
          : null,
        latency_ms: summarizeDurations(finishLatencies),
      },
      external_writes: writes,
      duration_ms: durationMs,
      checks,
      ok: Object.values(checks).every(Boolean),
    };
  } finally {
    clearInterval(rssTimer);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres', 2);
      await admin.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
      const remaining = (await admin.query(
        `SELECT count(*)::int AS count
           FROM pg_database
          WHERE datname = $1`,
        [databaseName],
      )).rows[0].count;
      databaseRemoved = remaining === 0;
      await closePool();
    }
  }
  assert.equal(databaseRemoved, true, 'Temporary benchmark DB was not removed');
  return {
    ...benchmarkResult,
    temporary_database_removed: databaseRemoved,
    rss_before_bytes: rssBefore,
    peak_rss_bytes: peakRss,
    rss_delta_bytes: Math.max(0, peakRss - rssBefore),
  };
}

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (
    resolved !== projectRoot
    && !resolved.startsWith(`${projectRoot}${path.sep}`)
  ) {
    throw new Error('Benchmark report must stay inside the project');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(
      temporary,
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
    fs.renameSync(temporary, resolved);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
    throw error;
  }
  return resolved;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/run-engineering-load-tests.mjs [options]',
      '  --tier=smoke|standard|stress|extreme',
      '  --output=reports/engineering-load-baseline-v1.json',
      '',
    ].join('\n'));
    return;
  }
  const tier = resolveLoadTier(optionValue(argv, 'tier', 'standard'));
  const output = optionValue(
    argv,
    'output',
    'reports/engineering-load-baseline-v1.json',
  );
  const startedAt = new Date().toISOString();
  const scheduler = await runSchedulerBenchmark({
    tasks: tier.schedulerTasks,
    workers: tier.schedulerWorkers,
  });
  const wmsPagination = await runWmsPaginationBenchmark({
    rows: tier.wmsRows,
    pageLimit: 100,
    maxConcurrency: 4,
  });
  const ok = scheduler.ok && wmsPagination.ok;
  const report = {
    schema_version: 1,
    generated_at: startedAt,
    completed_at: new Date().toISOString(),
    tier: tier.name,
    read_only_external: true,
    temporary_postgresql_only: true,
    claim_scope: 'tested_envelope_only_not_theoretical_maximum',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu_count: os.cpus().length,
      total_memory_bytes: os.totalmem(),
      free_memory_bytes: os.freemem(),
    },
    scheduler: {
      ...scheduler,
      temporary_database_removed: scheduler.temporary_database_removed,
    },
    wms_pagination: wmsPagination,
    ok,
  };
  const reportPath = writeReport(output, report);
  process.stdout.write(`${JSON.stringify({
    ok,
    tier: tier.name,
    report_path: reportPath,
    scheduler: {
      tasks: scheduler.tasks,
      workers: scheduler.workers,
      duration_ms: scheduler.duration_ms,
      claims_per_second: scheduler.claims.successful_ops_per_second,
      claim_p95_ms: scheduler.claims.successful_latency_ms.p95_ms,
      claim_p99_ms: scheduler.claims.successful_latency_ms.p99_ms,
      finishes_per_second: scheduler.finishes.ops_per_second,
      duplicate_claims: scheduler.claims.duplicate_claims,
    },
    wms_pagination: {
      rows: wmsPagination.rows,
      pages: wmsPagination.pages_read,
      max_active_pages: wmsPagination.max_active_pages,
      duration_ms: wmsPagination.duration_ms,
      rows_per_second: wmsPagination.rows_per_second,
      rss_delta_bytes: wmsPagination.rss_delta_bytes,
    },
  })}\n`);
  if (!ok) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'ENGINEERING_LOAD_TEST_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 300)
    : 'Unknown engineering load test failure';
  process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
