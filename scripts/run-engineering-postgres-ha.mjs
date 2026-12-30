import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  assertSafePostgresHaDirectory,
  evaluatePostgresHaChecks,
} from '../lib/engineering-postgres-ha.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const postgresRoot = 'D:\\codex\\tools\\postgresql-18.7\\pgsql';
const postgresBin = path.join(postgresRoot, 'bin');
const tempRootBase = path.resolve('D:\\codex\\app-data\\tmp');
const productionPort = Number(process.env.TIKTOK_SHOP_PG_PORT || 55432);

function toolPath(name) {
  const executable = path.join(postgresBin, `${name}.exe`);
  if (!fs.existsSync(executable)) {
    throw new Error(`PostgreSQL tool missing: ${name}`);
  }
  return executable;
}

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function runTool(name, args, {
  allowFailure = false,
  timeoutMs = 120_000,
  env = process.env,
} = {}) {
  try {
    const stdout = execFileSync(toolPath(name), args, {
      encoding: 'utf8',
      env,
      shell: false,
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (error) {
    const result = {
      ok: false,
      status: Number.isInteger(error?.status) ? error.status : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
    };
    if (!allowFailure) {
      throw new Error(
        `${name} failed (${result.status ?? 'unknown'}): `
        + `${result.stderr || result.stdout || error.message}`.replace(/[\r\n]+/g, ' ').slice(0, 300),
      );
    }
    return result;
  }
}

function runToolQuiet(name, args, {
  allowFailure = false,
  timeoutMs = 120_000,
  env = process.env,
} = {}) {
  const result = spawnSync(toolPath(name), args, {
    env,
    shell: false,
    timeout: timeoutMs,
    windowsHide: true,
    stdio: 'ignore',
  });
  if (result.error || result.status !== 0) {
    if (!allowFailure) {
      throw new Error(
        `${name} failed (${result.status ?? 'unknown'}): `
        + `${result.error?.message ?? 'no diagnostic'}`.slice(0, 300),
      );
    }
    return { ok: false, status: result.status ?? null };
  }
  return { ok: true, status: 0 };
}

function psql(port, sql, { timeoutMs = 15_000 } = {}) {
  const result = runTool('psql', [
    '-h', '127.0.0.1',
    '-p', String(port),
    '-U', 'postgres',
    '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1',
    '-X',
    '-A',
    '-t',
    '-c', sql,
  ], {
    timeoutMs,
    env: {
      ...process.env,
      PGCONNECT_TIMEOUT: '5',
      PGPASSWORD: '',
    },
  });
  return result.stdout.trim();
}

function isReady(port) {
  return runTool('pg_isready', [
    '-h', '127.0.0.1',
    '-p', String(port),
    '-d', 'postgres',
    '-U', 'postgres',
    '-q',
  ], {
    allowFailure: true,
    timeoutMs: 5000,
  }).ok;
}

async function waitReady(port, expected, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (isReady(port) === expected) return true;
    await sleep(100);
  }
  return false;
}

async function waitSql(port, sql, predicate, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs;
  let last = null;
  while (performance.now() < deadline) {
    try {
      last = psql(port, sql);
      if (predicate(last)) return last;
    } catch {
      // Startup or promotion can briefly reject connections.
    }
    await sleep(100);
  }
  throw new Error(`SQL condition timed out: ${last ?? 'no result'}`);
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

async function allocatePorts() {
  const ports = [];
  while (ports.length < 3) {
    const port = await reservePort();
    assert.ok(Number.isSafeInteger(port) && port > 0);
    if (port !== productionPort && !ports.includes(port)) ports.push(port);
  }
  return {
    primary: ports[0],
    promoted: ports[1],
    rebuiltStandby: ports[2],
  };
}

function startCluster(directory, logPath, options) {
  runToolQuiet('pg_ctl', [
    'start',
    '-D', directory,
    '-l', logPath,
    '-o', options,
    '-w',
    '-t', '60',
  ]);
}

function stopCluster(directory, mode = 'fast') {
  return runToolQuiet('pg_ctl', [
    'stop',
    '-D', directory,
    '-m', mode,
    '-w',
    '-t', '60',
  ], { allowFailure: true });
}

function writeReport(outputPath, report) {
  const resolved = path.resolve(projectRoot, outputPath);
  if (
    resolved !== projectRoot
    && !resolved.startsWith(`${projectRoot}${path.sep}`)
  ) {
    throw new Error('PostgreSQL HA report must stay inside the project');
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

function writeEndpointAtomic(endpointPath, value) {
  const temporary = `${endpointPath}.${process.pid}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx');
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, endpointPath);
  return !fs.existsSync(temporary);
}

async function runPostgresHaDrill() {
  const token = crypto.randomUUID().slice(0, 8);
  const tempRoot = path.join(
    tempRootBase,
    `codex-pg-ha-${process.pid}-${token}`,
  );
  assertSafePostgresHaDirectory({ tempRoot: tempRootBase, directory: tempRoot });
  const primaryDirectory = path.join(tempRoot, 'primary');
  const replicaDirectory = path.join(tempRoot, 'replica');
  const rebuiltDirectory = path.join(tempRoot, 'rebuilt-standby');
  const ports = await allocatePorts();
  const startedAt = new Date().toISOString();
  const startedWall = performance.now();
  const started = {
    primary: false,
    promoted: false,
    rebuiltStandby: false,
  };
  let replication = null;
  let failover = null;
  let orchestration = null;
  let fencedPrimary = null;
  let rebuiltStandby = null;
  let cleanup = null;

  try {
    fs.mkdirSync(tempRoot, { recursive: true });
    runTool('initdb', [
      '-D', primaryDirectory,
      '--username=postgres',
      '--auth=trust',
      '--encoding=UTF8',
    ]);
    const primaryOptions = [
      '-p', ports.primary,
      '-h', '127.0.0.1',
      '-c', 'wal_level=replica',
      '-c', 'max_wal_senders=8',
      '-c', 'max_replication_slots=8',
      '-c', 'wal_keep_size=256MB',
      '-c', 'hot_standby=on',
      '-c', 'listen_addresses=127.0.0.1',
      '-c', 'fsync=on',
    ].join(' ');
    startCluster(
      primaryDirectory,
      path.join(tempRoot, 'primary.log'),
      primaryOptions,
    );
    started.primary = true;
    assert.equal(await waitReady(ports.primary, true), true);

    psql(ports.primary, `
      CREATE ROLE replicator WITH REPLICATION LOGIN;
      CREATE TABLE ha_drill (
        id integer PRIMARY KEY,
        phase text NOT NULL,
        generation integer NOT NULL
      );
      INSERT INTO ha_drill
        SELECT value, 'before_failover', 1
          FROM generate_series(1, 100) AS value;
      INSERT INTO ha_drill VALUES (101, 'streamed_before_failover', 1);
      CHECKPOINT;
    `);
    const endpointPath = path.join(tempRoot, 'primary-endpoint.json');
    writeEndpointAtomic(endpointPath, {
      generation: 1,
      primary_port: ports.primary,
      role: 'primary',
    });

    runTool('pg_basebackup', [
      '-h', '127.0.0.1',
      '-p', String(ports.primary),
      '-U', 'replicator',
      '-D', replicaDirectory,
      '-X', 'stream',
      '-R',
      '-c', 'fast',
      '--no-password',
    ], {
      env: { ...process.env, PGPASSWORD: '' },
      timeoutMs: 120_000,
    });
    startCluster(
      replicaDirectory,
      path.join(tempRoot, 'replica.log'),
      [
        '-p', ports.promoted,
        '-h', '127.0.0.1',
        '-c', 'hot_standby=on',
        '-c', 'listen_addresses=127.0.0.1',
      ].join(' '),
    );
    started.promoted = true;
    assert.equal(await waitReady(ports.promoted, true), true);

    const streamingState = await waitSql(
      ports.primary,
      `SELECT state FROM pg_stat_replication ORDER BY application_name LIMIT 1`,
      (value) => value === 'streaming',
    );
    const replicaCountBefore = Number(await waitSql(
      ports.promoted,
      'SELECT count(*) FROM ha_drill',
      (value) => Number(value) === 101,
    ));
    const replicaInRecoveryBefore = await psql(
      ports.promoted,
      'SELECT pg_is_in_recovery()',
    );
    assert.equal(replicaInRecoveryBefore, 't');
    replication = {
      production_touched: false,
      replication_state: streamingState,
      replica_in_recovery: replicaInRecoveryBefore === 't',
      pre_failover_count: replicaCountBefore,
      pre_failover_sentinel_visible: replicaCountBefore === 101,
    };

    stopCluster(primaryDirectory, 'immediate');
    const primaryStopped = await waitReady(ports.primary, false, 10_000);
    runTool('pg_ctl', [
      'promote',
      '-D', replicaDirectory,
      '-w',
      '-t', '60',
    ]);
    assert.equal(await waitReady(ports.promoted, true), true);
    const promotedInRecovery = await waitSql(
      ports.promoted,
      'SELECT pg_is_in_recovery()',
      (value) => value === 'f',
    );
    const countAfterPromotion = Number(await psql(
      ports.promoted,
      'SELECT count(*) FROM ha_drill',
    ));
    psql(
      ports.promoted,
      `INSERT INTO ha_drill VALUES (102, 'after_failover', 2) RETURNING id`,
    );
    const countAfterNewWrite = Number(await psql(
      ports.promoted,
      'SELECT count(*) FROM ha_drill',
    ));
    const endpointTempRemoved = writeEndpointAtomic(endpointPath, {
      generation: 2,
      primary_port: ports.promoted,
      role: 'primary',
    });
    const endpoint = JSON.parse(fs.readFileSync(endpointPath, 'utf8'));
    orchestration = {
      endpoint_generation: endpoint.generation,
      endpoint_port: endpoint.primary_port,
      promoted_port: ports.promoted,
      endpoint_temp_removed: endpointTempRemoved,
      endpoint_path: 'primary-endpoint.json',
    };
    failover = {
      primary_stopped: primaryStopped,
      promoted: true,
      replica_in_recovery: promotedInRecovery === 't',
      accepts_writes: countAfterNewWrite === 102,
      sentinel_preserved: countAfterPromotion === 101,
      new_primary_write_visible: countAfterNewWrite === 102,
      expected_count_after_promotion: 101,
      expected_count_after_new_write: 102,
      expected_count_after_fenced_write: 103,
    };

    fs.writeFileSync(path.join(primaryDirectory, 'standby.signal'), '');
    fs.appendFileSync(
      path.join(primaryDirectory, 'postgresql.auto.conf'),
      `\nprimary_conninfo = 'host=127.0.0.1 port=${ports.promoted} user=replicator application_name=fenced_old_primary'\n`,
      'utf8',
    );
    startCluster(
      primaryDirectory,
      path.join(tempRoot, 'old-primary-fenced.log'),
      [
        '-p', ports.primary,
        '-h', '127.0.0.1',
        '-c', 'hot_standby=on',
        '-c', 'listen_addresses=127.0.0.1',
      ].join(' '),
    );
    assert.equal(await waitReady(ports.primary, true), true);
    const oldPrimaryInRecovery = await waitSql(
      ports.primary,
      'SELECT pg_is_in_recovery()',
      (value) => value === 't',
    );
    const oldPrimaryGenerationTwoCount = Number(await waitSql(
      ports.primary,
      'SELECT count(*) FROM ha_drill WHERE generation = 2',
      (value) => Number(value) === 1,
    ));
    psql(
      ports.promoted,
      `INSERT INTO ha_drill VALUES (103, 'after_old_primary_fenced', 2) RETURNING id`,
    );
    const oldPrimaryPostWriteCount = Number(await waitSql(
      ports.primary,
      'SELECT count(*) FROM ha_drill',
      (value) => Number(value) === 103,
    ));
    fencedPrimary = {
      in_recovery: oldPrimaryInRecovery === 't',
      primary_write_capable: oldPrimaryInRecovery === 't' ? false : true,
      received_generation_two_write: oldPrimaryGenerationTwoCount >= 1,
      post_write_count: oldPrimaryPostWriteCount,
    };

    runTool('pg_basebackup', [
      '-h', '127.0.0.1',
      '-p', String(ports.promoted),
      '-U', 'replicator',
      '-D', rebuiltDirectory,
      '-X', 'stream',
      '-R',
      '-c', 'fast',
      '--no-password',
    ], {
      env: { ...process.env, PGPASSWORD: '' },
      timeoutMs: 120_000,
    });
    startCluster(
      rebuiltDirectory,
      path.join(tempRoot, 'rebuilt.log'),
      [
        '-p', ports.rebuiltStandby,
        '-h', '127.0.0.1',
        '-c', 'hot_standby=on',
        '-c', 'listen_addresses=127.0.0.1',
      ].join(' '),
    );
    started.rebuiltStandby = true;
    assert.equal(await waitReady(ports.rebuiltStandby, true), true);
    const rebuiltReplicationState = await waitSql(
      ports.promoted,
      `SELECT state FROM pg_stat_replication ORDER BY application_name LIMIT 1`,
      (value) => value === 'streaming',
    );
    const rebuiltInRecovery = await psql(
      ports.rebuiltStandby,
      'SELECT pg_is_in_recovery()',
    );
    assert.equal(rebuiltInRecovery, 't');
    const rebuiltSeededCount = Number(await waitSql(
      ports.rebuiltStandby,
      'SELECT count(*) FROM ha_drill',
      (value) => Number(value) === 103,
    ));
    psql(
      ports.promoted,
      `INSERT INTO ha_drill VALUES (104, 'after_rebuild', 2) RETURNING id`,
    );
    const rebuiltPostWriteCount = Number(await waitSql(
      ports.rebuiltStandby,
      'SELECT count(*) FROM ha_drill',
      (value) => Number(value) === 104,
    ));
    rebuiltStandby = {
      replication_state: rebuiltReplicationState,
      in_recovery: rebuiltInRecovery === 't',
      seeded_count: rebuiltSeededCount,
      post_write_count: rebuiltPostWriteCount,
    };
  } finally {
    if (started.rebuiltStandby) stopCluster(rebuiltDirectory, 'fast');
    if (started.promoted) stopCluster(replicaDirectory, 'fast');
    if (started.primary) stopCluster(primaryDirectory, 'fast');
    const clusterProcessesStopped = !isReady(ports.primary)
      && !isReady(ports.promoted)
      && !isReady(ports.rebuiltStandby);
    const safeTempRoot = assertSafePostgresHaDirectory({
      tempRoot: tempRootBase,
      directory: tempRoot,
    });
    fs.rmSync(safeTempRoot, { recursive: true, force: true });
    cleanup = {
      cluster_processes_stopped: clusterProcessesStopped,
      temporary_directory_removed: !fs.existsSync(safeTempRoot),
      temporary_root: tempRoot,
    };
  }

  const evaluated = evaluatePostgresHaChecks({
    replication,
    failover,
    orchestration,
    fencedPrimary,
    rebuiltStandby,
    cleanup,
  });
  return {
    schema_version: 1,
    generated_at: startedAt,
    completed_at: new Date().toISOString(),
    wall_duration_ms: Number((performance.now() - startedWall).toFixed(3)),
    scope: 'isolated_local_postgresql_streaming_replication_and_promotion',
    postgres_version: '18.7',
    production_port: productionPort,
    production_touched: false,
    external_writes: 0,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu_count: os.cpus().length,
    },
    ports,
    replication,
    failover,
    orchestration,
    fenced_primary: fencedPrimary,
    rebuilt_standby: rebuiltStandby,
    cleanup,
    checks: evaluated.checks,
    ok: evaluated.ok,
  };
}

try {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/run-engineering-postgres-ha.mjs [--output=path]',
      '',
    ].join('\n'));
  } else {
    const unknown = argv.filter((argument) => !argument.startsWith('--output='));
    if (unknown.length > 0) {
      throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
    }
    const output = optionValue(
      argv,
      'output',
      'reports/engineering-postgres-ha-failover-v1.json',
    );
    const report = await runPostgresHaDrill();
    const reportPath = writeReport(output, report);
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      report_path: reportPath,
      ports: report.ports,
      replication_state: report.replication.replication_state,
      promoted: report.failover.promoted,
      rebuilt_replication: report.rebuilt_standby.replication_state,
      checks: Object.values(report.checks).filter(Boolean).length,
      total_checks: Object.keys(report.checks).length,
      temporary_directory_removed:
        report.cleanup.temporary_directory_removed,
    })}\n`);
    if (!report.ok) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    code: String(error?.code || 'POSTGRES_HA_DRILL_FAILED').slice(0, 80),
    message: String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 300),
  })}\n`);
  process.exitCode = 1;
}
