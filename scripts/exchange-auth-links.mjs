import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const secretRoot = path.join(projectRoot, '.secrets', 'tiktok-shop');
const configDir = path.join(projectRoot, 'config');
const exchangeEndpoint = 'https://auth.tiktok-shops.com/api/v2/token/get';
const shopEndpoint = 'https://open-api.tiktokglobalshop.com/authorization/202309/shops';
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

async function authorizedShops({ appKey, appSecret, accessToken, region }) {
  const pathName = '/authorization/202309/shops';
  const query = {
    app_key: appKey,
    shop_region: String(region).toUpperCase(),
    timestamp: String(Math.floor(Date.now() / 1_000)),
  };
  const keys = Object.keys(query).sort();
  const base = `${pathName}${keys.map((key) => `${key}${query[key]}`).join('')}`;
  const sign = crypto
    .createHmac('sha256', appSecret)
    .update(`${appSecret}${base}${appSecret}`)
    .digest('hex');
  const url = new URL(shopEndpoint);
  for (const key of keys) url.searchParams.set(key, query[key]);
  url.searchParams.set('sign', sign);
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'x-tts-access-token': accessToken,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json();
  if (!response.ok || payload?.code !== 0) {
    throw new Error(
      `Authorized shop lookup failed: http=${response.status} code=${payload?.code ?? 'unknown'}`,
    );
  }
  return payload?.data?.shops ?? [];
}

function specificTokenName(region, shopId) {
  const normalized = String(region).toLowerCase();
  const id = String(shopId);
  if (!/^(my|sg)$/.test(normalized) || !/^\d{6,30}$/.test(id)) {
    throw new Error('Authorized shop token binding invalid');
  }
  return `shop-token-${normalized}-${id}`;
}

function pendingTokenName(region, openId) {
  const digest = crypto
    .createHash('sha256')
    .update(String(openId || crypto.randomUUID()))
    .digest('hex')
    .slice(0, 20);
  return `shop-token-${String(region).toLowerCase()}-pending-${digest}`;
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

  const tokenRecord = {
    region: authorization.region,
    obtained_at_utc: new Date().toISOString(),
    ...payload.data,
  };
  const serialized = JSON.stringify(tokenRecord);
  const regionalName = `shop-token-${authorization.region.toLowerCase()}`;
  const regionalPath = path.join(secretRoot, `${regionalName}.dpapi`);
  if (!fs.existsSync(regionalPath)) {
    protect(regionalName, serialized);
  }
  const pendingName = pendingTokenName(
    authorization.region,
    payload.data.open_id,
  );
  protect(pendingName, serialized);
  let shops = [];
  let shopLookupError = null;
  try {
    shops = await authorizedShops({
      appKey: storedAppKey,
      appSecret,
      accessToken: payload.data.access_token,
      region: authorization.region,
    });
  } catch (error) {
    shopLookupError = String(error?.message || 'Authorized shop lookup failed')
      .slice(0, 200);
  }
  const credentialNames = [];
  for (const shop of shops) {
    const shopId = String(shop.id ?? shop.shop_id ?? '');
    const name = specificTokenName(authorization.region, shopId);
    protect(name, serialized);
    credentialNames.push(name);
  }
  results.push({
    region: authorization.region,
    exchanged: true,
    shops: shops.map((shop) => ({
      id: shop.id ?? shop.shop_id ?? null,
      name: shop.name ?? shop.shop_name ?? null,
      region: shop.region ?? shop.shop_region ?? null,
    })),
    credentialNames,
    pendingCredentialName: credentialNames.length === 0 ? pendingName : null,
    shopLookupError,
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
