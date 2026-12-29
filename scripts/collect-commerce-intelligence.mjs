import crypto from 'node:crypto';
import {
  commerceDateWindow,
  flattenMetrics,
  recordHashFor,
  transformCoupon,
  transformDiagnosisProduct,
  transformOpportunity,
  transformPrerequisite,
  transformProductPerformanceRow,
  transformSkuPerformanceRow,
  transformVideoOverviewIntervals,
  transformVideoPerformanceRow,
} from '../lib/commerce-intelligence.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import { safeFailureEvidence } from '../lib/safe-failure-evidence.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const region = 'SG';
const runId = crypto.randomUUID();
const command = 'collect/commerce-intelligence';
const args = process.argv.slice(2);
const allowedArguments = new Set(['days', 'from-date', 'to-date']);
const parsedArguments = Object.fromEntries(
  args.map((argument) => {
    if (!argument.startsWith('--') || !argument.includes('=')) {
      throw new Error(`Unsupported collector argument: ${argument}`);
    }
    const separator = argument.indexOf('=');
    return [argument.slice(2, separator), argument.slice(separator + 1)];
  }),
);
for (const key of Object.keys(parsedArguments)) {
  if (!allowedArguments.has(key)) {
    throw new Error(`Unsupported collector argument: --${key}`);
  }
}
const days = parsedArguments.days ? Number(parsedArguments.days) : 30;
if (!Number.isSafeInteger(days) || days < 1 || days > 60) {
  throw new Error('--days must be an integer between 1 and 60');
}
const defaultWindow = commerceDateWindow({ days });
const windowStart = parsedArguments['from-date'] ?? defaultWindow.startDate;
const windowEnd = parsedArguments['to-date'] ?? defaultWindow.endDate;
if (
  !/^\d{4}-\d{2}-\d{2}$/.test(windowStart)
  || !/^\d{4}-\d{2}-\d{2}$/.test(windowEnd)
  || windowStart >= windowEnd
) {
  throw new Error('--from-date and --to-date must define a positive date window');
}
const inclusiveDays = Math.round(
  (Date.parse(`${windowEnd}T00:00:00Z`) - Date.parse(`${windowStart}T00:00:00Z`))
  / 86_400_000,
);
if (inclusiveDays > 60) {
  throw new Error('Commerce intelligence date window cannot exceed 60 days');
}

const pool = getPool();
const client = new TikTokShopClient({ region });
const counts = {
  pages: 0,
  productPerformance: 0,
  skuPerformance: 0,
  videoPerformance: 0,
  videoOverviewIntervals: 0,
  productDiagnoses: 0,
  opportunities: 0,
  coupons: 0,
  prerequisites: 0,
  metricFacts: 0,
  rejectedRows: 0,
};
const profileResults = {};

async function officialRequest(options) {
  try {
    const result = await client.request({
      ...options,
      runId,
      source: options.source ?? 'commerce_intelligence',
    });
    await registerResponseManifest(result.storedObject);
    counts.pages += 1;
    return result;
  } catch (error) {
    if (error.storedObject) {
      await registerResponseManifest(error.storedObject).catch(() => {});
    }
    throw error;
  }
}

