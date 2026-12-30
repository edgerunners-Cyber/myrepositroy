import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  evaluateNodeFailoverChecks,
  resolveNodeFailoverOptions,
} from '../lib/engineering-node-failover.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { buildSyntheticScheduleCatalog } from '../lib/engineering-load-harness.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const helperPath = path.join(projectRoot, 'scripts', 'engineering-node-worker.mjs');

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
    throw new Error('Node failover report must stay inside the project');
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

function spawnWorker({
  owner,
  totalTasks,
  taskStart,
  taskCount,
  claimAtMs,
  holdMs,
  applicationName,
  children,
}) {
  const child = spawn(process.execPath, [
    helperPath,
    `--owner=${owner}`,
    `--total-tasks=${totalTasks}`,
    `--task-start=${taskStart}`,
    `--task-count=${taskCount}`,
    `--claim-at-ms=${claimAtMs}`,
    `--hold-ms=${holdMs}`,
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      TIKTOK_SHOP_PG_APPLICATION_NAME: applicationName,
    },
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    if (output.stdout.length < 2048) {
      output.stdout += String(chunk).slice(0, 2048 - output.stdout.length);
    }
  });
  child.stderr.on('data', (chunk) => {
    if (output.stderr.length < 2048) {
      output.stderr += String(chunk).slice(0, 2048 - output.stderr.length);
    }
  });
  const record = { child, owner, output };
  children.add(record);
  child.once('exit', () => children.delete(record));
  return record;
}

