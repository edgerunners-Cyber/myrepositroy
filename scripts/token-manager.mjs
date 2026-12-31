import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePwshExecutable } from '../lib/pwsh.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const secretRoot = path.join(projectRoot, '.secrets', 'tiktok-shop');
const protectHelper = path.join(__dirname, 'protect-secret.ps1');
const refreshEndpoint = 'https://auth.tiktok-shops.com/api/v2/token/refresh';
const defaultRefreshBeforeMs = 24 * 60 * 60 * 1000;
const lockWaitMs = 45_000;

const pwshExecutable = resolvePwshExecutable();

fs.mkdirSync(secretRoot, { recursive: true });

function tokenName(region, shopId = null) {
  const normalized = String(region || '').toLowerCase();
  if (!/^(my|sg)$/.test(normalized)) {
    throw new Error(`Unsupported token region: ${region}`);
  }
  if (shopId !== null && shopId !== undefined) {
    const id = String(shopId);
    if (!/^\d{6,30}$/.test(id)) {
      throw new Error(`Unsupported token shop id: ${shopId}`);
    }
    return `shop-token-${normalized}-${id}`;
  }
  return `shop-token-${normalized}`;
}

function decryptSecret(name) {
  const target = path.join(secretRoot, `${name}.dpapi`);
  if (!fs.existsSync(target)) {
    throw new Error(`Protected secret missing: ${name}`);
  }

  const script = [
    "$ErrorView = 'ConciseView'",
    'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
    '$bytes = [IO.File]::ReadAllBytes($env:VAULT_TARGET)',
    '$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
  ].join('; ');
  const result = spawnSync(
    pwshExecutable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, VAULT_TARGET: target },
    },
  );
  if (result.status !== 0 || !result.stdout) {
    const detail = (result.stderr || result.stdout || 'empty response')
      .trim()
      .slice(0, 500);
    throw new Error(`Unable to decrypt protected secret ${name}: ${detail}`);
  }
  return result.stdout;
}

export function getAppCredentials() {
  return {
    appKey: decryptSecret('app-key').trim(),
    appSecret: decryptSecret('app-secret').trim(),
  };
}

function protectSecret(name, value) {
  const result = spawnSync(
    pwshExecutable,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      protectHelper,
      '-Name',
      name,
      '-SecretRoot',
      secretRoot,
    ],
    {
      input: `${value}\n`,
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || 'empty response')
      .trim()
      .slice(0, 500);
    throw new Error(`Credential protection failed for ${name}: ${detail}`);
  }
}

function readToken(region, shopId = null) {
  const plain = decryptSecret(tokenName(region, shopId));
  let token;
  try {
    token = JSON.parse(plain);
  } catch {
    throw new Error(`Protected token JSON is invalid for ${region}.`);
  }
  if (!token?.access_token || !token?.refresh_token) {
    throw new Error(`Protected token is incomplete for ${region}.`);
  }
  return token;
}

function writeToken(region, token, shopId = null) {
  protectSecret(tokenName(region, shopId), JSON.stringify(token));
}

export function getAccessExpiry(token) {
  const raw = Number(token?.access_token_expire_in);
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new Error('Access token expiry is missing or invalid.');
  }
  if (raw > 10_000_000_000) {
    return raw;
  }
  if (raw > 1_000_000_000) {
    return raw * 1000;
  }
  const obtainedAt = Date.parse(token.obtained_at_utc || '');
  return (Number.isFinite(obtainedAt) ? obtainedAt : Date.now()) + raw * 1000;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockIsStale(lockPath) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (Number.isInteger(lock.pid) && lock.pid > 0) {
      try {
        process.kill(lock.pid, 0);
        return false;
      } catch (error) {
        if (error?.code === 'EPERM') {
          return false;
        }
        return true;
      }
    }
  } catch {
    // Invalid lock files are removed only after their age exceeds the stale limit.
  }
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > 5 * 60 * 1000;
  } catch {
    return false;
  }
}

async function acquireLock(lockPath) {
  const deadline = Date.now() + lockWaitMs;
  while (true) {
    try {
      const handle = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(
        handle,
        JSON.stringify({ pid: process.pid, acquiredAtUtc: new Date().toISOString() }),
      );
      return handle;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
      if (lockIsStale(lockPath)) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for another token refresh to finish.');
      }
      await sleep(250);
    }
  }
}

function safeRefreshFailure(response, payload) {
  return {
    ok: false,
    httpStatus: response?.status ?? null,
    apiCode: payload?.code ?? null,
    message: String(payload?.message ?? 'Token refresh failed.').slice(0, 240),
  };
}

