import crypto from 'node:crypto';
import fs from 'node:fs';
import { moneyToMinor } from '../lib/money.mjs';
import { deriveProductHistoryGapOutcome } from '../lib/product-history-gap-policy.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  beginFullSnapshotRun,
  finalizeAuthoritativeFullSnapshot,
  markFullSnapshotRunFailed,
  recordFullSnapshotObservation,
} from '../lib/full-snapshot-reconciliation.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  booleanOrNull,
  decimalOrNull,
  epochSecondsToDate,
  integerOrNull,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const runId = crypto.randomUUID();
const command = 'collect/products';
const args = process.argv.slice(2);
const historyGapsMode = args.includes('--history-gaps');
const shopIdArguments = args.filter((arg) => arg.startsWith('--shop-id='));
if (shopIdArguments.length > 1) {
  throw new Error('Choose only one --shop-id');
}
const requestedShopId = shopIdArguments.length === 1
  ? shopIdArguments[0].slice('--shop-id='.length)
  : null;
if (requestedShopId !== null && !/^\d{6,30}$/.test(requestedShopId)) {
  throw new Error('--shop-id must be a 6-30 digit shop id');
}
const limitArgument = args.find((arg) => arg.startsWith('--limit='));
const unknownArguments = args.filter(
  (arg) =>
    arg !== '--history-gaps' &&
    !arg.startsWith('--limit=') &&
    !arg.startsWith('--shop-id='),
);
if (unknownArguments.length) {
  throw new Error(`Unsupported collector arguments: ${unknownArguments.join(', ')}`);
}
const limit = limitArgument ? Number(limitArgument.slice('--limit='.length)) : null;
if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
  throw new Error('--limit must be a positive integer');
}
if (limitArgument && !historyGapsMode) {
  throw new Error('--limit requires --history-gaps');
}
const pool = getPool();
const shopResult = requestedShopId === null
  ? await pool.query(
    `SELECT shop_id, shop_cipher, 'SG'::text AS region,
            'region'::text AS token_source, true AS is_primary_shop
       FROM meta.authorized_shop
      WHERE region = 'SG' AND selected AND authorized
      LIMIT 1`,
  )
  : await pool.query(
    `SELECT shop_id, shop_cipher, region, token_source, is_primary_shop
       FROM workflow_platform.shop_authorization_profile
      WHERE shop_id = $1
        AND credential_status = 'authorized'
        AND runtime_profile_status = 'ready'
      LIMIT 1`,
    [requestedShopId],
  );
const shop = shopResult.rows[0];
if (!shop) {
  throw new Error(
    requestedShopId === null
      ? 'No selected SG shop'
      : `Authorized ready shop profile not found: ${requestedShopId}`,
  );
}
const region = String(shop.region).toUpperCase();
if (!['MY', 'SG'].includes(region)) {
  throw new Error(`Unsupported shop region: ${region}`);
}
const accountId = shop.token_source === 'shop'
  ? `${region}:${shop.shop_id}`
  : region;
const client = new TikTokShopClient({
  region,
  shopId: requestedShopId === null ? null : shop.shop_id,
  accountId: requestedShopId === null ? null : accountId,
});
// Legacy shop.sg.* reconciliation streams are region-wide snapshots. Only the
// primary SG shop may emit into them; reusing them for another shop would make
// a single-shop run look like the disappearance of every other shop's catalog.
const fullSnapshotStreamKeys =
  region === 'SG' && shop.is_primary_shop === true
    ? [
      'shop.sg.products',
      'shop.sg.skus',
      'shop.sg.inventory',
    ]
    : [];
const fullSnapshotReconciliationEnabled = fullSnapshotStreamKeys.length > 0;

await startRun({
  runId,
  region,
  command,
  metadata: historyGapsMode
    ? {
      shopId: shop.shop_id,
      endpoint: '/product/202309/products/{product_id}',
      mode: 'history-gaps',
      limit,
    }
    : { shopId: shop.shop_id, endpoint: '/product/202502/products/search' },
});
if (!historyGapsMode) {
  await withTransaction(async (client) => {
    await beginFullSnapshotRun(client, {
      streamKeys: fullSnapshotStreamKeys,
      runId,
      metadata: {
        mode: 'authoritative_full_catalog',
        endpoint: '/product/202502/products/search',
      },
    });
  });
}

