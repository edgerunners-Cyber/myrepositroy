import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  evaluateMultinodeSoakChecks,
  resolveMultinodeSoakOptions,
} from '../lib/engineering-multinode-soak.mjs';
import {
  buildSyntheticScheduleCatalog,
  summarizeDurations,
} from '../lib/engineering-load-harness.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const workerPath = path.join(
  projectRoot,
  'scripts',
  'engineering-multinode-soak-worker.mjs',
);

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)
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

async function switchDatabase(name, poolMax, applicationName) {
  await closePool();
  process.env.TIKTOK_SHOP_PG_DATABASE = name;
  process.env.TIKTOK_SHOP_PG_POOL_MAX = String(poolMax);
  process.env.TIKTOK_SHOP_PG_APPLICATION_NAME = applicationName;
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

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (resolved !== projectRoot && !resolved.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error('Multi-node soak report must stay inside the project');
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, resolved);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
    throw error;
  }
  return resolved;
}

function createNodeHandle({
  nodeIndex,
  nodeCount,
  taskCount,
  baseMs,
  databaseName,
}) {
  const child = fork(workerPath, [], {
    cwd: projectRoot,
    env: {
      ...process.env,
      TIKTOK_SHOP_PG_DATABASE: databaseName,
      TIKTOK_SHOP_PG_POOL_MAX: '8',
      TIKTOK_SHOP_PG_APPLICATION_NAME: `multinode-soak-${nodeIndex}`,
      SOAK_NODE_INDEX: String(nodeIndex),
      SOAK_NODE_COUNT: String(nodeCount),
      SOAK_TASK_COUNT: String(taskCount),
      SOAK_BASE_MS: String(baseMs),
    },
    execArgv: [],
    silent: true,
  });
  const handle = {
    nodeIndex,
    child,
    readyResolve: null,
    readyReject: null,
    pending: null,
    shuttingDown: false,
    unexpectedExit: false,
    rssPeak: 0,
    stderr: '',
  };
  const readyPromise = new Promise((resolve, reject) => {
    handle.readyResolve = resolve;
    handle.readyReject = reject;
  });
  child.stderr.on('data', (chunk) => {
    if (handle.stderr.length < 1024) {
      handle.stderr += String(chunk).slice(0, 1024 - handle.stderr.length);
    }
  });
  child.on('message', (message) => {
    if (message?.type === 'ready' && handle.readyResolve) {
      handle.readyResolve();
      handle.readyResolve = null;
      handle.readyReject = null;
      return;
    }
    if (!handle.pending) return;
    if (message?.type === 'cycle_result') {
      handle.rssPeak = Math.max(handle.rssPeak, Number(message.rssBytes || 0));
      const resolve = handle.pending.resolve;
      handle.pending = null;
      resolve(message);
      return;
    }
    if (message?.type === 'cycle_error') {
      const reject = handle.pending.reject;
      handle.pending = null;
      reject(new Error(`${message.code}: ${message.message}`));
      return;
    }
    if (message?.type === 'shutdown_complete') {
      const resolve = handle.pending?.resolve;
      handle.pending = null;
      resolve?.(message);
    }
  });
  child.once('exit', (code, signal) => {
    if (!handle.shuttingDown) handle.unexpectedExit = true;
    if (handle.readyReject) {
      handle.readyReject(
        new Error(`soak node ${nodeIndex} exited before ready: ${code ?? signal}`),
      );
      handle.readyReject = null;
      handle.readyResolve = null;
    }
    if (handle.pending) {
      const reject = handle.pending.reject;
      handle.pending = null;
      reject(
        new Error(`soak node ${nodeIndex} exited: ${code ?? signal}`),
      );
    }
  });
  handle.ready = () => readyPromise;
  handle.request = (message) => new Promise((resolve, reject) => {
    if (handle.unexpectedExit || handle.child.exitCode !== null) {
      reject(new Error(`soak node ${nodeIndex} unavailable`));
      return;
    }
    handle.pending = { resolve, reject };
    handle.child.send(message);
  });
  handle.shutdown = async () => {
    handle.shuttingDown = true;
    if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
    try {
      await Promise.race([
        handle.request({ type: 'shutdown' }),
        sleep(5000).then(() => {
          throw new Error(`soak node ${nodeIndex} shutdown timeout`);
        }),
      ]);
    } finally {
      if (handle.child.exitCode === null && handle.child.signalCode === null) {
        handle.child.kill('SIGKILL');
      }
    }
  };
  return handle;
}