async function performRefresh(region, currentToken) {
  const appKey = decryptSecret('app-key').trim();
  const appSecret = decryptSecret('app-secret').trim();
  const query = new URLSearchParams({
    app_key: appKey,
    app_secret: appSecret,
    refresh_token: currentToken.refresh_token,
    grant_type: 'refresh_token',
  });

  let response;
  let payload;
  try {
    response = await fetch(`${refreshEndpoint}?${query}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(60_000),
    });
    payload = await response.json();
  } catch (error) {
    throw new Error(
      `Token refresh transport failed for ${region}: ${error?.name || 'request_failed'}`,
    );
  }

  if (
    !response.ok ||
    payload?.code !== 0 ||
    !payload?.data?.access_token ||
    !payload?.data?.refresh_token ||
    !payload?.data?.access_token_expire_in
  ) {
    const failure = safeRefreshFailure(response, payload);
    throw new Error(
      `Token refresh rejected for ${region}: http=${failure.httpStatus} code=${failure.apiCode} message=${failure.message}`,
    );
  }

  return {
    ...currentToken,
    ...payload.data,
    region: currentToken.region || region.toUpperCase(),
    obtained_at_utc: new Date().toISOString(),
    last_refresh_at_utc: new Date().toISOString(),
  };
}

export async function getValidToken(region, options = {}) {
  const normalized = String(region || '').toUpperCase();
  const shopId = options.shopId ?? null;
  const selectedTokenName = tokenName(normalized, shopId);
  const refreshBeforeMs =
    Number.isFinite(options.refreshBeforeMs) && options.refreshBeforeMs >= 0
      ? options.refreshBeforeMs
      : defaultRefreshBeforeMs;
  const force = Boolean(options.force);
  const lockPath = path.join(
    secretRoot,
    `.${selectedTokenName}.refresh.lock`,
  );
  const lockHandle = await acquireLock(lockPath);

  try {
    const currentToken = readToken(normalized, shopId);
    const expiresAt = getAccessExpiry(currentToken);
    const remainingMs = expiresAt - Date.now();
    if (!force && remainingMs > refreshBeforeMs) {
      return {
        token: currentToken,
        refreshed: false,
        expiresAtUtc: new Date(expiresAt).toISOString(),
        remainingMs,
      };
    }

    try {
      const refreshedToken = await performRefresh(normalized, currentToken);
      const refreshedExpiry = getAccessExpiry(refreshedToken);
      if (refreshedExpiry <= Date.now()) {
        throw new Error(`Token refresh returned an expired token for ${normalized}.`);
      }
      writeToken(normalized, refreshedToken, shopId);
      return {
        token: refreshedToken,
        refreshed: true,
        degraded: false,
        expiresAtUtc: new Date(refreshedExpiry).toISOString(),
        remainingMs: refreshedExpiry - Date.now(),
      };
    } catch (error) {
      if (remainingMs > 0) {
        return {
          token: currentToken,
          refreshed: false,
          degraded: true,
          expiresAtUtc: new Date(expiresAt).toISOString(),
          remainingMs,
        };
      }
      throw error;
    }
  } finally {
    fs.closeSync(lockHandle);
    fs.rmSync(lockPath, { force: true });
  }
}

export async function getValidTokenForAccount(accountId, options = {}) {
  const value = String(accountId || '');
  const scoped = /^(MY|SG):(\d{6,30})$/.exec(value);
  if (scoped) {
    return getValidToken(scoped[1], {
      ...options,
      shopId: scoped[2],
    });
  }
  return getValidToken(value, options);
}

export function configuredTokenRegions() {
  const regions = new Set();
  for (const name of fs.readdirSync(secretRoot)) {
    const match = /^shop-token-(my|sg)(?:-\d{6,30})?\.dpapi$/.exec(name);
    if (match) regions.add(match[1].toUpperCase());
  }
  return ['MY', 'SG'].filter((region) => regions.has(region));
}

export function configuredTokenIdentities() {
  const configured = [];
  for (const region of configuredTokenRegions()) {
    configured.push({ region, shopId: null });
    for (const name of fs.readdirSync(secretRoot)) {
      const match = new RegExp(
        `^shop-token-${region.toLowerCase()}-(\\d{6,30})\\.dpapi$`,
      ).exec(name);
      if (match) configured.push({ region, shopId: match[1] });
    }
  }
  return configured;
}

export async function watchConfiguredShopTokens() {
  const results = [];
  for (const { region, shopId } of configuredTokenIdentities()) {
    try {
      const result = await getValidToken(region, { shopId });
      results.push({
        region,
        shopId,
        status: result.degraded ? 'degraded' : 'healthy',
        refreshed: result.refreshed,
        degraded: Boolean(result.degraded),
        remainingSeconds: Math.max(
          0,
          Math.floor(result.remainingMs / 1000),
        ),
      });
    } catch {
      results.push({
        region,
        shopId,
        status: 'expired',
        refreshed: false,
        degraded: false,
        remainingSeconds: 0,
      });
    }
  }
  return {
    ok: !results.some((item) => item.status === 'expired'),
    inspected: results.length,
    refreshed: results.filter((item) => item.refreshed).length,
    degraded: results.filter((item) => item.degraded).length,
    results,
  };
}