async function persistObservations({
  domain,
  rows,
  scope,
  windowStart: start,
  windowEnd: end,
  storedObject,
}) {
  if (!rows.length) return;
  const observedAt = new Date(storedObject.fetchedAtUtc);
  await withTransaction(async (transaction) => {
    for (const row of rows) {
      let relatedId = row.related_id ?? '';
      if (domain === 'sku_performance' && !relatedId) {
        const mapped = await transaction.query(
          `SELECT product_id
             FROM mart.shop_sku_identity
            WHERE shop_id = $1 AND sku_id = $2
            LIMIT 1`,
          [shop.shop_id, row.entity_id],
        );
        relatedId = mapped.rows[0]?.product_id ?? '';
      }
      const recordHash = recordHashFor({
        domain,
        entity_id: row.entity_id,
        related_id: relatedId,
        scope,
        window_start: start,
        window_end: end,
        metrics: row.metrics,
        context: row.context,
      });
      const inserted = await transaction.query(
        `INSERT INTO core.commerce_entity_observation (
           region, shop_id, domain, entity_id, related_id,
           window_start, window_end, scope, record_hash,
           source_object_sha256, run_id, observed_at, fetched_at, metrics,
           context
         ) VALUES (
           $1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, $10,
           $11::uuid, $12::timestamptz, $12::timestamptz, $13::jsonb,
           $14::jsonb
         )
         ON CONFLICT DO NOTHING
         RETURNING observation_id`,
        [
          region,
          shop.shop_id,
          domain,
          row.entity_id,
          relatedId,
          start ?? null,
          end ?? null,
          scope,
          recordHash,
          storedObject.objectSha256,
          runId,
          observedAt,
          JSON.stringify(row.metrics ?? {}),
          JSON.stringify(row.context ?? {}),
        ],
      );
      if (!inserted.rowCount) continue;
      for (const fact of flattenMetrics(row.metrics ?? {})) {
        await transaction.query(
          `INSERT INTO core.commerce_metric_fact (
             region, shop_id, domain, entity_id, related_id,
             window_start, window_end, scope, metric_path, metric_value,
             value_kind, record_hash, source_object_sha256, run_id, observed_at,
             fetched_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, $10, $11,
             $12, $13, $14::uuid, $15::timestamptz, $15::timestamptz
           )
           ON CONFLICT DO NOTHING`,
          [
            region,
            shop.shop_id,
            domain,
            row.entity_id,
            relatedId,
            start ?? null,
            end ?? null,
            scope,
            fact.metric_path,
            fact.metric_value,
            fact.value_kind,
            recordHash,
            storedObject.objectSha256,
            runId,
            observedAt,
          ],
        );
        counts.metricFacts += 1;
      }
    }
  });
}

async function collectPaged({
  profile,
  domain,
  endpoint,
  method,
  query,
  body,
  collectionKey,
  nestedData = false,
  transform,
  scope,
  maxPages = 100,
}) {
  let pageToken = null;
  const seenTokens = new Set();
  let rowsSeen = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const pageQuery = {
      ...query,
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const result = await officialRequest({
      endpoint,
      method,
      query: pageQuery,
      body,
    });
    const payload = result.payload?.data ?? {};
    const container = nestedData ? payload.data ?? {} : payload;
    const rawRows = Array.isArray(container[collectionKey])
      ? container[collectionKey]
      : [];
    const transformed = [];
    for (const raw of rawRows) {
      const row = transform(raw);
      if (!row) {
        counts.rejectedRows += 1;
        continue;
      }
      transformed.push(...(Array.isArray(row) ? row : [row]));
    }
    await persistObservations({
      domain,
      rows: transformed,
      scope,
      windowStart,
      windowEnd,
      storedObject: result.storedObject,
    });
    rowsSeen += rawRows.length;
    const next = container.next_page_token;
    if (!next || next === pageToken || seenTokens.has(next)) break;
    pageToken = next;
    seenTokens.add(next);
  }
  return rowsSeen;
}

async function collectProductPerformance() {
  const seen = await collectPaged({
    profile: 'product_performance',
    domain: 'product_performance',
    endpoint: '/analytics/202611/shop_products/performance',
    method: 'GET',
    query: {
      shop_cipher: shop.shop_cipher,
      start_date_ge: windowStart,
      end_date_lt: windowEnd,
      currency_mode: 'LOCAL',
      page_size: 100,
      sort_field: 'GMV',
      sort_order: 'DESC',
    },
    collectionKey: 'products',
    transform: transformProductPerformanceRow,
    scope: 'traffic_source:ALL',
  });
  counts.productPerformance += seen;
}

async function collectSkuPerformance() {
  const seen = await collectPaged({
    profile: 'sku_performance',
    domain: 'sku_performance',
    endpoint: '/analytics/202611/shop_skus/performance',
    method: 'GET',
    query: {
      shop_cipher: shop.shop_cipher,
      start_date_ge: windowStart,
      end_date_lt: windowEnd,
      currency: 'LOCAL',
      traffic_source: 'ALL',
      page_size: 100,
      sort_field: 'GMV',
      sort_order: 'DESC',
    },
    collectionKey: 'skus',
    transform: transformSkuPerformanceRow,
    scope: 'all',
  });
  counts.skuPerformance += seen;
}