const counts = {
  pages: 0,
  productsReturned: 0,
  productVersionsInserted: 0,
  skuVersionsInserted: 0,
  inventoryVersionsInserted: 0,
  qualityIssues: 0,
};
if (historyGapsMode) {
  counts.detailRequests = 0;
  counts.productsFetched = 0;
  counts.productsRejected = 0;
  counts.productsFailed = 0;
}
let lastObjectSha256 = null;
let fullSnapshotIdentityFailures = 0;

async function addIssue(client, recordKey, ruleCode, severity, details, tableName) {
  await client.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'product', $2, $3, $4, $5, $6::jsonb)`,
    [
      runId,
      tableName,
      recordKey,
      ruleCode,
      severity,
      JSON.stringify(details),
    ],
  );
  counts.qualityIssues += 1;
}

function validateAmount(client, recordKey, field, rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return { parsed: null, issue: null };
  }
  const parsed = decimalOrNull(rawValue);
  if (parsed === null) {
    return { parsed: null, issue: [field, rawValue] };
  }
  if (Number(parsed) < 0) {
    return { parsed, issue: [field, rawValue] };
  }
  return { parsed, issue: null };
}

async function persistPage({ products, storedObject }) {
  const fetchedAt = new Date(storedObject.fetchedAtUtc);
  const sourceObjectSha256 = storedObject.objectSha256;
  await withTransaction(async (client) => {
    for (const product of products) {
      counts.productsReturned += 1;
      const productId = textOrNull(product?.id);
      if (!productId) {
        fullSnapshotIdentityFailures += 1;
        await addIssue(
          client,
          null,
          'PRODUCT_ID_MISSING',
          'error',
          { product },
          'core.product_snapshot',
        );
        continue;
      }
      const productRecordHash = recordHash(product);
      if (fullSnapshotReconciliationEnabled) {
        await recordFullSnapshotObservation(client, {
          streamKey: 'shop.sg.products',
          runId,
          entity: { shop_id: shop.shop_id, product_id: productId },
          recordHash: productRecordHash,
          sourceObjectSha256,
          observedAt: fetchedAt,
        });
      }
      const insertedProduct = await client.query(
        `INSERT INTO core.product_snapshot
           (shop_id, product_id, record_hash, source_object_sha256, run_id,
            fetched_at, source_created_at, source_updated_at, title, status,
            is_not_for_sale, has_draft, selling_format, payload)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         ON CONFLICT (shop_id, product_id, record_hash) DO NOTHING`,
        [
          shop.shop_id,
          productId,
          productRecordHash,
          sourceObjectSha256,
          runId,
          fetchedAt,
          epochSecondsToDate(product.create_time),
          epochSecondsToDate(product.update_time),
          textOrNull(product.title),
          textOrNull(product.status),
          booleanOrNull(product.is_not_for_sale),
          booleanOrNull(product.has_draft),
          textOrNull(product.selling_format),
          JSON.stringify(product),
        ],
      );
      if (insertedProduct.rowCount) {
        counts.productVersionsInserted += 1;
      }
      if (!product.title) {
        await addIssue(
          client,
          productId,
          'PRODUCT_TITLE_MISSING',
          'warning',
          {},
          'core.product_snapshot',
        );
      }
      for (const field of ['create_time', 'update_time']) {
        if (!epochSecondsToDate(product[field])) {
          await addIssue(
            client,
            productId,
            `PRODUCT_${field.toUpperCase()}_INVALID`,
            'warning',
            { value: product[field] ?? null },
            'core.product_snapshot',
          );
        }
      }

      for (const sku of Array.isArray(product.skus) ? product.skus : []) {
        const skuId = textOrNull(sku?.id);
        if (!skuId) {
          fullSnapshotIdentityFailures += 1;
          await addIssue(
            client,
            productId,
            'SKU_ID_MISSING',
            'error',
            { sku },
            'core.product_sku_snapshot',
          );
          continue;
        }
        const skuRecordHash = recordHash(sku);
        if (fullSnapshotReconciliationEnabled) {
          await recordFullSnapshotObservation(client, {
            streamKey: 'shop.sg.skus',
            runId,
            entity: {
              shop_id: shop.shop_id,
              product_id: productId,
              sku_id: skuId,
            },
            recordHash: skuRecordHash,
            sourceObjectSha256,
            observedAt: fetchedAt,
          });
        }
        const price = sku.price ?? {};
        let currency = textOrNull(price.currency)?.toUpperCase() ?? null;
        if (currency && !/^[A-Z]{3}$/.test(currency)) {
          await addIssue(
            client,
            `${productId}:${skuId}`,
            'SKU_CURRENCY_INVALID',
            'warning',
            { currency },
            'core.product_sku_snapshot',
          );
          currency = null;
        }

        const taxPrice = await validateAmount(
          client,
          skuId,
          'tax_exclusive_price',
          price.tax_exclusive_price,
        );
        const salePrice = await validateAmount(
          client,
          skuId,
          'sale_price',
          price.sale_price,
        );
        const bidPrice = await validateAmount(
          client,
          skuId,
          'starting_bid_price',
          price.starting_bid_price,
        );
        const taxPriceMinor = moneyToMinor(taxPrice.parsed, currency);
        const salePriceMinor = moneyToMinor(salePrice.parsed, currency);
        const bidPriceMinor = moneyToMinor(bidPrice.parsed, currency);
        for (const [field, parsed] of [
          ['tax_exclusive_price', taxPrice],
          ['sale_price', salePrice],
          ['starting_bid_price', bidPrice],
        ]) {
          if (parsed.issue) {
            await addIssue(
              client,
              `${productId}:${skuId}`,
              'SKU_PRICE_INVALID',
              'error',
              { field, value: parsed.issue[1] },
              'core.product_sku_snapshot',
            );
          }
        }
        for (const [field, parsed, minor] of [
          ['tax_exclusive_price', taxPrice, taxPriceMinor],
          ['sale_price', salePrice, salePriceMinor],
          ['starting_bid_price', bidPrice, bidPriceMinor],
        ]) {
          if (!parsed.issue && minor.issue) {
            await addIssue(
              client,
              `${productId}:${skuId}`,
              'SKU_PRICE_MINOR_INVALID',
              'error',
              { field, issue: minor.issue },
              'core.product_sku_snapshot',
            );
          }
        }

        let inventoryQuantity = 0;
        let backorderQuantity = 0;
        for (const inventory of Array.isArray(sku.inventory) ? sku.inventory : []) {
          const warehouseId = textOrNull(inventory?.warehouse_id);
          const quantityProvided =
            inventory?.quantity !== null && inventory?.quantity !== undefined;
          const backorderProvided =
            inventory?.backorder_quantity !== null &&
            inventory?.backorder_quantity !== undefined;
          const quantity = integerOrNull(inventory?.quantity);
          const backorder = integerOrNull(inventory?.backorder_quantity);
          const handlingTime = integerOrNull(inventory?.handling_time);
          if (!warehouseId) {
            fullSnapshotIdentityFailures += 1;
            await addIssue(
              client,
              `${productId}:${skuId}`,
              'INVENTORY_WAREHOUSE_MISSING',
              'error',
              { inventory },
              'core.product_inventory_snapshot',
            );
            continue;
          }
          const inventoryRecordHash = recordHash(inventory);
          if (fullSnapshotReconciliationEnabled) {
            await recordFullSnapshotObservation(client, {
              streamKey: 'shop.sg.inventory',
              runId,
              entity: {
                shop_id: shop.shop_id,
                product_id: productId,
                sku_id: skuId,
                warehouse_id: warehouseId,
              },
              recordHash: inventoryRecordHash,
              sourceObjectSha256,
              observedAt: fetchedAt,
            });
          }
          if (quantityProvided && (quantity === null || quantity < 0)) {
            await addIssue(
              client,
              `${productId}:${skuId}:${warehouseId}`,
              'INVENTORY_QUANTITY_INVALID',
              'error',
              { value: inventory.quantity ?? null },
              'core.product_inventory_snapshot',
            );
          } else {
            inventoryQuantity += quantity ?? 0;
          }
          if (backorderProvided && (backorder === null || backorder < 0)) {
            await addIssue(
              client,
              `${productId}:${skuId}:${warehouseId}`,
              'INVENTORY_BACKORDER_INVALID',
              'error',
              { value: inventory.backorder_quantity ?? null },
              'core.product_inventory_snapshot',
            );
          } else {
            backorderQuantity += backorder ?? 0;
          }
          const insertedInventory = await client.query(
            `INSERT INTO core.product_inventory_snapshot
               (shop_id, product_id, sku_id, warehouse_id, record_hash,
                source_object_sha256, run_id, fetched_at, quantity,
                backorder_quantity, handling_time, payload)
             VALUES
               ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
             ON CONFLICT
               (shop_id, sku_id, warehouse_id, record_hash) DO NOTHING`,
            [
              shop.shop_id,
              productId,
              skuId,
              warehouseId,
              inventoryRecordHash,
              sourceObjectSha256,
              runId,
              fetchedAt,
              quantity,
              backorder,
              handlingTime,
              JSON.stringify(inventory),
            ],
          );
          if (insertedInventory.rowCount) {
            counts.inventoryVersionsInserted += 1;
          }
        }

        const insertedSku = await client.query(
          `INSERT INTO core.product_sku_snapshot
             (shop_id, product_id, sku_id, record_hash, source_object_sha256,
              run_id, fetched_at, seller_sku, currency, tax_exclusive_price,
              sale_price, starting_bid_price, tax_exclusive_price_minor,
              sale_price_minor, starting_bid_price_minor, inventory_quantity,
              backorder_quantity, status, deactivation_source, payload)
           VALUES
             ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
              $14, $15, $16, $17, $18, $19, $20::jsonb)
           ON CONFLICT (shop_id, sku_id, record_hash) DO NOTHING`,
          [
            shop.shop_id,
            productId,
            skuId,
            skuRecordHash,
            sourceObjectSha256,
            runId,
            fetchedAt,
            textOrNull(sku.seller_sku),
            currency,
            taxPrice.parsed,
            salePrice.parsed,
            bidPrice.parsed,
            taxPriceMinor.value,
            salePriceMinor.value,
            bidPriceMinor.value,
            inventoryQuantity,
            backorderQuantity,
            textOrNull(sku.status_info?.status),
            textOrNull(sku.status_info?.deactivation_source),
            JSON.stringify(sku),
          ],
        );
        if (insertedSku.rowCount) {
          counts.skuVersionsInserted += 1;
        }
      }
    }
  });
}

async function recordRunMetrics(client) {
  for (const [metricName, metricValue] of Object.entries(counts)) {
    await client.query(
      `INSERT INTO quality.run_metric
         (run_id, domain, metric_name, metric_value)
       VALUES ($1, 'product', $2, $3)`,
      [runId, metricName, metricValue],
    );
  }
}

async function loadHistoryGapSummary() {
  const result = await pool.query(
    `WITH latest_lines AS (
       SELECT DISTINCT ON (shop_id, order_id, line_item_id)
         shop_id, order_id, line_item_id, product_id, sku_id
       FROM core.order_line_item_snapshot
       WHERE shop_id = $1
       ORDER BY shop_id, order_id, line_item_id, fetched_at DESC, record_hash DESC
     ), observed_product AS (
       SELECT DISTINCT shop_id, product_id
       FROM core.product_snapshot
       WHERE shop_id = $1
     ), classified AS (
       SELECT line.shop_id,
              line.order_id,
              line.line_item_id,
              line.product_id,
              line.sku_id,
              identity.in_current_catalog,
              observed.product_id IS NOT NULL AS product_observed
       FROM latest_lines line
       LEFT JOIN mart.shop_sku_identity identity
         ON identity.shop_id = line.shop_id
        AND identity.product_id = line.product_id
        AND identity.sku_id = line.sku_id
       LEFT JOIN observed_product observed
         ON observed.shop_id = line.shop_id
        AND observed.product_id = line.product_id
     )
     SELECT
       count(*) FILTER (
         WHERE sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
       )::bigint AS missing_line_items,
       count(DISTINCT order_id) FILTER (
         WHERE sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
       )::bigint AS missing_orders,
       count(DISTINCT (product_id, sku_id)) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
       )::bigint AS missing_skus,
       count(DISTINCT product_id) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
       )::bigint AS missing_products,
       count(*) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND NOT product_observed
       )::bigint AS unresolved_line_items,
       count(DISTINCT order_id) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND NOT product_observed
       )::bigint AS unresolved_orders,
       count(DISTINCT (product_id, sku_id)) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND NOT product_observed
       )::bigint AS unresolved_skus,
       count(DISTINCT product_id) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND NOT product_observed
       )::bigint AS unresolved_products,
       count(*) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND product_observed
       )::bigint AS observed_historical_only_line_items,
       count(DISTINCT (product_id, sku_id)) FILTER (
         WHERE product_id IS NOT NULL
           AND sku_id IS NOT NULL
           AND coalesce(in_current_catalog, false) IS FALSE
           AND product_observed
       )::bigint AS observed_historical_only_skus,
       count(*) FILTER (WHERE product_id IS NULL)::bigint
         AS missing_product_id_lines,
       count(*) FILTER (WHERE sku_id IS NULL)::bigint
         AS missing_sku_id_lines
     FROM classified`,
    [shop.shop_id],
  );
  const row = result.rows[0] ?? {};
  return {
    missingLineItems: Number(row.missing_line_items ?? 0),
    missingOrders: Number(row.missing_orders ?? 0),
    missingSkus: Number(row.missing_skus ?? 0),
    missingProducts: Number(row.missing_products ?? 0),
    unresolvedLineItems: Number(row.unresolved_line_items ?? 0),
    unresolvedOrders: Number(row.unresolved_orders ?? 0),
    unresolvedSkus: Number(row.unresolved_skus ?? 0),
    unresolvedProducts: Number(row.unresolved_products ?? 0),
    observedHistoricalOnlyLineItems: Number(
      row.observed_historical_only_line_items ?? 0,
    ),
    observedHistoricalOnlySkus: Number(
      row.observed_historical_only_skus ?? 0,
    ),
    missingProductIdLines: Number(row.missing_product_id_lines ?? 0),
    missingSkuIdLines: Number(row.missing_sku_id_lines ?? 0),
  };
}

async function loadHistoryGapGroups({ rowLimit = null } = {}) {
  const limitSql = rowLimit === null ? '' : 'LIMIT $2';
  const result = await pool.query(
    `WITH latest_lines AS (
       SELECT DISTINCT ON (shop_id, order_id, line_item_id)
         shop_id, order_id, line_item_id, product_id, sku_id
       FROM core.order_line_item_snapshot
       WHERE shop_id = $1
       ORDER BY shop_id, order_id, line_item_id, fetched_at DESC, record_hash DESC
     ), observed_product AS (
       SELECT DISTINCT shop_id, product_id
       FROM core.product_snapshot
       WHERE shop_id = $1
     )
     SELECT line.product_id,
       count(*)::int AS missing_line_items,
       count(DISTINCT (line.product_id, line.sku_id))::int AS missing_skus
     FROM latest_lines line
     LEFT JOIN mart.shop_sku_identity identity
       ON identity.shop_id = line.shop_id
      AND identity.product_id = line.product_id
      AND identity.sku_id = line.sku_id
     LEFT JOIN observed_product observed
       ON observed.shop_id = line.shop_id
      AND observed.product_id = line.product_id
     WHERE line.sku_id IS NOT NULL
       AND line.product_id IS NOT NULL
       AND coalesce(identity.in_current_catalog, false) IS FALSE
       AND observed.product_id IS NULL
     GROUP BY line.product_id
     ORDER BY count(*) DESC, line.product_id
     ${limitSql}`,
    rowLimit === null ? [shop.shop_id] : [shop.shop_id, rowLimit],
  );
  return result.rows.map((row) => ({
    productId: String(row.product_id),
    missingLineItems: Number(row.missing_line_items),
    missingSkus: Number(row.missing_skus),
  }));
}

async function recordRejectedDetail(productId, ruleCode, details) {
  await withTransaction(async (client) => {
    await addIssue(
      client,
      productId,
      ruleCode,
      'error',
      details,
      'core.product_snapshot',
    );
  });
}

async function collectHistoryGaps() {
  const before = await loadHistoryGapSummary();
  const selected = await loadHistoryGapGroups({ rowLimit: limit });
  const failures = [];
  const reportUrl = new URL(
    '../reports/SG-product-history-gap-resolution.json',
    import.meta.url,
  );

  for (const group of selected) {
    counts.detailRequests += 1;
    const endpoint = `/product/202309/products/${encodeURIComponent(group.productId)}`;
    try {
      const result = await client.request({
        endpoint,
        method: 'GET',
        query: { shop_cipher: shop.shop_cipher },
        runId,
        source: 'product.detail.202309',
      });
      await registerResponseManifest(result.storedObject);
      const data = result.payload?.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        await recordRejectedDetail(
          group.productId,
          'PRODUCT_DETAIL_PAYLOAD_INVALID',
          {
            requestedProductId: group.productId,
            dataType: data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data,
          },
        );
        counts.productsRejected += 1;
        failures.push({
          ...group,
          reason: 'invalid_payload',
          objectSha256: result.storedObject.objectSha256,
        });
        continue;
      }
      const returnedProductId = textOrNull(data.id);
      if (returnedProductId !== group.productId) {
        await recordRejectedDetail(
          group.productId,
          'PRODUCT_DETAIL_ID_MISMATCH',
          {
            requestedProductId: group.productId,
            returnedProductId,
          },
        );
        counts.productsRejected += 1;
        failures.push({
          ...group,
          reason: 'product_id_mismatch',
          returnedProductId,
          objectSha256: result.storedObject.objectSha256,
        });
        continue;
      }
      await persistPage({
        products: [data],
        storedObject: result.storedObject,
      });
      counts.productsFetched += 1;
    } catch (error) {
      if (error.storedObject) {
        await registerResponseManifest(error.storedObject);
      }
      counts.productsFailed += 1;
      failures.push({
        ...group,
        reason: 'api_or_transport_error',
        httpStatus: error.httpStatus ?? null,
        apiCode: error.apiCode ?? null,
        message: String(error.message).slice(0, 500),
        objectSha256: error.storedObject?.objectSha256 ?? null,
      });
    }
  }

  const after = await loadHistoryGapSummary();
  const remainingGroups = await loadHistoryGapGroups();
  const {
    errorMessage,
    gapClosed,
    status,
  } = deriveProductHistoryGapOutcome({
    productsFailed: counts.productsFailed,
    productsFetched: counts.productsFetched,
    productsRejected: counts.productsRejected,
    limit,
    summary: after,
  });
  const selectedScopeComplete =
    counts.productsFailed === 0 && counts.productsRejected === 0;
  const report = {
    schemaVersion: 1,
    generatedAtUtc: new Date().toISOString(),
    shopId: shop.shop_id,
    runId,
    mode: 'history-gaps',
    officialEndpoint: '/product/202309/products/{product_id}',
    limit,
    selectedProductIds: selected.length,
    before,
    after,
    gapClosed,
    selectedScopeComplete,
    counts,
    failures,
    remainingGroups,
  };
  fs.mkdirSync(new URL('../reports/', import.meta.url), { recursive: true });
  fs.writeFileSync(reportUrl, `${JSON.stringify(report, null, 2)}\n`);
  await withTransaction(async (client) => {
    await recordRunMetrics(client);
  });
  await finishRun({
    runId,
    status,
    errorMessage,
    metadata: {
      counts,
      reportPath: 'reports/SG-product-history-gap-resolution.json',
      before,
      after,
      gapClosed,
    },
  });
  console.log(JSON.stringify({
    ok: selectedScopeComplete,
    status,
    runId,
    shopId: shop.shop_id,
    selectedProductIds: selected.length,
    counts,
    before,
    after,
    gapClosed,
    reportPath: 'reports/SG-product-history-gap-resolution.json',
  }));
  if (status !== 'succeeded') {
    process.exitCode = 1;
  }
}

async function collectSearch() {
  let pageToken = null;
  do {
    const query = {
      shop_cipher: shop.shop_cipher,
      page_size: 100,
    };
    if (pageToken) {
      query.page_token = pageToken;
    }
    const result = await client.request({
      endpoint: '/product/202502/products/search',
      method: 'POST',
      query,
      body: { status: 'ALL' },
      runId,
      source: 'product.search',
    });
    await registerResponseManifest(result.storedObject);
    const products = Array.isArray(result.payload.data?.products)
      ? result.payload.data.products
      : [];
    await persistPage({ products, storedObject: result.storedObject });
    counts.pages += 1;
    lastObjectSha256 = result.storedObject.objectSha256;
    pageToken = result.payload.data?.next_page_token || null;
    console.log(
      JSON.stringify({
        page: counts.pages,
        received: products.length,
        totalCount: result.payload.data?.total_count ?? null,
        hasNextPage: Boolean(pageToken),
      }),
    );
    if (counts.pages > 10_000) {
      throw new Error('Pagination safety limit reached');
    }
  } while (pageToken);

  const snapshotOutcome = await withTransaction(async (client) =>
    finalizeAuthoritativeFullSnapshot(client, {
      streamKeys: fullSnapshotStreamKeys,
      runId,
      metadata: { counts, mode: 'authoritative_full_catalog' },
      identityFailureCount: fullSnapshotIdentityFailures,
    }));
  if (!snapshotOutcome.complete) {
    const snapshotError = new Error(
      snapshotOutcome.failureReason === 'authoritative_snapshot_identity_incomplete'
        ? `Authoritative full snapshot rejected ${fullSnapshotIdentityFailures} identity-incomplete records`
        : `Authoritative full snapshot incomplete for: ${
          (snapshotOutcome.incompleteStreams ?? []).join(', ') || 'unknown stream'
        }`,
    );
    snapshotError.code = snapshotOutcome.failureReason;
    snapshotError.fullSnapshot = snapshotOutcome;
    throw snapshotError;
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO meta.collection_cursor
         (endpoint_key, shop_id, scope_key, cursor, watermark, last_success_at,
          last_response_sha256, consecutive_failures, updated_at)
       VALUES ('product.search.202502', $1, 'all-statuses', NULL, now(), now(), $2, 0, now())
       ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
         cursor = EXCLUDED.cursor,
         watermark = EXCLUDED.watermark,
         last_success_at = EXCLUDED.last_success_at,
         last_response_sha256 = EXCLUDED.last_response_sha256,
         consecutive_failures = 0,
         updated_at = now()`,
      [shop.shop_id, lastObjectSha256],
    );
    await recordRunMetrics(client);
  });
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: { counts },
  });
  console.log(JSON.stringify({ ok: true, runId, shopId: shop.shop_id, counts }));
}

