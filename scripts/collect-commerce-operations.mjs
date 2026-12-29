import crypto from 'node:crypto';

import {
  commerceRecordHash,
  transformCombinablePackage,
  transformCombinablePackageSummary,
  transformOrderPriceDetail,
  transformShippingTemplates,
  transformWarehouseDeliveryOptions,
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
const runId = crypto.randomUUID();
const command = 'collect/commerce-operations';
const args = process.argv.slice(2);
const allowedArguments = new Set(['lookback-days', 'order-limit', 'backfill']);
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
const lookbackDays = parsedArguments['lookback-days']
  ? Number(parsedArguments['lookback-days'])
  : 30;
const orderLimit = parsedArguments['order-limit']
  ? Number(parsedArguments['order-limit'])
  : 250;
const backfill = parsedArguments.backfill === 'true'
  ? true
  : parsedArguments.backfill === 'false' || !parsedArguments.backfill
    ? false
    : null;
if (!Number.isSafeInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 90) {
  throw new Error('--lookback-days must be an integer between 1 and 90');
}
if (!Number.isSafeInteger(orderLimit) || orderLimit < 1 || orderLimit > 2000) {
  throw new Error('--order-limit must be an integer between 1 and 2000');
}
if (backfill === null) {
  throw new Error('--backfill must be true or false');
}

const pool = getPool();
const client = new TikTokShopClient({ region });
const counts = {
  pages: 0,
  priceDetails: 0,
  ordersAttempted: 0,
  deliveryOptionSnapshots: 0,
  deliveryOptions: 0,
  templates: 0,
  combinablePackages: 0,
  combinablePages: 0,
};
const profileResults = {};

async function officialRequest(options) {
  try {
    const result = await client.request({
      ...options,
      runId,
      region,
      source: 'commerce_operations',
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
  const result = await pool.query(
    `INSERT INTO core.commerce_auxiliary_snapshot (
       region, shop_id, dataset, entity_id, scope, record_hash,
       source_object_sha256, run_id, fetched_at, payload
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8::uuid, $9::timestamptz, $10::jsonb
     )
     ON CONFLICT DO NOTHING
     RETURNING snapshot_id`,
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
  return result.rowCount;
}

function failureRecord(profile, error, entity = null) {
  const safe = safeFailureEvidence(error, 'COMMERCE_OPERATION_FAILED');
  return {
    profile,
    ...(entity ? { entity } : {}),
    errorCode: safe.code,
    errorFingerprint: safe.fingerprint,
    apiCode: Number.isInteger(error?.apiCode) ? error.apiCode : null,
  };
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
      lookbackDays,
      orderLimit,
      backfill,
      mode: 'official_read_only_commerce_operations',
    },
  });

  const collectPriceDetails = async () => {
    const failures = [];
    const rows = await pool.query(
      `WITH latest AS (
         SELECT DISTINCT ON (order_id)
                order_id, COALESCE(source_created_at, fetched_at) AS order_time
           FROM core.order_snapshot
          WHERE shop_id = $1
          ORDER BY order_id, fetched_at DESC, record_hash DESC
       )
       SELECT order_id
         FROM latest
        WHERE order_time >= now() - ($2 * interval '1 day')
           OR (
             $4::boolean
             AND NOT EXISTS (
               SELECT 1
                 FROM core.commerce_auxiliary_snapshot s
                WHERE s.region = $5
                  AND s.shop_id = $1
                  AND s.dataset = 'order_price_detail'
                  AND s.entity_id = latest.order_id
             )
           )
        ORDER BY (order_time >= now() - ($2 * interval '1 day')) DESC,
                 order_time DESC,
                 order_id DESC
        LIMIT $3`,
      [shop.shop_id, lookbackDays, orderLimit, backfill, region],
    );
    for (const row of rows.rows) {
      counts.ordersAttempted += 1;
      try {
        const result = await officialRequest({
          endpoint:
            `/order/202407/orders/${encodeURIComponent(row.order_id)}/`
            + 'price_detail',
          method: 'GET',
          query: { shop_cipher: shop.shop_cipher },
        });
        const snapshot = transformOrderPriceDetail(
          row.order_id,
          result.payload?.data ?? {},
        );
        if (!snapshot) throw new Error('Invalid order price detail projection');
        await persistSnapshot(shop.shop_id, snapshot, result.storedObject);
        counts.priceDetails += 1;
      } catch (error) {
        failures.push(failureRecord('price_detail', error, row.order_id));
      }
    }
    return { rowsAttempted: rows.rowCount, failures };
  };

  const collectDeliveryOptions = async () => {
    const failures = [];
    const warehouses = await pool.query(
      `SELECT DISTINCT ON (warehouse_id) warehouse_id
         FROM core.warehouse_snapshot
        WHERE shop_id = $1
        ORDER BY warehouse_id, fetched_at DESC, record_hash DESC`,
      [shop.shop_id],
    );
    for (const row of warehouses.rows) {
      for (const scope of ['WAREHOUSE', 'PRODUCT']) {
        try {
          const result = await officialRequest({
            endpoint:
              '/logistics/202309/warehouses/'
              + `${encodeURIComponent(row.warehouse_id)}/delivery_options`,
            method: 'GET',
            query: { shop_cipher: shop.shop_cipher, scope },
          });
          const snapshot = transformWarehouseDeliveryOptions(
            row.warehouse_id,
            scope,
            result.payload?.data ?? {},
          );
          if (!snapshot) throw new Error('Invalid delivery option projection');
          await persistSnapshot(shop.shop_id, snapshot, result.storedObject);
          counts.deliveryOptionSnapshots += 1;
          counts.deliveryOptions +=
            snapshot.payload.delivery_options.length;
        } catch (error) {
          failures.push(failureRecord('delivery_options', error));
        }
      }
    }
    return { warehouses: warehouses.rowCount, failures };
  };

  const collectShippingTemplates = async () => {
    const result = await officialRequest({
      endpoint: '/logistics/202510/seller_templates',
      method: 'GET',
      query: { shop_cipher: shop.shop_cipher },
    });
    const snapshot = transformShippingTemplates(result.payload?.data ?? {});
    if (!snapshot) throw new Error('Invalid shipping template projection');
    await persistSnapshot(shop.shop_id, snapshot, result.storedObject);
    counts.templates += snapshot.payload.template_count;
    return { templates: snapshot.payload.template_count };
  };

  const collectCombinablePackages = async () => {
    let pageToken = null;
    let pageCount = 0;
    let returnedCount = 0;
    let totalCount = null;
    let lastStoredObject = null;
    const seenTokens = new Set();
    for (let page = 0; page < 100; page += 1) {
      const result = await officialRequest({
        endpoint: '/fulfillment/202309/combinable_packages/search',
        method: 'GET',
        query: {
          shop_cipher: shop.shop_cipher,
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      lastStoredObject = result.storedObject;
      pageCount += 1;
      const data = result.payload?.data ?? {};
      if (Number.isSafeInteger(data.total_count)) {
        totalCount = data.total_count;
      }
      const rows = Array.isArray(data.combinable_packages)
        ? data.combinable_packages
        : [];
      for (const row of rows) {
        const snapshot = transformCombinablePackage(row);
        if (!snapshot) continue;
        await persistSnapshot(shop.shop_id, snapshot, result.storedObject);
        returnedCount += 1;
        counts.combinablePackages += 1;
      }
      const next = data.next_page_token;
      if (!next || next === pageToken || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    if (!lastStoredObject) {
      throw new Error('No combinable package response object');
    }
    await persistSnapshot(
      shop.shop_id,
      transformCombinablePackageSummary({
        totalCount,
        returnedCount,
        pageCount,
      }),
      lastStoredObject,
    );
    counts.combinablePages += pageCount;
    return { pageCount, returnedCount, totalCount };
  };

  const profiles = [
    ['price_details', collectPriceDetails],
    ['delivery_options', collectDeliveryOptions],
    ['shipping_templates', collectShippingTemplates],
    ['combinable_packages', collectCombinablePackages],
  ];
  const failures = [];
  for (const [name, collect] of profiles) {
    try {
      profileResults[name] = {
        status: 'succeeded',
        ...(await collect() ?? {}),
      };
    } catch (error) {
      const failure = failureRecord(name, error);
      failures.push(failure);
      profileResults[name] = { status: 'failed', ...failure };
    }
  }
  for (const profile of Object.values(profileResults)) {
    if (Array.isArray(profile.failures)) {
      for (const failure of profile.failures) {
        failures.push(failure);
        profile.status = 'partial';
      }
      delete profile.failures;
    }
  }
  const status = failures.length === 0 ? 'succeeded' : 'partial';
  await finishRun({
    runId,
    status,
    errorMessage: failures.length
      ? `${failures.length} commerce operations requests failed`
      : null,
    metadata: {
      counts,
      profileResults,
      failures,
      lookbackDays,
      orderLimit,
      backfill,
      mode: 'official_read_only_commerce_operations',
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
    counts,
    profileResults,
    failures,
  })}\n`);
  if (failures.length) process.exitCode = 1;
} catch (error) {
  if (shop) {
    await finishRun({
      runId,
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
      metadata: {
        counts,
        profileResults,
        lookbackDays,
        orderLimit,
        backfill,
      },
    }).catch(() => {});
  }
  throw error;
} finally {
  await closePool();
}
