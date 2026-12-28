import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const toolRoot = 'D:\\codex\\tools\\tiktok-shop-ocr';
const require = createRequire(path.join(toolRoot, 'package.json'));
const sharp = require('sharp');
const { createWorker, PSM } = require('tesseract.js');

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

function parseOcr(raw) {
  const compact = raw.replace(/\s+/g, '');
  const authorizations = [];
  const codeAndRegion = /\b(ROW_[A-Za-z0-9_-]+)&locale=zh-CN&shop_region=([A-Z]{2})/g;
  for (const match of compact.matchAll(codeAndRegion)) {
    authorizations.push({ code: match[1], region: match[2] });
  }
  const prefix = compact.slice(0, compact.indexOf('://'));
  const prefixMatch = prefix.match(/^([a-z0-9]{13})([a-f0-9]{40})$/);
  return {
    appKey: prefixMatch?.[1] ?? null,
    secret: prefixMatch?.[2] ?? null,
    authorizations,
    shape: compact.replace(/[A-Za-z0-9]/g, 'x'),
  };
}

async function variants() {
  const source = sharp(imagePath).rotate().flop(false);
  const metadata = await sharp(imagePath).metadata();
  const width = Math.max(metadata.width ?? 0, 1);
  const scale = Math.max(2, Math.ceil(2600 / width));
  return {
    original: await source.clone().png().toBuffer(),
    grayscale: await sharp(imagePath)
      .rotate()
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer(),
    enlarged2: await sharp(imagePath)
      .rotate()
      .resize({ width: width * 2, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer(),
    enlarged: await sharp(imagePath)
      .rotate()
      .resize({ width: width * scale, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer(),
    enlarged4: await sharp(imagePath)
      .rotate()
      .resize({ width: width * 4, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer(),
    threshold: await sharp(imagePath)
      .rotate()
      .resize({ width: width * scale, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .threshold(175)
      .png()
      .toBuffer(),
    threshold4: await sharp(imagePath)
      .rotate()
      .resize({ width: width * 4, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .threshold(175)
      .png()
      .toBuffer(),
  };
}

const worker = await createWorker('eng', 1, {
  cachePath: path.join(toolRoot, 'tesseract-cache'),
});
await worker.setParameters({
  tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
  preserve_interword_spaces: '1',
  tessedit_char_whitelist:
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_:/?&=.',
});

let parsed;
try {
  const buffers = await variants();
  const results = [];
  for (const [name, buffer] of Object.entries(buffers)) {
    const { data } = await worker.recognize(buffer);
    results.push({ name, confidence: data.confidence, ...parseOcr(data.text) });
  }

  const valid = results.filter(
    (r) =>
      r.appKey &&
      r.secret &&
      r.authorizations.length === 2 &&
      new Set(r.authorizations.map((u) => u.region)).size === 2,
  );
  if (valid.length === 0) {
    for (const r of results) {
      console.log(
        JSON.stringify({
          variant: r.name,
          parsed: false,
          confidence: Number(r.confidence?.toFixed?.(2) ?? 0),
          appKeyPresent: Boolean(r.appKey),
          secretPresent: Boolean(r.secret),
          authorizationCount: r.authorizations.length,
          authorizationLengths: r.authorizations.map((u) => u.code.length),
          regions: r.authorizations.map((u) => u.region),
        }),
      );
    }
    throw new Error('Screenshot OCR did not produce a complete credential set.');
  }
  console.log(JSON.stringify({
    parsed: true,
    variants: results.map((r) => ({
      name: r.name,
      confidence: Number(r.confidence?.toFixed?.(2) ?? 0),
      appKeyPresent: Boolean(r.appKey),
      secretPresent: Boolean(r.secret),
      regions: r.authorizations.map((u) => u.region),
      lengths: r.authorizations.map((u) => u.code.length),
    })),
  }));
  throw new Error('PARSED_DIAGNOSTIC_ONLY');

  protect('app-key', parsed.appKey);
  protect('app-secret', parsed.secret);
} finally {
  await worker.terminate();
}

const exchangeUrl = 'https://auth.tiktok-shops.com/api/v2/token/get';
const summary = [];
for (const authorization of parsed.urls) {
  const body = new URLSearchParams({
    app_key: parsed.appKey,
    app_secret: parsed.secret,
    auth_code: authorization.code,
    grant_type: 'authorized_code',
  });
  let response;
  let payload;
  try {
    response = await fetch(exchangeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    payload = await response.json();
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

  const encryptedRecord = {
    region: authorization.region,
    obtained_at_utc: new Date().toISOString(),
    app_key: parsed.appKey,
    app_secret: parsed.secret,
    ...payload.data,
  };
  protect(`shop-token-${authorization.region.toLowerCase()}`, JSON.stringify(encryptedRecord));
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
  authorizationCodeCount: parsed.urls.length,
  results: summary,
};
fs.writeFileSync(
  path.join(configDir, 'bootstrap-result.json'),
  `${JSON.stringify(result, null, 2)}\n`,
  { encoding: 'utf8', mode: 0o600 },
);
console.log(JSON.stringify(result));
if (!summary.every((item) => item.exchanged)) process.exit(1);
