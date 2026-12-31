import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { CapabilityAgentExecutor } from '../agent-platform/capability-executor.mjs';
import { AgentPlatformService } from '../agent-platform/service.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (
    resolved !== projectRoot
    && !resolved.startsWith(`${projectRoot}${path.sep}`)
  ) {
    throw new Error('Agent soak report must stay inside the project');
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
}

function quantile(values, probability) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * probability) - 1),
  );
  return sorted[index];
}

function rounded(value) {
  return Number(Number(value).toFixed(3));
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function migrationFiles() {
  return [
    path.join(projectRoot, 'database', 'migrations'),
    path.join(projectRoot, 'agent-platform', 'migrations'),
  ].flatMap((directory) => fs.readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => path.join(directory, name)));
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

async function runSoak({
  durationSeconds,
  concurrency,
  pacingMs,
  output,
}) {
  const databaseName =
    `tiktok_shop_agent_soak_${process.pid}_${Date.now().toString(36)}`
      .toLowerCase();
  assert.match(databaseName, /^tiktok_shop_agent_soak_[a-z0-9_]+$/);
  let created = false;
  let removed = false;
  let soak = null;
  let recovery = null;
  let verification = null;
  let report = null;
  let cleanupError = null;
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  const rssSamples = [];
  const memoryTimer = setInterval(() => {
    const rss = process.memoryUsage().rss;
    peakRss = Math.max(peakRss, rss);
    rssSamples.push(rss);
  }, 1_000);
  memoryTimer.unref?.();

  try {
    const admin = await switchDatabase('postgres', 2);
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(databaseName, concurrency + 4);
    const migrationStarted = performance.now();
    await applyMigrations(pool);
    const migrationMs = rounded(performance.now() - migrationStarted);
    const service = new AgentPlatformService({ pool });
    const catalog = await service.publishWorkforceCatalog();
    const executor = new CapabilityAgentExecutor({
      service,
      handlers: {
        'data.control_plane.health.snapshot': async () => ({
          ok: true,
          externalWrites: 0,
        }),
      },
    });
    const latencies = [];
    let completedCycles = 0;
    let completedRuns = 0;
    let failedRuns = 0;
    const soakStarted = performance.now();
    const targetMs = durationSeconds * 1_000;
    while (performance.now() - soakStarted < targetMs) {
      const cycleStarted = performance.now();
      const results = await Promise.all(
        Array.from({ length: concurrency }, (_, workerIndex) => (
          executor.execute({
            agentId: 'sg-capability-data-agent',
            capability: 'data.control_plane.health.snapshot',
            input: {
              cycle: completedCycles,
              worker: workerIndex,
            },
          })
        )),
      );
      completedRuns += results.length;
      failedRuns += results.filter((result) => !result.ok).length;
      completedCycles += 1;
      latencies.push(rounded(performance.now() - cycleStarted));
      const remaining = pacingMs - (performance.now() - cycleStarted);
      if (remaining > 0 && performance.now() - soakStarted < targetMs) {
        await sleep(Math.min(remaining, 250));
      }
    }
    const wallDurationMs = rounded(performance.now() - soakStarted);
    const expectedRuns = completedRuns;

    const recoveryService = new AgentPlatformService({
      pool,
      capabilityLeaseMs: 5_000,
    });
    const abandoned = await recoveryService.startCapabilityRun({
      agentId: 'sg-capability-data-agent',
      capability: 'data.control_plane.health.snapshot',
      inputSha256: 'a'.repeat(64),
    });
    await sleep(5_200);
    const recovered = await recoveryService.recoverExpiredCapabilityRuns();
    let lateCompletionRejected = false;
    try {
      await recoveryService.completeCapabilityRun({
        runId: abandoned.runId,
        leaseToken: abandoned.leaseToken,
        status: 'succeeded',
        outputSha256: 'b'.repeat(64),
      });
    } catch {
      lateCompletionRejected = true;
    }

    const counts = (await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'running')::int AS running,
              count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (
                WHERE error_code = 'CAPABILITY_LEASE_EXPIRED'
              )::int AS lease_expired,
              count(*) FILTER (
                WHERE external_writes <> 0
              )::int AS external_write_runs,
              COALESCE(
                MAX(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000),
                0
              ) AS longest_ms
         FROM agent_platform.capability_run`,
    )).rows[0];
    verification = await recoveryService.verify();
    const split = Math.max(1, Math.floor(latencies.length / 10));
    const firstP95 = quantile(latencies.slice(0, split), 0.95);
    const lastP95 = quantile(latencies.slice(-split), 0.95);
    const rssGrowth = peakRss - baselineRss;
    const checks = {
      cyclesCompleted: completedCycles > 0,
      normalRunsSucceeded: failedRuns === 0,
      expectedRunCount:
        Number(counts.succeeded) === expectedRuns,
      noRunningRuns: Number(counts.running) === 0,
      leaseRecoveryExactlyOnce:
        recovered.recovered === 1
        && Number(counts.lease_expired) === 1,
      lateCompletionRejected,
      noAutomaticRetry: recovered.attemptCountRemains === 1,
      noExternalWrites:
        Number(counts.external_write_runs) === 0
        && verification.snapshot.capabilityExternalWriteRuns === 0,
      verificationPassed: verification.ok === true,
      memoryBounded: rssGrowth < 256 * 1024 * 1024,
      latencyStable: lastP95 <= Math.max(firstP95 * 3, firstP95 + 250),
    };
    soak = {
      duration_seconds: rounded(wallDurationMs / 1_000),
      cycles: completedCycles,
      normal_runs: expectedRuns,
      concurrency,
      pacing_ms: pacingMs,
      failed_normal_runs: failedRuns,
      latency_ms: {
        p50: quantile(latencies, 0.5),
        p95: quantile(latencies, 0.95),
        p99: quantile(latencies, 0.99),
        first_window_p95: firstP95,
        last_window_p95: lastP95,
      },
      memory_bytes: {
        baseline_rss: baselineRss,
        peak_rss: peakRss,
        growth: rssGrowth,
        samples: rssSamples.length,
      },
      database_counts: {
        total: Number(counts.total),
        running: Number(counts.running),
        succeeded: Number(counts.succeeded),
        failed: Number(counts.failed),
        lease_expired: Number(counts.lease_expired),
        external_write_runs: Number(counts.external_write_runs),
        longest_ms: rounded(counts.longest_ms),
      },
      checks,
      ok: Object.values(checks).every(Boolean),
    };
    recovery = {
      run_id: abandoned.runId,
      recovered: recovered.recovered,
      attempt_count_remains: recovered.attemptCountRemains,
      late_completion_rejected: lateCompletionRejected,
      external_writes: recovered.externalWrites,
    };
    report = {
      schema_version: 'agent-platform-soak.v1',
      generated_at: new Date().toISOString(),
      started_at: startedAt,
      wall_duration_ms: rounded(performance.now() - wallStart),
      scope: 'temporary_postgresql_deterministic_capability_agents_only',
      database: databaseName,
      catalog: {
        catalog_version: catalog.catalogVersion,
        agent_count: catalog.agentCount,
        capability_agent_count: catalog.capabilityAgentCount,
        capability_count: catalog.capabilityCount,
      },
      migration_ms: migrationMs,
      soak,
      recovery,
      verification,
      external_writes: 0,
      ok: soak.ok === true && verification.ok === true,
    };
    return report;
  } finally {
    clearInterval(memoryTimer);
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres', 2);
      try {
        const exists = await admin.query(
          'SELECT 1 FROM pg_database WHERE datname = $1',
          [databaseName],
        );
        if (exists.rows.length === 1) {
          await admin.query(`DROP DATABASE "${databaseName}"`);
          removed = true;
        }
      } finally {
        await closePool();
      }
    }
    if (created && !removed) {
      cleanupError = new Error(
        `Agent soak temporary database was not removed: ${databaseName}`,
      );
    }
    if (report !== null) {
      report.temporary_database = {
        name: databaseName,
        removed: created && removed,
      };
      if (report.soak) {
        report.soak.checks.temporaryDatabaseRemoved =
          created && removed;
        report.soak.ok = Object.values(report.soak.checks)
          .every(Boolean);
      }
      report.ok = report.soak?.ok === true
        && report.verification?.ok === true
        && created
        && removed;
      writeReport(output, report);
    }
    if (cleanupError !== null) throw cleanupError;
  }
}

const durationSeconds = Number(optionValue(
  process.argv.slice(2),
  'duration-seconds',
  '600',
));
const concurrency = Number(optionValue(
  process.argv.slice(2),
  'concurrency',
  '4',
));
const pacingMs = Number(optionValue(process.argv.slice(2), 'pacing-ms', '100'));
const output = optionValue(
  process.argv.slice(2),
  'output',
  'reports/agent-platform-soak-v1.json',
);
if (
  !Number.isSafeInteger(durationSeconds)
  || durationSeconds < 5
  || durationSeconds > 7_200
  || !Number.isSafeInteger(concurrency)
  || concurrency < 1
  || concurrency > 16
  || !Number.isSafeInteger(pacingMs)
  || pacingMs < 0
  || pacingMs > 60_000
) {
  process.stderr.write('Agent soak options are invalid\n');
  process.exit(2);
}
const report = await runSoak({
  durationSeconds,
  concurrency,
  pacingMs,
  output,
});
process.stdout.write(`${JSON.stringify({
  ok: report.ok,
  report,
})}\n`);
if (!report.ok) process.exitCode = 1;
