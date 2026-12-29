import crypto from 'node:crypto';

import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const region = 'SG';
const runId = crypto.randomUUID();
const command = 'node scripts/collect-commerce-reference.mjs';
const requested = process.argv.find((value) => value.startsWith('--domains='));
const domains = (
  requested?.slice('--domains='.length) || 'categories,brands,promotions'
)
  .split(',')
  .filter(Boolean);
const allowed = new Set(['categories', 'brands', 'promotions']);
if (domains.length === 0 || domains.some((domain) => !allowed.has(domain))) {
  throw new Error('--domains must contain categories, brands, or promotions');
}

const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stable(value[key])]),
    );
  }
  return value;
};
const hashJson = (value) =>
  crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

const pool = getPool();
const client = new TikTokShopClient({ region });
const counts = Object.fromEntries(domains.map((domain) => [domain, 0]));

async function persist({ shopId, domain, rows, result }) {
  const fetched = new Date().toISOString();
  for (const row of rows) {
    const key = String(row?.id ?? '');
    if (!key) continue;
    const recordHash = hashJson(row);
    await pool.query(
      `INSERT INTO core.commerce_reference_snapshot (
         region, shop_id, domain, record_key, record_hash,
         source_object_sha256, fetched_at, payload, run_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::jsonb, $9::uuid)
       ON CONFLICT DO NOTHING`,
      [
        region,
        shopId,
        domain,
        key,
        recordHash,
        result.storedObject.objectSha256,
        fetched,
        JSON.stringify(row),
        runId,
      ],
    );
    counts[domain] += 1;
  }
  await registerResponseManifest(result.storedObject);
}

try {
  const shop = (
    await pool.query(
      `SELECT shop_id, shop_cipher
         FROM meta.authorized_shop
        WHERE region = $1 AND selected AND authorized
        LIMIT 1`,
      [region],
    )
  ).rows[0];
  if (!shop) throw new Error('No selected SG shop');
  await startRun({
    runId,
    region,
    command,
    metadata: { domains, shop_id: shop.shop_id, mode: 'official_read_only_reference' },
  });

  if (domains.includes('categories')) {
    const result = await client.request({
      endpoint: '/product/202309/categories',
      method: 'GET',
      query: { shop_cipher: shop.shop_cipher, locale: 'en-US' },
      runId,
      region,
      source: 'tiktok_shop_reference',
    });
    await persist({
      shopId: shop.shop_id,
      domain: 'categories',
      rows: result.payload?.data?.categories ?? [],
      result,
    });
  }

  for (const [domain, endpoint, method] of [
    ['brands', '/product/202309/brands', 'GET'],
    ['promotions', '/promotion/202309/activities/search', 'POST'],
  ]) {
    if (!domains.includes(domain)) continue;
    let pageToken;
    const seen = new Set();
    for (let page = 0; page < 100; page += 1) {
      const query = {
        shop_cipher: shop.shop_cipher,
        page_size: 100,
      };
      if (pageToken) query.page_token = pageToken;
      const result = await client.request({
        endpoint,
        method,
        query,
        body:
          method === 'POST'
            ? { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) }
            : undefined,
        runId,
        region,
        source: 'tiktok_shop_reference',
      });
      const rows =
        result.payload?.data?.[domain === 'brands' ? 'brands' : 'activities'] ?? [];
      await persist({ shopId: shop.shop_id, domain, rows, result });
      const next = result.payload?.data?.next_page_token;
      if (!next || next === pageToken || seen.has(next)) break;
      pageToken = next;
      seen.add(next);
    }
  }
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: {
      domains,
      counts,
      mode: 'official_read_only_reference',
    },
  });
  process.stdout.write(`${JSON.stringify({ ok: true, runId, domains, counts })}\n`);
} catch (error) {
  await finishRun({
    runId,
    status: 'failed',
    errorMessage: error instanceof Error ? error.message : String(error),
    metadata: { domains, mode: 'official_read_only_reference' },
  }).catch(() => {});
  throw error;
} finally {
  await closePool();
}