try {
  if (historyGapsMode) {
    await collectHistoryGaps();
  } else {
    await collectSearch();
  }
} catch (error) {
  const cleanupFailures = [];
  const errorMessage = String(error?.message ?? error).slice(0, 500);
  if (error?.storedObject) {
    try {
      await registerResponseManifest(error.storedObject);
    } catch (manifestError) {
      cleanupFailures.push({
        stage: 'register_response_manifest',
        message: String(manifestError?.message ?? manifestError).slice(0, 500),
      });
    }
  }
  try {
    await finishRun({
      runId,
      status: counts.pages > 0 || counts.detailRequests > 0 ? 'partial' : 'failed',
      errorMessage,
      metadata: { counts },
    });
  } catch (finishError) {
    cleanupFailures.push({
      stage: 'finish_ingestion_run',
      message: String(finishError?.message ?? finishError).slice(0, 500),
    });
  }
  if (!historyGapsMode) {
    const snapshotFailureReason =
      error?.code === 'authoritative_snapshot_identity_incomplete' ||
      error?.code === 'authoritative_snapshot_incomplete_fail_closed'
        ? error.code
        : 'collector_failed_before_complete_full_catalog';
    try {
      await withTransaction(async (client) => {
        await markFullSnapshotRunFailed(client, {
          streamKeys: fullSnapshotStreamKeys,
          runId,
          reason: snapshotFailureReason,
        });
      });
    } catch (snapshotError) {
      cleanupFailures.push({
        stage: 'mark_full_snapshot_failed',
        message: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
      });
    }
  }
  console.log(
    JSON.stringify({
      ok: false,
      runId,
      counts,
      httpStatus: error?.httpStatus ?? null,
      apiCode: error?.apiCode ?? null,
      message: errorMessage,
      objectSha256: error?.storedObject?.objectSha256 ?? null,
      cleanupFailures,
    }),
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