async function runMultinodeSoak(options) {
  const token = `${process.pid}_${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_');
  const databaseName = `tiktok_shop_engineering_multinode_soak_${token}`;
  if (!/^tiktok_shop_engineering_multinode_soak_[a-z0-9_]+$/.test(databaseName)) {
    throw new Error('multi-node soak database name invalid');
  }
  const nodes = [];
  let created = false;
  let databaseRemoved = false;
  let remainingDatabases = null;
  const startedAt = new Date().toISOString();
  const startedWall = performance.now();
  let summary = null;
  let nodeMemory = [];

  try {
    const admin = await switchDatabase('postgres', 2, 'multinode-soak-admin');
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(databaseName, 8, 'multinode-soak-parent');
    await applyMigrations(pool);
    const catalog = buildSyntheticScheduleCatalog({ taskCount: options.tasks });
    const taskIds = catalog.tasks.map((task) => task.taskId);
    const baseMs = Date.now();
    const service = new SchedulingPlatformService({ pool });
    const runtime = new SchedulingPlatformRuntimeService({ pool });
    await service.publishScheduleCatalog(catalog);
    const synced = await runtime.syncTaskSchedules({
      catalog,
      at: new Date(baseMs - 2000),
    });
    if (synced.inserted !== options.tasks) {
      throw new Error('multi-node soak schedule seed mismatch');
    }
    for (const taskId of taskIds) {
      await runtime.requeueTask({
        taskId,
        actorRef: 'multinode-soak-operator',
        reasonCode: 'MULTINODE_SOAK_PREPARE',
        at: new Date(baseMs - 1000),
      });
    }

    for (let index = 1; index <= options.nodes; index += 1) {
      nodes.push(createNodeHandle({
        nodeIndex: index,
        nodeCount: options.nodes,
        taskCount: options.tasks,
        baseMs,
        databaseName,
      }));
    }
    await Promise.all(nodes.map((node) => node.ready()));

    const claimLatencies = [];
    const finishLatencies = [];
    let cycles = 0;
    let totalClaims = 0;
    let finishedClaims = 0;
    let duplicateClaims = 0;
    const soakStarted = performance.now();
    const durationMs = options.durationSeconds * 1000;
    while (performance.now() - soakStarted < durationMs) {
      const cycleStarted = performance.now();
      const results = await Promise.all(
        nodes.map((node) => node.request({ type: 'cycle', cycleIndex: cycles })),
      );
      const claimed = results.flatMap((result) => result.claimedTaskIds);
      const unique = new Set(claimed);
      duplicateClaims += claimed.length - unique.size;
      if (claimed.length !== options.tasks || unique.size !== options.tasks) {
        throw new Error(
          `multi-node soak cycle ${cycles} claim mismatch `
          + `claimed=${claimed.length} unique=${unique.size}`,
        );
      }
      for (const result of results) {
        claimLatencies.push(...result.claimLatencies);
        finishLatencies.push(...result.finishLatencies);
      }
      totalClaims += claimed.length;
      finishedClaims += results.reduce(
        (sum, result) => sum + result.finishLatencies.length,
        0,
      );
      cycles += 1;
      const remaining = options.pacingMs - (performance.now() - cycleStarted);
      if (remaining > 0 && performance.now() - soakStarted < durationMs) {
        await sleep(Math.min(remaining, options.pacingMs));
      }
    }

    const runSummary = (await pool.query(`
      SELECT count(*)::int AS total_runs,
             count(*) FILTER (WHERE status = 'running')::int AS running_runs,
             count(*) FILTER (WHERE status = 'failed')::int AS failed_runs,
             count(*) FILTER (WHERE status = 'outcome_unknown')::int
               AS outcome_unknown_runs,
             count(*) FILTER (WHERE external_writes <> 0)::int
               AS external_write_runs
        FROM scheduling_platform.task_run
    `)).rows[0];
    const scheduleSummary = (await pool.query(`
      SELECT count(*) FILTER (WHERE runtime_state = 'scheduled')::int
               AS scheduled_tasks,
             count(*) FILTER (WHERE runtime_state = 'outcome_unknown')::int
               AS outcome_unknown_tasks
        FROM scheduling_platform.task_schedule
    `)).rows[0];
    const unexpectedWorkerExits = nodes.filter((node) => node.unexpectedExit).length;
    summary = {
      cycles,
      tasks: options.tasks,
      nodes: options.nodes,
      pacing_ms: options.pacingMs,
      actual_duration_ms: Number((performance.now() - soakStarted).toFixed(3)),
      active_nodes: nodes.filter((node) => !node.unexpectedExit).length,
      unexpected_worker_exits: unexpectedWorkerExits,
      total_claims: totalClaims,
      finished_claims: finishedClaims,
      duplicate_claims: duplicateClaims,
      claim_latency_ms: summarizeDurations(claimLatencies),
      finish_latency_ms: summarizeDurations(finishLatencies),
      total_runs: runSummary.total_runs,
      running_runs: runSummary.running_runs,
      failed_runs: runSummary.failed_runs,
      outcome_unknown_runs: runSummary.outcome_unknown_runs,
      external_write_runs: runSummary.external_write_runs,
      scheduled_tasks: scheduleSummary.scheduled_tasks,
      outcome_unknown_tasks: scheduleSummary.outcome_unknown_tasks,
    };
  } finally {
    await Promise.allSettled(nodes.map((node) => node.shutdown()));
    nodeMemory = nodes.map((node) => ({
      node_index: node.nodeIndex,
      peak_rss_bytes: node.rssPeak,
      peak_rss_mb: Number((node.rssPeak / (1024 * 1024)).toFixed(3)),
      unexpected_exit: node.unexpectedExit,
    }));
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres', 2, 'multinode-soak-cleanup');
      await admin.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
      const remaining = await admin.query(`
        SELECT count(*)::int AS count
          FROM pg_database
         WHERE datname LIKE 'tiktok_shop_engineering_multinode_soak_%'
      `);
      remainingDatabases = remaining.rows[0].count;
      databaseRemoved = remainingDatabases === 0;
      await closePool();
    }
  }

  const cleanup = {
    temporary_database_removed: databaseRemoved,
    remaining_soak_databases: remainingDatabases,
  };
  const evaluated = evaluateMultinodeSoakChecks({ summary, cleanup });
  return {
    schema_version: 1,
    generated_at: startedAt,
    completed_at: new Date().toISOString(),
    wall_duration_ms: Number((performance.now() - startedWall).toFixed(3)),
    scope: 'real_multiprocess_multihour_scheduler_soak',
    temporary_postgresql_only: true,
    external_writes: 0,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu_count: os.cpus().length,
    },
    options,
    summary,
    node_memory: nodeMemory,
    cleanup,
    checks: evaluated.checks,
    ok: evaluated.ok,
  };
}

try {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/run-engineering-multinode-soak.mjs [options]',
      '  --duration-seconds=7200',
      '  --tasks=10',
      '  --nodes=4',
      '  --pacing-ms=1000',
      '  --output=reports/engineering-multinode-soak-v1.json',
      '',
    ].join('\n'));
  } else {
    const known = new Set(['duration-seconds', 'tasks', 'nodes', 'pacing-ms', 'output']);
    const unknown = argv.filter((argument) => {
      const [name] = argument.replace(/^--/u, '').split('=');
      return !argument.startsWith('--') || !known.has(name);
    });
    if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
    const options = resolveMultinodeSoakOptions({
      durationSeconds: optionValue(argv, 'duration-seconds'),
      tasks: optionValue(argv, 'tasks'),
      nodes: optionValue(argv, 'nodes'),
      pacingMs: optionValue(argv, 'pacing-ms'),
    });
    const output = optionValue(
      argv,
      'output',
      'reports/engineering-multinode-soak-v1.json',
    );
    const report = await runMultinodeSoak(options);
    const reportPath = writeReport(output, report);
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      report_path: reportPath,
      duration_seconds: options.durationSeconds,
      cycles: report.summary.cycles,
      nodes: report.summary.nodes,
      total_claims: report.summary.total_claims,
      duplicate_claims: report.summary.duplicate_claims,
      external_writes: report.summary.external_write_runs,
      temporary_database_removed:
        report.cleanup.temporary_database_removed,
    })}\n`);
    if (!report.ok) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    code: String(error?.code || 'MULTINODE_SOAK_FAILED').slice(0, 80),
    message: String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 300),
  })}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