async function collectVideoPerformance() {
  const seen = await collectPaged({
    profile: 'video_performance',
    domain: 'video_performance',
    endpoint: '/analytics/202605/shop_videos/performance',
    method: 'GET',
    query: {
      shop_cipher: shop.shop_cipher,
      start_date_ge: windowStart,
      end_date_lt: windowEnd,
      currency: 'LOCAL',
      account_type: 'ALL',
      granularity: '1D',
      page_size: 100,
      sort_field: 'gmv',
      sort_order: 'DESC',
    },
    collectionKey: 'videos',
    transform: (row) => transformVideoPerformanceRow(row, 'ALL'),
    scope: 'account_type:ALL',
  });
  counts.videoPerformance += seen;

  const overview = await officialRequest({
    endpoint: '/analytics/202609/shop_videos/overview_performance',
    method: 'GET',
    query: {
      shop_cipher: shop.shop_cipher,
      start_date_ge: windowStart,
      end_date_lt: windowEnd,
      currency: 'LOCAL',
      account_type: 'ALL',
    },
  });
  const intervals = transformVideoOverviewIntervals(
    overview.payload?.data?.performance,
  );
  await persistObservations({
    domain: 'video_overview',
    rows: intervals,
    scope: 'account_type:ALL',
    windowStart,
    windowEnd,
    storedObject: overview.storedObject,
  });
  counts.videoOverviewIntervals += intervals.length;
}