function waitForExit(child, timeoutMs = 30_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Node worker did not exit in time'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitForActiveLease(pool, owner, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const result = await pool.query(`
      SELECT r.run_id::text, r.task_id, s.lease_expires_at
        FROM scheduling_platform.task_run AS r
        JOIN scheduling_platform.task_schedule AS s
          ON s.task_id = r.task_id
         AND s.active_run_id = r.run_id
       WHERE r.status = 'running'
         AND s.lease_owner = $1
       LIMIT 1
    `, [owner]);
    if (result.rows[0]) return result.rows[0];
    await sleep(20);
  }
  throw new Error(`active lease not observed for ${owner}`);
}

async function recoverAndVerify({
  runtime,
  catalog,
  lease,
  reclaimOwner,
}) {
  const expiry = new Date(Date.parse(lease.lease_expires_at));
  const recovery = await runtime.recoverExpiredLeases({
    at: new Date(expiry.getTime() + 1000),
  });
  const automatic = await runtime.claimNextDueTask({
    catalog,
    owner: reclaimOwner,
    executorTaskIds: [lease.task_id],
    at: new Date(expiry.getTime() + 15 * 60 * 1000 + 1000),
  });
  return {
    task_id: lease.task_id,
    recovered_count: recovery.recovered,
    outcome_unknown: recovery.taskIds.includes(lease.task_id),
    automatic_reclaim: automatic !== null,
  };
}

async function runNodeFailover(options) {
  const token = crypto.randomUUID().slice(0, 8);
  const databaseName =
    `tiktok_shop_engineering_failover_${process.pid}_${Date.now().toString(36)}_${token}`
      .toLowerCase();
  assert.match(databaseName, /^tiktok_shop_engineering_failover_[a-z0-9_]+$/);
  const children = new Set();
  let created = false;
  let databaseRemoved = false;
  let remainingDatabases = null;
  let nodeCrash = null;
  let databaseLoss = null;
  let finalState = null;
  const startedAt = new Date().toISOString();
  const startedWall = performance.now();

  try {
    const admin = await switchDatabase('postgres', 2, 'failover-admin');
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(
      databaseName,
      Math.min(32, options.workers + 8),
      `failover-parent-${token}`,
    );
    await applyMigrations(pool);
    const catalog = buildSyntheticScheduleCatalog({ taskCount: options.tasks });
    const taskIds = catalog.tasks.map((task) => task.taskId);
    const service = new SchedulingPlatformService({ pool });
    const runtime = new SchedulingPlatformRuntimeService({ pool });
    const baseMs = Date.now();
    await service.publishScheduleCatalog(catalog);
    const synced = await runtime.syncTaskSchedules({
      catalog,
      at: new Date(baseMs - 2000),
    });
    assert.equal(synced.inserted, options.tasks);
    await mapWithConcurrency(taskIds, options.workers, async (taskId) => {
      await runtime.requeueTask({
        taskId,
        actorRef: 'node-failover-operator',
        reasonCode: 'NODE_FAILOVER_PREPARE',
        at: new Date(baseMs - 1000),
      });
    });

    const nodeTaskCount = Math.max(12, Math.floor(options.tasks / 2));
    const dbTaskCount = Math.max(4, Math.floor(options.tasks / 4));
    const remainingStart = nodeTaskCount + dbTaskCount + 1;
    const remainingCount = Math.max(0, options.tasks - nodeTaskCount - dbTaskCount);

    const crashOwner = 'node-crash-victim';
    const crashWorker = spawnWorker({
      owner: crashOwner,
      totalTasks: options.tasks,
      taskStart: 1,
      taskCount: nodeTaskCount,
      claimAtMs: baseMs,
      holdMs: options.holdMs,
      applicationName: `failover-node-${token}`,
      children,
    });
    const crashLease = await waitForActiveLease(pool, crashOwner);
    crashWorker.child.kill('SIGKILL');
    const crashExit = await waitForExit(crashWorker.child);
    assert.notEqual(crashExit.code, 0);
    const crashNormals = Array.from({ length: options.workers - 1 }, (_, index) =>
      spawnWorker({
        owner: `node-crash-normal-${index + 1}`,
        totalTasks: options.tasks,
        taskStart: 1,
        taskCount: nodeTaskCount,
        claimAtMs: baseMs,
        holdMs: options.holdMs,
        applicationName: `failover-normal-${token}-${index + 1}`.slice(0, 63),
        children,
      }),
    );
    for (const worker of crashNormals) {
      const exit = await waitForExit(worker.child);
      assert.equal(exit.code, 0, worker.output.stderr || worker.output.stdout);
    }
    const crashRecovery = await recoverAndVerify({
      runtime,
      catalog,
      lease: crashLease,
      reclaimOwner: 'node-crash-reclaim-attempt',
    });
    nodeCrash = {
      victim_owner: crashOwner,
      victim_exit_code: crashExit.code,
      victim_signal: crashExit.signal,
      ...crashRecovery,
    };

    const dbOwner = 'database-loss-victim';
    const dbVictimApplication = `failover-db-${token}`;
    const dbWorker = spawnWorker({
      owner: dbOwner,
      totalTasks: options.tasks,
      taskStart: nodeTaskCount + 1,
      taskCount: dbTaskCount,
      claimAtMs: baseMs,
      holdMs: options.holdMs,
      applicationName: dbVictimApplication,
      children,
    });
    const dbLease = await waitForActiveLease(pool, dbOwner);
    const terminated = await pool.query(`
      SELECT count(*) FILTER (
               WHERE pg_terminate_backend(pid)
             )::int AS terminated
        FROM pg_stat_activity
       WHERE application_name = $1
         AND pid <> pg_backend_pid()
    `, [dbVictimApplication]);
    const terminatedBackends = terminated.rows[0]?.terminated ?? 0;
    const dbExit = await waitForExit(dbWorker.child);
    assert.equal(dbExit.code, 4, dbWorker.output.stderr || dbWorker.output.stdout);
    const dbNormals = Array.from({ length: options.workers - 1 }, (_, index) =>
      spawnWorker({
        owner: `database-normal-${index + 1}`,
        totalTasks: options.tasks,
        taskStart: nodeTaskCount + 1,
        taskCount: dbTaskCount,
        claimAtMs: baseMs,
        holdMs: options.holdMs,
        applicationName: `failover-db-normal-${token}-${index + 1}`.slice(0, 63),
        children,
      }),
    );
    for (const worker of dbNormals) {
      const exit = await waitForExit(worker.child);
      assert.equal(exit.code, 0, worker.output.stderr || worker.output.stdout);
    }
    const dbRecovery = await recoverAndVerify({
      runtime,
      catalog,
      lease: dbLease,
      reclaimOwner: 'database-loss-reclaim-attempt',
    });
    databaseLoss = {
      victim_owner: dbOwner,
      child_exit_code: dbExit.code,
      terminated_backends: terminatedBackends,
      ...dbRecovery,
    };

    if (remainingCount > 0) {
      const remainingWorkers = Math.min(options.workers - 1, remainingCount);
      const workers = Array.from({ length: remainingWorkers }, (_, index) =>
        spawnWorker({
          owner: `remaining-worker-${index + 1}`,
          totalTasks: options.tasks,
          taskStart: remainingStart,
          taskCount: remainingCount,
          claimAtMs: baseMs,
          holdMs: options.holdMs,
          applicationName: `failover-remaining-${token}-${index + 1}`.slice(0, 63),
          children,
        }),
      );
      for (const worker of workers) {
        const exit = await waitForExit(worker.child);
        assert.equal(exit.code, 0, worker.output.stderr || worker.output.stdout);
      }
    }

    const counts = (await pool.query(`
      SELECT count(*)::int AS total_runs,
             count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded_runs,
             count(*) FILTER (WHERE status = 'outcome_unknown')::int
               AS outcome_unknown_runs,
             count(*) FILTER (WHERE status = 'running')::int AS running_runs,
             count(*) FILTER (WHERE status = 'failed')::int AS failed_runs,
             count(*) FILTER (WHERE external_writes <> 0)::int
               AS external_write_runs
        FROM scheduling_platform.task_run
    `)).rows[0];
    const duplicates = (await pool.query(`
      SELECT count(*)::int AS duplicate_task_claims
        FROM (
          SELECT task_id
            FROM scheduling_platform.task_run
           GROUP BY task_id
          HAVING count(*) > 1
        ) AS duplicate_tasks
    `)).rows[0].duplicate_task_claims;
    const schedules = (await pool.query(`
      SELECT runtime_state, count(*)::int AS count
        FROM scheduling_platform.task_schedule
       GROUP BY runtime_state
       ORDER BY runtime_state
    `)).rows;
    finalState = {
      expected_tasks: options.tasks,
      ...counts,
      duplicate_task_claims: duplicates,
      schedule_states: schedules,
    };
  } finally {
    for (const record of children) {
      if (record.child.exitCode === null && record.child.signalCode === null) {
        record.child.kill('SIGKILL');
      }
    }
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres', 2, 'failover-cleanup');
      await admin.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
      const remaining = await admin.query(`
        SELECT count(*)::int AS count
          FROM pg_database
         WHERE datname LIKE 'tiktok_shop_engineering_failover_%'
      `);
      remainingDatabases = remaining.rows[0].count;
      databaseRemoved = remainingDatabases === 0;
      await closePool();
    }
  }

  const cleanup = {
    temporary_database_removed: databaseRemoved,
    remaining_failover_databases: remainingDatabases,
  };
  const evaluated = evaluateNodeFailoverChecks({
    nodeCrash,
    databaseLoss,
    finalState,
    cleanup,
  });
  return {
    schema_version: 1,
    generated_at: startedAt,
    completed_at: new Date().toISOString(),
    wall_duration_ms: Number((performance.now() - startedWall).toFixed(3)),
    scope: 'multi_process_node_crash_and_database_connection_loss',
    temporary_postgresql_only: true,
    external_write_count: 0,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu_count: os.cpus().length,
    },
    options,
    node_crash: nodeCrash,
    database_connection_loss: databaseLoss,
    final_state: finalState,
    cleanup,
    checks: evaluated.checks,
    ok: evaluated.ok,
  };
}

try {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/run-engineering-node-failover.mjs [options]',
      '  --tasks=60',
      '  --workers=4',
      '  --hold-ms=500',
      '  --output=reports/engineering-node-failover-v1.json',
      '',
    ].join('\n'));
  } else {
    const known = new Set(['tasks', 'workers', 'hold-ms', 'output']);
    const unknown = argv.filter((argument) => {
      const [name] = argument.replace(/^--/u, '').split('=');
      return !argument.startsWith('--') || !known.has(name);
    });
    if (unknown.length > 0) {
      throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
    }
    const options = resolveNodeFailoverOptions({
      tasks: optionValue(argv, 'tasks'),
      workers: optionValue(argv, 'workers'),
      holdMs: optionValue(argv, 'hold-ms'),
    });
    const output = optionValue(
      argv,
      'output',
      'reports/engineering-node-failover-v1.json',
    );
    const report = await runNodeFailover(options);
    const reportPath = writeReport(output, report);
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      report_path: reportPath,
      tasks: report.final_state.expected_tasks,
      succeeded_runs: report.final_state.succeeded_runs,
      outcome_unknown_runs: report.final_state.outcome_unknown_runs,
      duplicate_task_claims: report.final_state.duplicate_task_claims,
      external_write_runs: report.final_state.external_write_runs,
      temporary_database_removed:
        report.cleanup.temporary_database_removed,
    })}\n`);
    if (!report.ok) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    code: String(error?.code || 'NODE_FAILOVER_FAILED').slice(0, 80),
    message: String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 300),
  })}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
