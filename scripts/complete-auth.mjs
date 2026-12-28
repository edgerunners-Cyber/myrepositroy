import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const toolRoot = 'D:\\codex\\tools\\tiktok-shop-ocr';
const require = createRequire(path.join(toolRoot, 'package.json'));
const OcrModule = require('@gutenye/ocr-node');
const Ocr = OcrModule.default ?? OcrModule;

const imagePath = process.argv[2];
if (!imagePath || !fs.existsSync(imagePath)) {
  console.error('Screenshot path missing or unreadable.');
  process.exit(2);
}

const secretRoot = path.join(projectRoot, '.secrets', 'tiktok-shop');
const configDir = path.join(projectRoot, 'config');
fs.mkdirSync(secretRoot, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

function protect(name, value) {
  const helper = path.join(__dirname, 'protect-secret.ps1');
  const result = spawnSync(
    'pwsh',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      helper,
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

function parseOcr(result) {
  const compact = result.texts.map((line) => line.text).join('').replace(/\s+/g, '');
  const protocol = compact.indexOf('://');
  const appCredentialPrefix = protocol >= 0 ? compact.slice(0, protocol - 5) : '';
  const credentialMatch = appCredentialPrefix.match(/^([a-z0-9]{13})([a-f0-9]{40})$/);
  const authorizations = [];
  const codePattern = /\b(ROW_[A-Za-z0-9_-]+)&locale=zh-CN&shop_region=([A-Z]{2})/g;
  for (const match of compact.matchAll(codePattern)) {
    authorizations.push({ code: match[1], region: match[2] });
  }
  return {
    appKey: credentialMatch?.[1] ?? null,
    secret: credentialMatch?.[2] ?? null,
    authorizations,
    compact,
  };
}

const ocr = await Ocr.create();
const parsed = parseOcr(await ocr.detect(imagePath));
if (
  !parsed.appKey ||
  !parsed.secret ||
  parsed.authorizations.length !== 2 ||
  new Set(parsed.authorizations.map((item) => item.region)).size !== 2 ||
  parsed.authorizations.some((item) => item.code.length < 100)
) {
  console.log(JSON.stringify({
    parsed: false,
    appKeyRecognized: Boolean(parsed.appKey),
    secretRecognized: Boolean(parsed.secret),
    authorizationLengths: parsed.authorizations.map((item) => item.code.length),
    regions: parsed.authorizations.map((item) => item.region),
  }));
  process.exit(3);
}

protect('app-key', parsed.appKey);
protect('app-secret', parsed.secret);

const exchangeUrl = 'https://auth.tiktok-shops.com/api/v2/token/get';
const summary = [];
for (const authorization of parsed.authorizations.sort((a, b) => a.region.localeCompare(b.region))) {
  const query = new URLSearchParams({
    app_key: parsed.appKey,
    app_secret: parsed.secret,
    auth_code: authorization.code,
    grant_type: 'authorized_code',
  });
  const requestUrl = `${exchangeUrl}?${query}`;
  let response;
  let payload;
  let responseText = '';
  try {
    response = await fetch(requestUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
    responseText = await response.text();
    try {
      payload = JSON.parse(responseText);
    } catch {
      summary.push({
        region: authorization.region,
        exchanged: false,
        stage: 'response_parse',
        httpStatus: response.status,
        contentType: response.headers.get('content-type') || '',
        responseLength: responseText.length,
        responsePrefix: responseText.replace(/\s+/g, ' ').slice(0, 160),
      });
      continue;
    }
  } catch (error) {
    summary.push({
      region: authorization.region,
      exchanged: false,
      stage: 'network',
      error: error?.name || 'request_failed',
    });
    continue;
  }

  if (!response.ok || payload?.code !== 0 || !payload?.data?.access_token) {
    summary.push({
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
      app_key: parsed.appKey,
      app_secret: parsed.secret,
      ...payload.data,
    }),
  );
  summary.push({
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

const result = {
  credentialsProtected: true,
  authorizationCodeCount: parsed.authorizations.length,
  results: summary,
};
fs.writeFileSync(
  path.join(configDir, 'bootstrap-result.json'),
  `${JSON.stringify(result, null, 2)}\n`,
  { encoding: 'utf8', mode: 0o600 },
);
console.log(JSON.stringify(result));
process.exit(summary.every((item) => item.exchanged) ? 0 : 1);
