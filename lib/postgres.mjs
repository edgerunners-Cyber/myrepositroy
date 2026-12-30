import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { projectRoot } from './runtime.mjs';
import { resolvePwshExecutable } from './pwsh.mjs';

const { Pool } = pg;
const defaultPort = 55432;
const defaultDatabase = 'tiktok_shop_platform';
const defaultUser = 'postgres';
const configuredApplicationName =
  process.env.TIKTOK_SHOP_PG_APPLICATION_NAME || 'tiktok-shop-data-platform';
if (!/^[A-Za-z0-9_.-]{1,63}$/.test(configuredApplicationName)) {
  throw new Error(
    'TIKTOK_SHOP_PG_APPLICATION_NAME must be 1-63 letters, digits, dot, dash, or underscore',
  );
}
const vaultPath = path.join(
  projectRoot,
  '.secrets',
  'postgresql',
  'postgres-superuser.dpapi',
);

function unlockDatabasePassword() {
  if (!fs.existsSync(vaultPath)) {
    throw new Error(`PostgreSQL credential vault missing: ${vaultPath}`);
  }
  const script = [
    "$ErrorView = 'ConciseView'",
    'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
    "$cipher = [IO.File]::ReadAllBytes($env:TIKTOK_SHOP_DPAPI_PATH)",
    '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
  ].join('; ');
  const result = spawnSync(
    resolvePwshExecutable(),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        TIKTOK_SHOP_DPAPI_PATH: vaultPath,
      },
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0 || !result.stdout) {
    throw new Error(
      `PostgreSQL credential unlock failed: ${result.error?.message || `exit ${result.status}`}`,
    );
  }
  return result.stdout;
}

let sharedPool;
const configuredPoolMaximum = Number(
  process.env.TIKTOK_SHOP_PG_POOL_MAX || 16,
);
if (
  !Number.isSafeInteger(configuredPoolMaximum) ||
  configuredPoolMaximum < 1 ||
  configuredPoolMaximum > 32
) {
  throw new Error('TIKTOK_SHOP_PG_POOL_MAX must be an integer from 1 to 32');
}

export function getPool() {
  if (!sharedPool) {
    sharedPool = new Pool({
      host: '127.0.0.1',
      port: Number(process.env.TIKTOK_SHOP_PG_PORT || defaultPort),
      database: process.env.TIKTOK_SHOP_PG_DATABASE || defaultDatabase,
      user: process.env.TIKTOK_SHOP_PG_USER || defaultUser,
      password: unlockDatabasePassword(),
      max: configuredPoolMaximum,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      application_name: configuredApplicationName,
    });
  }
  return sharedPool;
}

export async function closePool() {
  if (sharedPool) {
    const current = sharedPool;
    sharedPool = undefined;
    await current.end();
  }
}

export async function withTransaction(work) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
