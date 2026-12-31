import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { resolvePwshExecutable } from '../lib/pwsh.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const AUTH_HOST = 'https://auth.tiktok-shops.com';
const REFRESH_PATH = '/api/v2/token/refresh';
const DEFAULT_VAULT_PATH = path.join(
  'D:\\codex\\app-data\\tiktok-shop-platform\\secrets\\control-plane',
  'legacy-tap-links-20261218.dpapi',
);
const PROTECT_SCRIPT = path.join(projectRoot, 'scripts', 'protect-secret.ps1');
const CALLER_QUERY = /^[a-z][a-z0-9_]{1,63}$/i;
const FORBIDDEN_QUERY =
  /^(?:app_key|app_secret|sign|timestamp|access_token|refresh_token|token|secret|password|cookie|authorization|credential)$/i;
const REQUEST_PATH = /^\/[A-Za-z0-9/_-]{3,300}$/;
const REFRESH_LOCK_STALE_MS = 2 * 60 * 1000;
const REFRESH_LOCK_TIMEOUT_MS = 15 * 1000;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function expirySeconds(value, nowSeconds) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  if (parsed > 10_000_000_000) return Math.floor(parsed / 1000);
  if (parsed > 1_000_000_000) return Math.floor(parsed);
  return Math.floor(nowSeconds + parsed);
}

function vaultNameFromPath(vaultPath) {
  const base = path.basename(vaultPath);
  if (!base.endsWith('.dpapi')) {
    throw new Error('TAP vault path must end with .dpapi');
  }
  const name = base.slice(0, -'.dpapi'.length);
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)) {
    throw new Error('TAP vault name invalid');
  }
  return name;
}

export function readTapVault(vaultPath = DEFAULT_VAULT_PATH) {
  const target = path.resolve(vaultPath);
  const script = [
    "$ErrorView = 'ConciseView'",
    'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
    '$cipher = [IO.File]::ReadAllBytes($env:TAP_VAULT_TARGET)',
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
        TAP_VAULT_TARGET: target,
      },
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0 || !result.stdout) {
    throw new Error('Unable to decrypt TAP credential vault');
  }
  try {
    const document = JSON.parse(result.stdout);
    if (!plainObject(document)) throw new Error('not object');
    return document;
  } catch {
    throw new Error('TAP credential vault JSON invalid');
  }
}

