import crypto from 'node:crypto';

import {
  commerceRecordHash,
  transformCategoryAttributes,
  transformCategoryRules,
} from '../lib/commerce-operations.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { safeFailureEvidence } from '../lib/safe-failure-evidence.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const region = 'SG';
const categoryVersion = 'v2';
const runId = crypto.randomUUID();
const command = 'collect/commerce-catalog-policy';
const args = process.argv.slice(2);
const allowedArguments = new Set(['category-ids']);
const parsedArguments = Object.fromEntries(args.map((argument) => {
  if (!argument.startsWith('--') || !argument.includes('=')) {
    throw new Error(`Unsupported collector argument: ${argument}`);
  }
  const separator = argument.indexOf('=');
  return [argument.slice(2, separator), argument.slice(separator + 1)];
}));
for (const key of Object.keys(parsedArguments)) {
  if (!allowedArguments.has(key)) {
    throw new Error(`Unsupported collector argument: --${key}`);
  }
}
const requestedCategoryIds = parsedArguments['category-ids']
  ? parsedArguments['category-ids'].split(',').filter(Boolean)
  : null;
if (
  requestedCategoryIds
  && (
    requestedCategoryIds.length === 0
    || requestedCategoryIds.some((value) => !/^\d{1,32}$/.test(value))
  )
) {
  throw new Error('--category-ids must be comma-separated decimal IDs');
}

const pool = getPool();
const client = new TikTokShopClient({ region });
const counts = {
  pages: 0,
  categoriesAttempted: 0,
  categoryAttributes: 0,
  categoryRules: 0,
  attributeDefinitions: 0,
  ruleGroups: 0,
};
const failures = [];

async function officialRequest(options) {
  try {
    const result = await client.request({
      ...options,
      runId,
      region,
      source: 'commerce_catalog_policy',
    });
    await registerResponseManifest(result.storedObject);
    counts.pages += 1;
    return result;
  } catch (error) {
    if (error.storedObject) {
      await registerResponseManifest(error.storedObject).catch(() => {});
    }
    counts.pages += 1;
    throw error;
  }
}

async function persistSnapshot(shopId, snapshot, storedObject) {
  const recordHash = commerceRecordHash(snapshot.payload);
  await pool.query(
    `INSERT INTO core.commerce_auxiliary_snapshot (
       region, shop_id, dataset, entity_id, scope, record_hash,
       source_object_sha256, run_id, fetched_at, payload
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8::uuid, $9::timestamptz, $10::jsonb
     )
     ON CONFLICT DO NOTHING`,
    [
      region,
      shopId,
      snapshot.dataset,
      snapshot.entity_id,
      snapshot.scope,
      recordHash,
      storedObject.objectSha256,
      runId,
      new Date(storedObject.fetchedAtUtc),
      JSON.stringify(snapshot.payload),
    ],
  );
}

async function categoryIdsForShop(shopId) {
  if (requestedCategoryIds) return requestedCategoryIds;
  const result = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (product_id) payload
         FROM core.product_snapshot
        WHERE shop_id = $1
        ORDER BY product_id, fetched_at DESC, record_hash DESC
     ), leaves AS (
       SELECT chain->>'id' AS category_id
         FROM latest
         CROSS JOIN LATERAL jsonb_array_elements(
           COALESCE(payload->'category_chains', '[]'::jsonb)
         ) AS chain
        WHERE chain->>'is_leaf' = 'true'
     )
     SELECT DISTINCT category_id
       FROM leaves
      WHERE category_id ~ '^[0-9]+$'
      ORDER BY category_id`,
    [shopId],
  );
  return result.rows.map((row) => row.category_id);
}

let shop;
try {
  shop = (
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
    metadata: {
      shopId: shop.shop_id,
      categoryVersion,
      mode: 'official_read_only_catalog_policy',
    },
  });
  const categoryIds = await categoryIdsForShop(shop.shop_id);
  for (const categoryId of categoryIds) {
    counts.categoriesAttempted += 1;
    for (const [endpoint, transform] of [
      ['attributes', transformCategoryAttributes],
      ['rules', transformCategoryRules],
    ]) {
      try {
        const result = await officialRequest({
          endpoint:
            `/product/202309/categories/${encodeURIComponent(categoryId)}/`
            + endpoint,
          method: 'GET',
          query: {
            shop_cipher: shop.shop_cipher,
            locale: 'en-US',
            category_version: categoryVersion,
            ...(endpoint === 'attributes' ? { is_live_quick: false } : {}),
          },
        });
        const snapshot = transform(categoryId, result.payload?.data ?? {});
        if (!snapshot) {
          throw new Error(`Invalid ${endpoint} projection for ${categoryId}`);
        }
        await persistSnapshot(shop.shop_id, snapshot, result.storedObject);
        counts[`category${endpoint === 'attributes' ? 'Attributes' : 'Rules'}`]
          += 1;
        if (endpoint === 'attributes') {
          counts.attributeDefinitions +=
            snapshot.payload.attribute_count ?? 0;
        } else {
          counts.ruleGroups += Object.keys(snapshot.payload).length - 2;
        }
      } catch (error) {
        const safe = safeFailureEvidence(
          error,
          'COMMERCE_CATALOG_POLICY_FAILED',
        );
        failures.push({
          categoryId,
          endpoint,
          errorCode: safe.code,
          errorFingerprint: safe.fingerprint,
          apiCode: Number.isInteger(error?.apiCode) ? error.apiCode : null,
        });
      }
    }
  }
  const status = failures.length === 0 ? 'succeeded' : 'partial';
  await finishRun({
    runId,
    status,
    errorMessage: failures.length
      ? `${failures.length} category policy requests failed`
      : null,
    metadata: {
      counts,
      failures,
      categoryVersion,
      mode: 'official_read_only_catalog_policy',
    },
  });
  for (const [metricName, metricValue] of Object.entries(counts)) {
    await pool.query(
      `INSERT INTO quality.run_metric (
         run_id, domain, metric_name, metric_value
       ) VALUES ($1, 'commerce', $2, $3)`,
      [runId, metricName, metricValue],
    );
  }
  process.stdout.write(`${JSON.stringify({
    ok: failures.length === 0,
    runId,
    categoryVersion,
    counts,
    failures,
  })}\n`);
  if (failures.length) process.exitCode = 1;
} catch (error) {
  if (shop) {
    await finishRun({
      runId,
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
      metadata: { counts, failures, categoryVersion },
    }).catch(() => {});
  }
  throw error;
} finally {
  await closePool();
}
