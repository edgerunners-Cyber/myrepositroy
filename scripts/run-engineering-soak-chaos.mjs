import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  buildSyntheticScheduleCatalog,
  summarizeDurations,
} from '../lib/engineering-load-harness.mjs';
import {
  compareLatencyWindows,
  memoryEnvelope,
  resolveSoakOptions,
} from '../lib/engineering-soak-chaos.mjs';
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
const INTERVAL_MS = 15 * 60 * 1000;
const LEASE_MS = 15 * 60 * 1000;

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

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function rounded(value) {
  return Number(value.toFixed(3));
}

async function mapWithConcurrency(items, concurrency, worker) {
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => run(),
    ),
  );
}

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (
    resolved !== projectRoot
    && !resolved.startsWith(`${projectRoot}${path.sep}`)
  ) {
    throw new Error('Soak report must stay inside the project');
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

async function claimCycle({
  runtime,
  catalog,
  taskIds,
  workers,
  cycleIndex,
  claimAt,
}) {
  const claimed = [];
  const latencies = [];
  async function claimWorker(workerIndex) {
    for (;;) {
      const started = performance.now();
      const item = await runtime.claimNextDueTask({
        catalog,
        owner: `soak-${cycleIndex}-worker-${workerIndex + 1}`,
        executorTaskIds: taskIds,
        at: claimAt,
      });
      const elapsed = performance.now() - started;
      if (!item) break;
      latencies.push(elapsed);
      claimed.push(item);
    }
  }
  await Promise.all(
    Array.from({ length: workers }, (_, index) => claimWorker(index)),
  );
  return { claimed, latencies };
}

async function runSoakCycle({
  runtime,
  catalog,
  taskIds,
  workers,
  cycleIndex,
}) {
  const claimAt = new Date(BASE_MS + cycleIndex * INTERVAL_MS);
  const { claimed, latencies: claimLatencies } = await claimCycle({
    runtime,
    catalog,
    taskIds,
    workers,
    cycleIndex,
    claimAt,
  });
  const uniqueTasks = new Set(claimed.map((item) => item.task.taskId));
  const duplicateClaims = claimed.length - uniqueTasks.size;
  assert.equal(
    claimed.length,
    taskIds.length,
    `Cycle ${cycleIndex} must claim every due task`,
  );
  assert.equal(
    duplicateClaims,
    0,
    `Cycle ${cycleIndex} must never claim a task twice`,
  );

  const finishLatencies = [];
  await mapWithConcurrency(claimed, workers, async ({ task, run }, index) => {
    const longRun = index % 8 === 0;
    const renewAt = new Date(claimAt.getTime() + 300_000);
    if (index % 16 === 0) {
      const renewed = await runtime.renewLease({
        taskId: task.taskId,
        leaseToken: run.leaseToken,
        at: renewAt,
      });
      assert.equal(
        renewed.renewed,
        true,
        `Cycle ${cycleIndex} heartbeat must renew`,
      );
    }
    const finishedAt = new Date(
      claimAt.getTime() + (longRun ? 600_000 : 60_000) + index,
    );
    const started = performance.now();
    const finished = await runtime.finishLease({
      taskId: task.taskId,
      leaseToken: run.leaseToken,
      runId: run.runId,
      status: 'succeeded',
      at: finishedAt,
      catalog,
    });
    finishLatencies.push(performance.now() - started);
    assert.equal(
      finished.runtimeState,
      'scheduled',
      `Cycle ${cycleIndex} finish must reschedule`,
    );
  });

  return {
    claimed,
    claimLatencies,
    finishLatencies,
    leaseOwners: new Set(claimed.map((item) => item.run.leaseOwner)).size,
    duplicateClaims,
  };
}

async function readChaosState(pool, taskIds, runIds) {
  const schedules = (await pool.query(
    `SELECT task_id, runtime_state, lease_token, active_run_id,
            skip_reason, last_status, last_error_code
       FROM scheduling_platform.task_schedule
      WHERE task_id = ANY($1::text[])
      ORDER BY task_id`,
    [taskIds],
  )).rows;
  const runs = (await pool.query(
    `SELECT run_id::text, task_id, status, error_code, external_writes
       FROM scheduling_platform.task_run
      WHERE task_id = ANY($1::text[])
        AND run_id = ANY($2::uuid[])
      ORDER BY started_at, run_id`,
    [taskIds, runIds],
  )).rows;
  return { schedules, runs };
}

async function runChaosScenarios({
  pool,
  runtime,
  catalog,
  taskIds,
  cycles,
}) {
  const [abandonTaskId, lateFinishTaskId] = taskIds;
  const chaosAt = new Date(BASE_MS + cycles * INTERVAL_MS + 1000);
  const abandoned = await runtime.claimNextDueTask({
    catalog,
    owner: 'chaos-abandoned-worker',
    executorTaskIds: [abandonTaskId],
    at: chaosAt,
  });
  assert.ok(abandoned, 'Abandoned chaos task must be claimable');
  assert.equal(abandoned.task.taskId, abandonTaskId);
  const abandonedExpiry = new Date(
    new Date(abandoned.run.leaseExpiresAt).getTime() + 1000,
  );
  const recoveries = await Promise.all([
    runtime.recoverExpiredLeases({ at: abandonedExpiry }),
    runtime.recoverExpiredLeases({ at: abandonedExpiry }),
  ]);
  const abandonedRecoveredIds = recoveries.flatMap((item) => item.taskIds);
  assert.equal(abandonedRecoveredIds.length, 1);
  assert.equal(abandonedRecoveredIds[0], abandonTaskId);
  await assert.rejects(
    () => runtime.requeueTask({
      taskId: abandonTaskId,
      actorRef: 'soak-chaos-operator',
      reasonCode: 'SOAK_CHAOS_REQUEUE',
      at: abandonedExpiry,
    }),
    /requires verified recovery/,
  );
  const abandonedReclaim = await runtime.claimNextDueTask({
    catalog,
    owner: 'chaos-reclaim-attempt',
    executorTaskIds: [abandonTaskId],
    at: new Date(abandonedExpiry.getTime() + INTERVAL_MS),
  });
  assert.equal(abandonedReclaim, null);

  const lateClaimAt = new Date(abandonedExpiry.getTime() + 2000);
  const late = await runtime.claimNextDueTask({
    catalog,
    owner: 'chaos-late-worker',
    executorTaskIds: [lateFinishTaskId],
    at: lateClaimAt,
  });
  assert.ok(late, 'Late-finish chaos task must be claimable');
  assert.equal(late.task.taskId, lateFinishTaskId);
  const lateExpiry = new Date(
    new Date(late.run.leaseExpiresAt).getTime() + 1000,
  );
  let lateFinishRejected = false;
  try {
    await runtime.finishLease({
      taskId: late.task.taskId,
      leaseToken: late.run.leaseToken,
      runId: late.run.runId,
      status: 'succeeded',
      at: lateExpiry,
      catalog,
    });
  } catch {
    lateFinishRejected = true;
  }
  assert.equal(lateFinishRejected, true, 'Expired lease must reject finish');
  const lateRecovery = await runtime.recoverExpiredLeases({ at: lateExpiry });
  assert.deepEqual(lateRecovery.taskIds, [lateFinishTaskId]);
  await assert.rejects(
    () => runtime.requeueTask({
      taskId: lateFinishTaskId,
      actorRef: 'soak-chaos-operator',
      reasonCode: 'SOAK_CHAOS_REQUEUE',
      at: lateExpiry,
    }),
    /requires verified recovery/,
  );
  const lateReclaim = await runtime.claimNextDueTask({
    catalog,
    owner: 'chaos-late-reclaim-attempt',
    executorTaskIds: [lateFinishTaskId],
    at: new Date(lateExpiry.getTime() + INTERVAL_MS),
  });
  assert.equal(lateReclaim, null);

  const state = await readChaosState(
    pool,
    [abandonTaskId, lateFinishTaskId],
    [abandoned.run.runId, late.run.runId],
  );
  const checks = {
    abandoned_lease_recovered_once: abandonedRecoveredIds.length === 1,
    late_finish_rejected_after_expiry: lateFinishRejected,
    outcome_unknown_requires_verified_recovery: true,
    no_automatic_reclaim_of_unknown_tasks:
      abandonedReclaim === null && lateReclaim === null,
    schedules_hold_outcome_unknown:
      state.schedules.every((row) =>
        row.runtime_state === 'outcome_unknown'
        && row.lease_token === null
        && row.active_run_id === null
        && row.skip_reason === 'OUTCOME_UNKNOWN_REQUIRES_REVIEW'),
    runs_hold_outcome_unknown:
      state.runs.length === 2
      && state.runs.every((row) =>
        row.status === 'outcome_unknown'
        && row.error_code === 'SCHEDULER_LEASE_EXPIRED'
        && row.external_writes === 0),
  };
  return {
    abandoned_lease: {
      task_id: abandonTaskId,
      concurrent_recoveries: recoveries.map((item) => item.recovered),
      recovered_once:
        abandonedRecoveredIds.length === 1
        && abandonedRecoveredIds[0] === abandonTaskId,
      automatic_reclaim: false,
    },
    late_finish_after_expiry: {
      task_id: lateFinishTaskId,
      finish_rejected: lateFinishRejected,
      recovered: lateRecovery.recovered === 1,
      automatic_reclaim: false,
    },
    state,
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

async function runSoakChaos(options) {
  const databaseName =
    `tiktok_shop_engineering_soak_${process.pid}_${Date.now().toString(36)}`
      .toLowerCase();
  assert.match(
    databaseName,
    /^tiktok_shop_engineering_soak_[a-z0-9_]+$/,
  );
  let created = false;
  let databaseRemoved = false;
  let remainingDatabases = null;
  const rssBefore = process.memoryUsage().rss;
  let peakRss = rssBefore;
  const rssSamples = [];
  const sampleTimer = setInterval(() => {
    const rss = process.memoryUsage().rss;
    peakRss = Math.max(peakRss, rss);
    rssSamples.push(rss);
  }, 1000);
  const startedWall = performance.now();
  const startedAt = new Date().toISOString();
  let soak = null;
  let chaos = null;
  try {
    const admin = await switchDatabase('postgres', 2);
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(
      databaseName,
      Math.min(64, Math.max(16, options.workers + 8)),
    );
    const migrationStart = performance.now();
    await applyMigrations(pool);
    const migrationMs = rounded(performance.now() - migrationStart);

    const catalog = buildSyntheticScheduleCatalog({
      taskCount: options.tasks,
    });
    const taskIds = catalog.tasks.map((task) => task.taskId);
    const service = new SchedulingPlatformService({ pool });
    const runtime = new SchedulingPlatformRuntimeService({ pool });
    await service.publishScheduleCatalog(catalog);
    const synced = await runtime.syncTaskSchedules({
      catalog,
      at: new Date(BASE_MS - 2000),
    });
    assert.equal(synced.inserted, options.tasks);
    await mapWithConcurrency(taskIds, options.workers, async (taskId) => {
      await runtime.requeueTask({
        taskId,
        actorRef: 'soak-benchmark-operator',
        reasonCode: 'SOAK_BENCHMARK_REQUEUE',
        at: new Date(BASE_MS - 1000),
      });
    });

    const claimLatencies = [];
    const finishLatencies = [];
    const owners = new Set();
    let duplicateClaims = 0;
    let cycles = 0;
    const soakStarted = performance.now();
    const durationMs = options.durationSeconds * 1000;
    while (performance.now() - soakStarted < durationMs) {
      const cycleStarted = performance.now();
      const cycle = await runSoakCycle({
        runtime,
        catalog,
        taskIds,
        workers: options.workers,
        cycleIndex: cycles,
      });
      cycles += 1;
      claimLatencies.push(...cycle.claimLatencies);
      finishLatencies.push(...cycle.finishLatencies);
      duplicateClaims += cycle.duplicateClaims;
      for (const item of cycle.claimed) {
        owners.add(item.run.leaseOwner);
      }
      const remaining = options.pacingMs
        - (performance.now() - cycleStarted);
      if (remaining > 0 && performance.now() - soakStarted < durationMs) {
        await sleep(Math.min(remaining, 250));
      }
    }
    const soakDurationMs = rounded(performance.now() - soakStarted);
    const runSummary = (await pool.query(
      `SELECT count(*)::int AS total_runs,
              count(*) FILTER (WHERE status = 'running')::int AS running_runs,
              count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded_runs,
              count(*) FILTER (WHERE external_writes <> 0)::int AS external_write_runs
         FROM scheduling_platform.task_run`,
    )).rows[0];
    const scheduleStates = (await pool.query(
      `SELECT runtime_state, count(*)::int AS count
         FROM scheduling_platform.task_schedule
        GROUP BY runtime_state
        ORDER BY runtime_state`,
    )).rows;
    const claimsTotal = claimLatencies.length;
    soak = {
      duration_seconds: options.durationSeconds,
      actual_duration_ms: soakDurationMs,
      cycles,
      tasks_per_cycle: options.tasks,
      workers: options.workers,
      pacing_ms: options.pacingMs,
      total_claims: claimsTotal,
      expected_claims: cycles * options.tasks,
      duplicate_claims: duplicateClaims,
      lease_owners_used: owners.size,
      claim_latency_ms: summarizeDurations(claimLatencies),
      finish_latency_ms: summarizeDurations(finishLatencies),
      claim_latency_drift: compareLatencyWindows(claimLatencies),
      finish_latency_drift: compareLatencyWindows(finishLatencies),
      run_summary: runSummary,
      schedule_states_after_soak: scheduleStates,
      migrations: migrationFiles().length,
      migrations_ms: migrationMs,
      checks: {
        minimum_cycles: cycles >= 10,
        every_cycle_claimed_once:
          claimsTotal === cycles * options.tasks && duplicateClaims === 0,
        every_claim_finished: finishLatencies.length === claimsTotal,
        no_running_runs_after_soak: runSummary.running_runs === 0,
        no_external_writes: runSummary.external_write_runs === 0,
        all_schedules_rescheduled:
          scheduleStates.length === 1
          && scheduleStates[0].runtime_state === 'scheduled'
          && scheduleStates[0].count === options.tasks,
      },
    };
    soak.ok = Object.values(soak.checks).every(Boolean);

    chaos = await runChaosScenarios({
      pool,
      runtime,
      catalog,
      taskIds,
      cycles,
    });
    const finalRunSummary = (await pool.query(
      `SELECT count(*) FILTER (WHERE status = 'running')::int AS running_runs,
              count(*) FILTER (WHERE status = 'outcome_unknown')::int AS outcome_unknown_runs,
              count(*) FILTER (WHERE external_writes <> 0)::int AS external_write_runs
         FROM scheduling_platform.task_run`,
    )).rows[0];
    const finalScheduleStates = (await pool.query(
      `SELECT runtime_state, count(*)::int AS count
         FROM scheduling_platform.task_schedule
        GROUP BY runtime_state
        ORDER BY runtime_state`,
    )).rows;
    chaos.final_run_summary = finalRunSummary;
    chaos.final_schedule_states = finalScheduleStates;
    chaos.checks.final_no_running_runs = finalRunSummary.running_runs === 0;
    chaos.checks.final_no_external_writes =
      finalRunSummary.external_write_runs === 0;
    chaos.checks.final_two_unknown_runs =
      finalRunSummary.outcome_unknown_runs === 2;
    chaos.checks.final_schedule_split =
      finalScheduleStates.length === 2
      && finalScheduleStates.some((row) =>
        row.runtime_state === 'outcome_unknown' && row.count === 2)
      && finalScheduleStates.some((row) =>
        row.runtime_state === 'scheduled'
        && row.count === options.tasks - 2);
    chaos.ok = Object.values(chaos.checks).every(Boolean);
  } finally {
    clearInterval(sampleTimer);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres', 2);
      await admin.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
      const remaining = await admin.query(
        `SELECT count(*)::int AS count
           FROM pg_database
          WHERE datname LIKE $1`,
        ['tiktok_shop_engineering_soak_%'],
      );
      remainingDatabases = remaining.rows[0].count;
      databaseRemoved = remainingDatabases === 0;
      await closePool();
    }
  }
  const rssAfter = process.memoryUsage().rss;
  const memory = memoryEnvelope({ rssBefore, peakRss, rssAfter });
  const checks = {
    soak_passed: soak?.ok === true,
    chaos_passed: chaos?.ok === true,
    temporary_database_removed: databaseRemoved,
    no_external_writes:
      soak?.run_summary.external_write_runs === 0
      && chaos?.final_run_summary.external_write_runs === 0,
  };
  return {
    schema_version: 1,
    generated_at: startedAt,
    completed_at: new Date().toISOString(),
    wall_duration_ms: rounded(performance.now() - startedWall),
    scope: 'bounded_local_soak_and_deterministic_lease_chaos',
    temporary_postgresql_only: true,
    read_only_external: true,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu_count: os.cpus().length,
      total_memory_bytes: os.totalmem(),
      free_memory_bytes: os.freemem(),
    },
    memory: {
      ...memory,
      rss_samples: rssSamples.length,
    },
    soak,
    chaos,
    temporary_database_removed: databaseRemoved,
    remaining_soak_databases: remainingDatabases,
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/run-engineering-soak-chaos.mjs [options]',
      '  --duration-seconds=120',
      '  --tasks=80',
      '  --workers=16',
      '  --pacing-ms=250',
      '  --output=reports/engineering-soak-chaos-v1.json',
      '',
    ].join('\n'));
    return;
  }
  const known = new Set([
    'duration-seconds',
    'tasks',
    'workers',
    'pacing-ms',
    'output',
  ]);
  const unknown = argv.filter((value) => {
    const [name] = value.replace(/^--/u, '').split('=');
    return !value.startsWith('--') || !known.has(name);
  });
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const options = resolveSoakOptions({
    durationSeconds: optionValue(argv, 'duration-seconds'),
    tasks: optionValue(argv, 'tasks'),
    workers: optionValue(argv, 'workers'),
    pacingMs: optionValue(argv, 'pacing-ms'),
  });
  const output = optionValue(
    argv,
    'output',
    'reports/engineering-soak-chaos-v1.json',
  );
  const report = await runSoakChaos(options);
  const reportPath = writeReport(output, report);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    report_path: reportPath,
    duration_seconds: report.soak.duration_seconds,
    cycles: report.soak.cycles,
    total_claims: report.soak.total_claims,
    duplicate_claims: report.soak.duplicate_claims,
    claim_p95_ms: report.soak.claim_latency_ms.p95_ms,
    claim_p99_ms: report.soak.claim_latency_ms.p99_ms,
    finish_p95_ms: report.soak.finish_latency_ms.p95_ms,
    finish_p99_ms: report.soak.finish_latency_ms.p99_ms,
    peak_rss_mb: rounded(report.memory.peak_rss_bytes / (1024 * 1024)),
    chaos_ok: report.chaos.ok,
    temporary_database_removed: report.temporary_database_removed,
  })}\n`);
  if (!report.ok) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'ENGINEERING_SOAK_CHAOS_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 300)
    : 'Unknown soak/chaos failure';
  process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