export function writeTapVault(document, vaultPath = DEFAULT_VAULT_PATH) {
  if (!plainObject(document)) {
    throw new Error('TAP credential document invalid');
  }
  const target = path.resolve(vaultPath);
  const result = spawnSync(
    resolvePwshExecutable(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      PROTECT_SCRIPT,
      '-Name',
      vaultNameFromPath(target),
      '-SecretRoot',
      path.dirname(target),
    ],
    {
      input: `${JSON.stringify(document)}\n`,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error('Unable to protect updated TAP credential vault');
  }
}

function signTapRequest({ path: requestPath, query, appSecret, body }) {
  const keys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  let base = requestPath;
  for (const key of keys) base += `${key}${query[key]}`;
  base += body;
  return crypto
    .createHmac('sha256', appSecret)
    .update(`${appSecret}${base}${appSecret}`)
    .digest('hex');
}

function validateCallerQuery(query) {
  if (!plainObject(query)) throw new Error('TAP request query invalid');
  const result = {};
  for (const [key, value] of Object.entries(query)) {
    if (
      !CALLER_QUERY.test(key)
      || FORBIDDEN_QUERY.test(key)
      || !['string', 'number'].includes(typeof value)
      || String(value).length > 4000
      || /[\r\n\u0000]/u.test(String(value))
    ) {
      throw new Error('TAP request query invalid');
    }
    result[key] = String(value);
  }
  return result;
}

function parseRefreshPayload(payload) {
  const data = plainObject(payload?.data) ? payload.data : payload;
  if (!plainObject(data)) throw new Error('TAP refresh response invalid');
  const accessToken = data.access_token;
  if (
    typeof accessToken !== 'string'
    || accessToken.length < 8
    || accessToken.length > 4000
  ) {
    throw new Error('TAP refresh access token invalid');
  }
  return data;
}

export class TapCredentialProvider {
  constructor({
    vaultPath = DEFAULT_VAULT_PATH,
    readVault = readTapVault,
    writeVault = writeTapVault,
    fetchImpl = fetch,
    clock = () => new Date(),
    refreshAheadMs = 2 * 24 * 60 * 60 * 1000,
    authHost = AUTH_HOST,
  } = {}) {
    this.vaultPath = path.resolve(vaultPath);
    this.readVault = readVault;
    this.writeVault = writeVault;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.refreshAheadMs = refreshAheadMs;
    this.authHost = new URL(authHost).origin;
    this.refreshPromise = null;
  }

  async #withRefreshLock(work) {
    const lockPath = `${this.vaultPath}.refresh.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const started = Date.now();
    let handle;
    while (!handle) {
      try {
        handle = fs.openSync(lockPath, 'wx', 0o600);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > REFRESH_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
        if (Date.now() - started > REFRESH_LOCK_TIMEOUT_MS) {
          throw new Error('TAP refresh lock timeout');
        }
        await sleep(100);
      }
    }
    try {
      fs.writeFileSync(handle, `${process.pid}\n`);
      return await work();
    } finally {
      fs.closeSync(handle);
      fs.rmSync(lockPath, { force: true });
    }
  }

  async #refresh(document) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.#withRefreshLock(async () => {
      const current = this.readVault(this.vaultPath);
      const nowSeconds = Math.floor(new Date(this.clock()).getTime() / 1000);
      const expiresAt = Number(current.tap_access_expire);
      if (
        current.tap_access_token
        && Number.isFinite(expiresAt)
        && expiresAt * 1000 - new Date(this.clock()).getTime()
          > this.refreshAheadMs
      ) {
        return current;
      }
      const appKey = current.tap_app_key;
      const appSecret = current.tap_app_secret;
      const refreshToken = current.tap_refresh_token;
      if (
        typeof appKey !== 'string'
        || !appKey
        || typeof appSecret !== 'string'
        || appSecret.length < 8
        || typeof refreshToken !== 'string'
        || !refreshToken
      ) {
        throw new Error('TAP refresh credential incomplete');
      }
      const query = new URLSearchParams({
        app_key: appKey,
        app_secret: appSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      });
      let response;
      let payload;
      try {
        response = await this.fetchImpl(
          `${this.authHost}${REFRESH_PATH}?${query}`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
          },
        );
        payload = await response.json();
      } catch {
        throw new Error('TAP refresh transport failed');
      }
      if (!response.ok) {
        throw new Error(`TAP refresh HTTP ${response.status}`);
      }
      const refreshed = parseRefreshPayload(payload);
      const updated = {
        ...current,
        tap_access_token: refreshed.access_token,
        tap_refresh_token:
          typeof refreshed.refresh_token === 'string'
          && refreshed.refresh_token
            ? refreshed.refresh_token
            : refreshToken,
        tap_access_expire: expirySeconds(
          refreshed.access_token_expire_in
            ?? refreshed.access_token_expire_time,
          nowSeconds,
        ) ?? expiresAt,
        tap_refresh_expire: expirySeconds(
          refreshed.refresh_token_expire_in
            ?? refreshed.refresh_token_expire_time,
          nowSeconds,
        ) ?? current.tap_refresh_expire,
        tap_updated_at_utc: new Date(this.clock()).toISOString(),
      };
      this.writeVault(updated, this.vaultPath);
      return updated;
    }).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async currentCredentials({ forceRefresh = false } = {}) {
    let document = this.readVault(this.vaultPath);
    const nowMs = new Date(this.clock()).getTime();
    const expiresMs = Number(document.tap_access_expire) * 1000;
    let refreshed = false;
    if (
      forceRefresh
      || !document.tap_access_token
      || !Number.isFinite(expiresMs)
      || expiresMs - nowMs <= this.refreshAheadMs
    ) {
      document = await this.#refresh(document);
      refreshed = true;
    }
    if (
      typeof document.tap_app_key !== 'string'
      || !document.tap_app_key
      || typeof document.tap_app_secret !== 'string'
      || document.tap_app_secret.length < 8
      || typeof document.tap_access_token !== 'string'
      || document.tap_access_token.length < 8
    ) {
      throw new Error('TAP credential document incomplete');
    }
    const expiresAt = new Date(Number(document.tap_access_expire) * 1000);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= nowMs) {
      throw new Error('TAP access token expiry invalid');
    }
    return {
      appKey: document.tap_app_key,
      appSecret: document.tap_app_secret,
      accessToken: document.tap_access_token,
      expiresAt,
      serviceId: document.tap_service_id ?? null,
      refreshed,
      credentialVersion: Math.max(
        1,
        Math.floor(Number(document.tap_access_expire) || 1),
      ),
    };
  }

  async watchOnce() {
    try {
      const credentials = await this.currentCredentials();
      return {
        ok: true,
        status: 'healthy',
        inspected: 1,
        refreshed: credentials.refreshed ? 1 : 0,
        degraded: 0,
        results: [{
          provider: 'tap_affiliate',
          expires_at: credentials.expiresAt.toISOString(),
          refreshed: credentials.refreshed,
        }],
      };
    } catch {
      return {
        ok: false,
        status: 'failed',
        inspected: 1,
        refreshed: 0,
        degraded: 0,
        results: [],
      };
    }
  }

  async authorizeRequest({
    method = 'GET',
    path: requestPath,
    query = {},
    body = '',
    forceRefresh = false,
  } = {}) {
    const normalizedMethod = String(method).toUpperCase();
    if (!['GET', 'POST'].includes(normalizedMethod)) {
      throw new Error('TAP request method invalid');
    }
    if (
      typeof requestPath !== 'string'
      || !REQUEST_PATH.test(requestPath)
      || typeof body !== 'string'
      || body.length > 4 * 1024 * 1024
    ) {
      throw new Error('TAP request identity invalid');
    }
    const callerQuery = validateCallerQuery(query);
    const credentials = await this.currentCredentials({ forceRefresh });
    const signedQuery = {
      ...callerQuery,
      app_key: credentials.appKey,
      timestamp: String(
        Math.floor(new Date(this.clock()).getTime() / 1000),
      ),
    };
    signedQuery.sign = signTapRequest({
      path: requestPath,
      query: signedQuery,
      appSecret: credentials.appSecret,
      body,
    });
    return {
      query: signedQuery,
      headers: {
        'x-tts-access-token': credentials.accessToken,
      },
      credentialVersion: credentials.credentialVersion,
      method: normalizedMethod,
    };
  }
}
