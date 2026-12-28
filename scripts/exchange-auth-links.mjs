import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const secretRoot = path.join(projectRoot, '.secrets', 'tiktok-shop');
const configDir = path.join(projectRoot, 'config');
const exchangeEndpoint = 'https://auth.tiktok-shops.com/api/v2/token/get';
const protectHelper = path.join(__dirname, 'protect-secret.ps1');

fs.mkdirSync(secretRoot, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

function readProtectedSecret(name) {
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
    'pwsh',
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

function protect(name, value) {
  const result = spawnSync(
    'pwsh',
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
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 500);
    throw new Error(`Credential protection failed for ${name}: ${detail}`);
  }
}

function parseLinks(input) {
  const normalized = input.replace(/\\&/g, '&');
  const links = normalized.match(
    /https:\/\/www\.beebird\.net\/\?[^\s<>\]\[\)"'`]+/g,
  ) ?? [];
  const unique = new Map();

  for (const rawLink of links) {
    let url;
    try {
      url = new URL(rawLink.replace(/&amp;/g, '&'));
    } catch {
      continue;
    }
    if (url.hostname !== 'www.beebird.net') {
      continue;
    }
    const code = url.searchParams.get('code') || '';
    const region = (url.searchParams.get('shop_region') || '').toUpperCase();
    const appKey = url.searchParams.get('app_key') || '';
    if (!code.startsWith('ROW_') || !/^[A-Z]{2}$/.test(region) || !appKey) {
      continue;
    }
    unique.set(`${region}:${code}`, { code, region, appKey });
  }

  return [...unique.values()];
}

function exchange(appKey, appSecret, authorization) {
  const query = new URLSearchParams({
    app_key: appKey,
    app_secret: appSecret,
    auth_code: authorization.code,
    grant_type: 'authorized_code',
  });
  return fetch(`${exchangeEndpoint}?${query}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
}

const input = fs.readFileSync(0, 'utf8');
const authorizations = parseLinks(input);
if (authorizations.length === 0) {
  throw new Error('No valid authorization links received on stdin.');
}

const storedAppKey = readProtectedSecret('app-key').trim();
const appSecret = readProtectedSecret('app-secret').trim();
const results = [];

for (const authorization of authorizations) {
  if (authorization.appKey !== storedAppKey) {
    results.push({
      region: authorization.region,
      exchanged: false,
      stage: 'app_validation',
      message: 'Authorization link app_key differs from protected app_key.',
    });
    continue;
  }

  let response;
  let payload;
  try {
    response = await exchange(storedAppKey, appSecret, authorization);
    payload = await response.json();
  } catch (error) {
    results.push({
      region: authorization.region,
      exchanged: false,
      stage: 'network',
      error: error?.name || 'request_failed',
    });
    continue;
  }

  if (
    !response.ok ||
    payload?.code !== 0 ||
    !payload?.data?.access_token
  ) {
    results.push({
      region: authorization.region,
      exchanged: false,
      stage: 'api',
      httpStatus: response.status,
      apiCode: payload?.code ?? null,
      message: String(payload?.message ?? 'Token exchange failed.').slice(0, 240),
    });
    continue;
  }

  protect(
    `shop-token-${authorization.region.toLowerCase()}`,
    JSON.stringify({
      region: authorization.region,
      obtained_at_utc: new Date().toISOString(),
      ...payload.data,
    }),
  );
  results.push({
    region: authorization.region,
    exchanged: true,
    accessTokenPresent: Boolean(payload.data.access_token),
    refreshTokenPresent: Boolean(payload.data.refresh_token),
    openIdPresent: Boolean(payload.data.open_id),
    sellerNamePresent: Boolean(payload.data.seller_name),
    grantedScopes: Array.isArray(payload.data.granted_scopes)
      ? payload.data.granted_scopes
      : [],
  });
}

const summary = {
  credentialsProtected: true,
  authorizationCodeCount: authorizations.length,
  results,
};
fs.writeFileSync(
  path.join(configDir, 'bootstrap-result.json'),
  `${JSON.stringify(summary, null, 2)}\n`,
  { encoding: 'utf8', mode: 0o600 },
);
console.log(JSON.stringify(summary));
process.exit(results.every((item) => item.exchanged) ? 0 : 1);
