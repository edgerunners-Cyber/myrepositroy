import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { closePool, getPool } from '../lib/postgres.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const databaseName =
  `tiktok_shop_platform_test_${process.pid}${Date.now()}`;
assert.match(databaseName, /^tiktok_shop_platform_test_[a-z0-9]+$/);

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

async function switchDatabase(name) {
  await closePool();
  process.env.TIKTOK_SHOP_PG_DATABASE = name;
  process.env.TIKTOK_SHOP_PG_POOL_MAX = '2';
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

async function main() {
  let created = false;
  try {
    const adminPool = await switchDatabase('postgres');
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    created = true;

    const pool = await switchDatabase(databaseName);
    await applyMigrations(pool);
    await closePool();

    const result = spawnSync(
      process.execPath,
      ['--test', 'tests/control-plane-integration.test.mjs'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          TIKTOK_SHOP_PG_DATABASE: databaseName,
          TIKTOK_SHOP_PG_POOL_MAX: '4',
        },
        stdio: 'inherit',
        windowsHide: true,
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `control-plane integration test failed: exit ${result.status ?? 'unknown'}`,
      );
    }
  } finally {
    await closePool();
    if (created) {
      const adminPool = await switchDatabase('postgres');
      await adminPool.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
    }
    await closePool();
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    migrations: migrationFiles().length,
    temporaryDatabaseRemoved: true,
  })}\n`);
}

try {
  await main();
} catch (error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'CONTROL_PLANE_INTEGRATION_TEST_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
    : 'Unknown integration test failure';
  process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`);
  process.exitCode = 1;
}