async function collectDiagnoses() {
  const products = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (product_id)
              product_id, status
         FROM core.product_snapshot
        WHERE shop_id = $1
        ORDER BY product_id, fetched_at DESC, record_hash DESC
     )
     SELECT product_id
       FROM latest
      WHERE status = 'ACTIVATE'
      ORDER BY product_id`,
    [shop.shop_id],
  );
  let diagnosedProducts = 0;
  for (let offset = 0; offset < products.rows.length; offset += 200) {
    const ids = products.rows
      .slice(offset, offset + 200)
      .map((row) => row.product_id);
    const result = await officialRequest({
      endpoint: '/product/202405/products/diagnoses',
      method: 'GET',
      query: {
        shop_cipher: shop.shop_cipher,
        product_ids: ids.join(','),
      },
    });
    const productRows = result.payload?.data?.products ?? [];
    const observedAt = new Date(result.storedObject.fetchedAtUtc);
    for (const rawProduct of productRows) {
      const diagnosisRows = transformDiagnosisProduct(rawProduct);
      if (!diagnosisRows) continue;
      await withTransaction(async (transaction) => {
        for (const [index, diagnosis] of diagnosisRows.entries()) {
          const diagnosisKey =
            `${index}:${diagnosis.field ?? 'none'}:`
            + `${diagnosis.issue_code ?? 'none'}`;
          const recordHash = recordHashFor({
            ...diagnosis,
            diagnosis_key: diagnosisKey,
          });
          await transaction.query(
            `INSERT INTO core.product_diagnosis_observation (
               region, shop_id, product_id, field, issue_code, quality_tier,
               current_tier, remaining_recommendations, suggestion_counts,
               diagnosis_key,
               record_hash, source_object_sha256, run_id, observed_at,
               fetched_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12,
               $13::uuid, $14::timestamptz, $14::timestamptz
             )
             ON CONFLICT DO NOTHING`,
            [
              region,
              shop.shop_id,
              diagnosis.product_id,
              diagnosis.field,
              diagnosis.issue_code,
              diagnosis.quality_tier,
              diagnosis.current_tier,
              diagnosis.remaining_recommendations,
              JSON.stringify(diagnosis.suggestion_counts ?? {}),
              diagnosisKey,
              recordHash,
              result.storedObject.objectSha256,
              runId,
              observedAt,
            ],
          );
          counts.productDiagnoses += 1;
        }
      });
      diagnosedProducts += 1;
    }
  }
  return diagnosedProducts;
}

async function collectOpportunities() {
  let seenTotal = 0;
  for (const type of ['PRODUCT', 'KEYWORD', 'CATEGORY']) {
    const seen = await collectPaged({
      profile: 'opportunities',
      domain: 'opportunity',
      endpoint: '/product/202604/opportunities/query',
      method: 'POST',
      query: {
        shop_cipher: shop.shop_cipher,
        page_size: 100,
        locale: 'en-US',
      },
      body: { opportunity_type: type },
      collectionKey: 'opportunities',
      nestedData: true,
      transform: transformOpportunity,
      scope: `opportunity_type:${type}`,
    });
    seenTotal += seen;
  }
  counts.opportunities += seenTotal;
}

async function collectCoupons() {
  const seen = await collectPaged({
    profile: 'coupons',
    domain: 'coupon',
    endpoint: '/promotion/202406/coupons/search',
    method: 'POST',
    query: {
      shop_cipher: shop.shop_cipher,
      page_size: 100,
    },
    collectionKey: 'coupons',
    transform: transformCoupon,
    scope: 'all',
  });
  counts.coupons += seen;
}

async function collectPrerequisites() {
  const result = await officialRequest({
    endpoint: '/product/202312/prerequisites',
    method: 'GET',
    query: { shop_cipher: shop.shop_cipher },
  });
  const rows = (result.payload?.data?.check_results ?? [])
    .map(transformPrerequisite)
    .filter(Boolean);
  await persistObservations({
    domain: 'listing_prerequisite',
    rows,
    scope: 'shop',
    windowStart: null,
    windowEnd: null,
    storedObject: result.storedObject,
  });
  counts.prerequisites += rows.length;
}

let shop;
try {
  const shopResult = await pool.query(
    `SELECT shop_id, shop_cipher
       FROM meta.authorized_shop
      WHERE region = $1 AND selected AND authorized
      LIMIT 1`,
    [region],
  );
  shop = shopResult.rows[0];
  if (!shop) throw new Error('No selected SG shop');
  await startRun({
    runId,
    region,
    command,
    metadata: {
      shopId: shop.shop_id,
      windowStart,
      windowEnd,
      mode: 'official_read_only_commerce_intelligence',
    },
  });

  const profiles = [
    ['product_performance', collectProductPerformance],
    ['sku_performance', collectSkuPerformance],
    ['video_performance', collectVideoPerformance],
    ['product_diagnoses', collectDiagnoses],
    ['opportunities', collectOpportunities],
    ['coupons', collectCoupons],
    ['listing_prerequisites', collectPrerequisites],
  ];
  for (const [name, collect] of profiles) {
    try {
      profileResults[name] = { status: 'succeeded', ...(await collect() ?? {}) };
    } catch (error) {
      const safeError = safeFailureEvidence(error, 'COMMERCE_PROFILE_FAILED');
      const apiCode = Number.isInteger(error?.apiCode)
        ? error.apiCode
        : null;
      profileResults[name] = {
        status: 'failed',
        errorCode: safeError.code,
        errorFingerprint: safeError.fingerprint,
        apiCode,
      };
      await pool.query(
        `INSERT INTO quality.issue (
           run_id, domain, table_name, record_key, rule_code, severity, details
         ) VALUES ($1, 'commerce', 'commerce_intelligence', $2,
                   'COMMERCE_PROFILE_FAILED', 'error', $3::jsonb)`,
        [
          runId,
          name,
          JSON.stringify({
            profile: name,
            error_code: safeError.code,
            error_fingerprint: safeError.fingerprint,
            api_code: apiCode,
          }),
        ],
      );
    }
  }
  const failedProfiles = Object.entries(profileResults)
    .filter(([, value]) => value?.status === 'failed')
    .map(([name]) => name);
  const status = failedProfiles.length === 0 ? 'succeeded' : 'partial';
  await finishRun({
    runId,
    status,
    errorMessage: failedProfiles.length
      ? `Failed commerce profiles: ${failedProfiles.join(', ')}`
      : null,
    metadata: {
      counts,
      profileResults,
      failedProfiles,
      mode: 'official_read_only_commerce_intelligence',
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
    ok: failedProfiles.length === 0,
    runId,
    windowStart,
    windowEnd,
    counts,
    failedProfiles,
  })}\n`);
  if (failedProfiles.length) process.exitCode = 1;
} catch (error) {
  if (shop) {
    await finishRun({
      runId,
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
      metadata: { windowStart, windowEnd, counts, profileResults },
    }).catch(() => {});
  }
  throw error;
} finally {
  await closePool();
}
