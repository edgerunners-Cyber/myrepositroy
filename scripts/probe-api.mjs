import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import fs from 'node:fs';

const args = process.argv.slice(2);
const endpoint = args.shift();
if (!endpoint || !endpoint.startsWith('/')) {
  throw new Error('Usage: probe-api.mjs <endpoint> [--region=SG] [--key=value ...]');
}

let region = 'SG';
let method = 'GET';
let body;
const query = {};
const pathParameters = {};
for (const argument of args) {
  if (!argument.startsWith('--')) {
    throw new Error(`Unsupported argument: ${argument}`);
  }
  const separator = argument.indexOf('=');
  const key = argument.slice(2, separator < 0 ? undefined : separator);
  const value = separator < 0 ? '' : argument.slice(separator + 1);
  if (!key) {
    throw new Error('Probe query keys cannot be empty');
  }
  if (key === 'region') {
    region = value.toUpperCase();
  } else if (key === 'method') {
    method = value.toUpperCase();
  } else if (key === 'body') {
    body = JSON.parse(value);
  } else if (key === 'body-file') {
    body = JSON.parse(fs.readFileSync(value, 'utf8'));
  } else if (key.startsWith('path.')) {
    pathParameters[key.slice('path.'.length)] = value;
  } else {
    query[key] = value;
  }
}

const resolvedEndpoint = endpoint.replace(
  /\{([a-zA-Z0-9_]+)\}/g,
  (placeholder, key) => {
    if (!Object.hasOwn(pathParameters, key)) {
      throw new Error(`Missing path parameter: ${key}`);
    }
    return encodeURIComponent(pathParameters[key]);
  },
);

const pool = getPool();
try {
  const shopResult = await pool.query(
    `SELECT shop_cipher
     FROM meta.authorized_shop
     WHERE region = $1 AND selected AND authorized
     LIMIT 1`,
    [region],
  );
  const shop = shopResult.rows[0];
  if (!shop) {
    throw new Error(`No selected ${region} shop`);
  }

  const client = new TikTokShopClient({ region });
  const result = await client.request({
    endpoint: resolvedEndpoint,
    method,
    body,
    query: { ...query, shop_cipher: shop.shop_cipher },
    storeRaw: false,
  });
  const data = result.payload?.data;
  const summary = {
    ok: true,
    region,
    endpoint: resolvedEndpoint,
    method,
    dataType: data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data,
    dataKeys: data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data)
      : [],
  };
  if (data && Number.isInteger(data.total_count)) {
    summary.totalCount = data.total_count;
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    summary.collections = {};
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value)) {
        summary.collections[key] = {
          count: value.length,
          firstRowKeys: value[0] && typeof value[0] === 'object'
            ? Object.keys(value[0])
            : [],
        };
      }
    }
  }
  console.log(JSON.stringify(summary));
} catch (error) {
  console.log(JSON.stringify({
    ok: false,
    region,
    endpoint,
    message: String(error?.message || error),
  }));
  process.exitCode = 1;
} finally {
  await closePool();
}
