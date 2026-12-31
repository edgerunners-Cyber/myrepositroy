import crypto from 'node:crypto';
import {
  firstObject,
  sanitizeAfterSalesPayload,
} from '../lib/aftersales-transform.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { moneyToMinor, normalizeCurrency } from '../lib/money.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  booleanOrNull,
  epochSecondsToDate,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const args = process.argv.slice(2);
const shopIdArguments = args.filter((argument) =>
  argument.startsWith('--shop-id='));
const unknownArguments = args.filter((argument) =>
  !argument.startsWith('--shop-id='));
if (unknownArguments.length) {
  throw new Error(`Unsupported collector arguments: ${unknownArguments.join(', ')}`);
}
if (shopIdArguments.length > 1) {
  throw new Error('Duplicate --shop-id argument');
}
const requestedShopId = shopIdArguments.length === 1
  ? shopIdArguments[0].slice('--shop-id='.length)
  : null;
if (requestedShopId !== null && !/^\d{6,30}$/.test(requestedShopId)) {
  throw new Error('--shop-id must be a numeric platform shop ID');
}

const pool = getPool();
const shopResult = requestedShopId === null
  ? await pool.query(
    `SELECT shop_id, shop_cipher, region, 'region'::text AS token_source
       FROM meta.authorized_shop
      WHERE region = 'SG' AND selected AND authorized
      LIMIT 1`,
  )
  : await pool.query(
    `SELECT shop_id, shop_cipher, region, token_source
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
      : `Authorized ready shop not found: ${requestedShopId}`,
  );
}

const runId = crypto.randomUUID();
const region = String(shop.region).toUpperCase();
const client = new TikTokShopClient({
  region,
  shopId: shop.token_source === 'shop' ? shop.shop_id : null,
});
const counts = {
  pages: 0,
  warehousesReturned: 0,
  warehouseVersionsInserted: 0,
  returnsReturned: 0,
  distinctReturnIds: 0,
  returnVersionsInserted: 0,
  returnLineItemsReturned: 0,
  returnLineItemVersionsInserted: 0,
  amountFieldsChecked: 0,
  amountIssues: 0,
  qualityIssues: 0,
};
let lastObjectSha256 = null;

await startRun({
  runId,
  region,
  command: 'collect/after-sales',
  metadata: {
    shopId: shop.shop_id,
    endpoints: [
      '/logistics/202309/warehouses',
      '/return_refund/202610/returns/search',
    ],
  },
});

async function addIssue(
  databaseClient,
  tableName,
  recordKey,
  ruleCode,
  severity,
  details,
) {
  await databaseClient.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'after_sales', $2, $3, $4, $5, $6::jsonb)`,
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

async function parseAmount(
  databaseClient,
  tableName,
  recordKey,
  field,
  rawValue,
  currency,
) {
  counts.amountFieldsChecked += 1;
  const parsed = moneyToMinor(rawValue, currency);
  if (parsed.issue) {
    counts.amountIssues += 1;
    await addIssue(
      databaseClient,
      tableName,
      recordKey,
      'AFTER_SALES_AMOUNT_INVALID',
      'error',
      {
        field,
        currency: currency ?? null,
        reason: parsed.issue,
      },
    );
  }
  return parsed.value;
}

async function persistWarehouse(
  databaseClient,
  rawWarehouse,
  storedObject,
  fetchedAt,
) {
  const warehouseId = textOrNull(rawWarehouse?.id);
  if (!warehouseId) {
    await addIssue(
      databaseClient,
      'core.warehouse_snapshot',
      null,
      'WAREHOUSE_ID_MISSING',
      'error',
      {},
    );
    return;
  }
  const payload = sanitizeAfterSalesPayload(rawWarehouse);
  const hash = recordHash(payload);
  const result = await databaseClient.query(
    `INSERT INTO core.warehouse_snapshot
       (shop_id, warehouse_id, record_hash, source_object_sha256, run_id,
        fetched_at, entity_id, warehouse_name, warehouse_type, sub_type,
        effect_status, is_default, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ON CONFLICT (shop_id, warehouse_id, record_hash) DO NOTHING
     RETURNING warehouse_id`,
    [
      shop.shop_id,
      warehouseId,
      hash,
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.entity_id),
      textOrNull(payload.name),
      textOrNull(payload.type),
      textOrNull(payload.sub_type),
      textOrNull(payload.effect_status),
      booleanOrNull(payload.is_default),
      JSON.stringify(payload),
    ],
  );
  counts.warehouseVersionsInserted += result.rowCount;
}

async function persistReturnLineItems(
  databaseClient,
  returnId,
  returnRecordHash,
  lineItems,
  storedObject,
  fetchedAt,
) {
  for (const rawLineItem of lineItems) {
    const returnLineItemId = textOrNull(rawLineItem?.return_line_item_id);
    if (!returnLineItemId) {
      await addIssue(
        databaseClient,
        'core.return_line_item_snapshot',
        returnId,
        'RETURN_LINE_ITEM_ID_MISSING',
        'error',
        {},
      );
      continue;
    }
    counts.returnLineItemsReturned += 1;
    const payload = sanitizeAfterSalesPayload(rawLineItem);
    const itemHash = recordHash(payload);
    const refund = payload.refund_amount ?? {};
    const normalizedCurrency = normalizeCurrency(refund.currency);
    const currency = normalizedCurrency.currency;
    if (normalizedCurrency.invalid) {
      await addIssue(
        databaseClient,
        'core.return_line_item_snapshot',
        returnId,
        'RETURN_LINE_ITEM_CURRENCY_INVALID',
        'error',
        { returnLineItemId },
      );
    }
    const refundAmount = await parseAmount(
      databaseClient,
      'core.return_line_item_snapshot',
      `${returnId}:${returnLineItemId}`,
      'refund_amount.refund_total',
      refund.refund_total,
      currency,
    );
    const refundSubtotal = await parseAmount(
      databaseClient,
      'core.return_line_item_snapshot',
      `${returnId}:${returnLineItemId}`,
      'refund_amount.refund_subtotal',
      refund.refund_subtotal,
      currency,
    );
    const refundShippingFee = await parseAmount(
      databaseClient,
      'core.return_line_item_snapshot',
      `${returnId}:${returnLineItemId}`,
      'refund_amount.refund_shipping_fee',
      refund.refund_shipping_fee,
      currency,
    );
    const refundTax = await parseAmount(
      databaseClient,
      'core.return_line_item_snapshot',
      `${returnId}:${returnLineItemId}`,
      'refund_amount.refund_tax',
      refund.refund_tax,
      currency,
    );
    const buyerServiceFee = await parseAmount(
      databaseClient,
      'core.return_line_item_snapshot',
      `${returnId}:${returnLineItemId}`,
      'refund_amount.buyer_service_fee',
      refund.buyer_service_fee,
      currency,
    );
    const result = await databaseClient.query(
      `INSERT INTO core.return_line_item_snapshot
         (shop_id, return_id, return_line_item_id, return_record_hash,
          item_record_hash, source_object_sha256, run_id, fetched_at,
          order_line_item_id, sku_id, seller_sku, sku_name, product_name,
          currency, refund_amount_minor, refund_subtotal_minor,
          refund_shipping_fee_minor, refund_tax_minor,
          buyer_service_fee_minor, payload)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18, $19, $20::jsonb)
       ON CONFLICT
         (shop_id, return_id, return_line_item_id, return_record_hash)
       DO NOTHING
       RETURNING return_line_item_id`,
      [
        shop.shop_id,
        returnId,
        returnLineItemId,
        returnRecordHash,
        itemHash,
        storedObject.objectSha256,
        runId,
        fetchedAt,
        textOrNull(payload.order_line_item_id),
        textOrNull(payload.sku_id),
        textOrNull(payload.seller_sku),
        textOrNull(payload.sku_name),
        textOrNull(payload.product_name),
        currency,
        refundAmount,
        refundSubtotal,
        refundShippingFee,
        refundTax,
        buyerServiceFee,
        JSON.stringify(payload),
      ],
    );
    counts.returnLineItemVersionsInserted += result.rowCount;
  }
}

async function persistReturn(
  databaseClient,
  rawReturn,
  storedObject,
  fetchedAt,
) {
  const returnId = textOrNull(rawReturn?.return_id);
  if (!returnId) {
    await addIssue(
      databaseClient,
      'core.return_snapshot',
      null,
      'RETURN_ID_MISSING',
      'error',
      {},
    );
    return;
  }
  counts.returnsReturned += 1;
  const payload = sanitizeAfterSalesPayload(rawReturn);
  const hash = recordHash(payload);
  const refund = payload.refund_amount ?? {};
  const discount = firstObject(payload.discount_amount);
  const shippingFee = firstObject(payload.shipping_fee_amount);
  const normalizedCurrency = normalizeCurrency(refund.currency);
  const currency = normalizedCurrency.currency;
  if (normalizedCurrency.invalid) {
    await addIssue(
      databaseClient,
      'core.return_snapshot',
      returnId,
      'RETURN_CURRENCY_INVALID',
      'error',
      {},
    );
  }
  const amountSpecs = [
    ['refund_amount.refund_total', refund.refund_total],
    ['refund_amount.refund_subtotal', refund.refund_subtotal],
    ['refund_amount.refund_shipping_fee', refund.refund_shipping_fee],
    ['refund_amount.refund_tax', refund.refund_tax],
    ['refund_amount.buyer_service_fee', refund.buyer_service_fee],
    [
      'discount_amount.product_platform_discount',
      discount.product_platform_discount,
    ],
    [
      'discount_amount.product_seller_discount',
      discount.product_seller_discount,
    ],
    [
      'discount_amount.shipping_fee_platform_discount',
      discount.shipping_fee_platform_discount,
    ],
    [
      'discount_amount.shipping_fee_seller_discount',
      discount.shipping_fee_seller_discount,
    ],
    [
      'shipping_fee_amount.buyer_paid_return_shipping_fee',
      shippingFee.buyer_paid_return_shipping_fee,
    ],
    [
      'shipping_fee_amount.seller_paid_return_shipping_fee',
      shippingFee.seller_paid_return_shipping_fee,
    ],
    [
      'shipping_fee_amount.platform_paid_return_shipping_fee',
      shippingFee.platform_paid_return_shipping_fee,
    ],
  ];
  const amounts = {};
  for (const [field, rawValue] of amountSpecs) {
    amounts[field] = await parseAmount(
      databaseClient,
      'core.return_snapshot',
      returnId,
      field,
      rawValue,
      currency,
    );
  }
  const lineItems = Array.isArray(payload.return_line_items)
    ? payload.return_line_items
    : [];
  const result = await databaseClient.query(
    `INSERT INTO core.return_snapshot
       (shop_id, return_id, record_hash, source_object_sha256, run_id,
        fetched_at, order_id, combined_return_id, return_type,
        return_status, role, return_reason, return_reason_text,
        shipment_type, handover_method, return_method, is_combined_return,
        currency, refund_amount_minor, refund_subtotal_minor,
        refund_shipping_fee_minor, refund_tax_minor,
        buyer_service_fee_minor, product_platform_discount_minor,
        product_seller_discount_minor,
        shipping_fee_platform_discount_minor,
        shipping_fee_seller_discount_minor,
        buyer_paid_return_shipping_fee_minor,
        seller_paid_return_shipping_fee_minor,
        platform_paid_return_shipping_fee_minor, line_item_count,
        source_created_at, source_updated_at, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
        $27, $28, $29, $30, $31, $32, $33, $34::jsonb)
     ON CONFLICT (shop_id, return_id, record_hash) DO NOTHING
     RETURNING return_id`,
    [
      shop.shop_id,
      returnId,
      hash,
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.order_id),
      textOrNull(payload.combined_return_id),
      textOrNull(payload.return_type),
      textOrNull(payload.return_status),
      textOrNull(payload.role),
      textOrNull(payload.return_reason),
      textOrNull(payload.return_reason_text),
      textOrNull(payload.shipment_type),
      textOrNull(payload.handover_method),
      textOrNull(payload.return_method),
      booleanOrNull(payload.is_combined_return),
      currency,
      amounts['refund_amount.refund_total'],
      amounts['refund_amount.refund_subtotal'],
      amounts['refund_amount.refund_shipping_fee'],
      amounts['refund_amount.refund_tax'],
      amounts['refund_amount.buyer_service_fee'],
      amounts['discount_amount.product_platform_discount'],
      amounts['discount_amount.product_seller_discount'],
      amounts['discount_amount.shipping_fee_platform_discount'],
      amounts['discount_amount.shipping_fee_seller_discount'],
      amounts['shipping_fee_amount.buyer_paid_return_shipping_fee'],
      amounts['shipping_fee_amount.seller_paid_return_shipping_fee'],
      amounts['shipping_fee_amount.platform_paid_return_shipping_fee'],
      lineItems.length,
      epochSecondsToDate(payload.create_time),
      epochSecondsToDate(payload.update_time),
      JSON.stringify(payload),
    ],
  );
  counts.returnVersionsInserted += result.rowCount;
  await persistReturnLineItems(
    databaseClient,
    returnId,
    hash,
    lineItems,
    storedObject,
    fetchedAt,
  );
}

try {
  const warehouseResult = await client.request({
    endpoint: '/logistics/202309/warehouses',
    query: { shop_cipher: shop.shop_cipher },
    runId,
    source: 'warehouse.list.202309',
  });
  await registerResponseManifest(warehouseResult.storedObject);
  const warehouses = Array.isArray(warehouseResult.payload?.data?.warehouses)
    ? warehouseResult.payload.data.warehouses
    : [];
  counts.warehousesReturned = warehouses.length;
  const warehouseFetchedAt = new Date(
    warehouseResult.storedObject.fetchedAtUtc,
  );
  await withTransaction(async (databaseClient) => {
    for (const warehouse of warehouses) {
      await persistWarehouse(
        databaseClient,
        warehouse,
        warehouseResult.storedObject,
        warehouseFetchedAt,
      );
    }
    await databaseClient.query(
      `INSERT INTO meta.collection_cursor
         (endpoint_key, shop_id, scope_key, cursor, watermark,
          last_success_at, last_response_sha256, consecutive_failures)
       VALUES
         ('warehouse.list.202309', $1, 'all', $2::jsonb, NULL,
          $3, $4, 0)
       ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
         cursor = EXCLUDED.cursor,
         watermark = EXCLUDED.watermark,
         last_success_at = EXCLUDED.last_success_at,
         last_response_sha256 = EXCLUDED.last_response_sha256,
         consecutive_failures = 0,
         updated_at = now()`,
      [
        shop.shop_id,
        JSON.stringify({
          complete: true,
          returned_count: warehouses.length,
        }),
        warehouseFetchedAt,
        warehouseResult.storedObject.objectSha256,
      ],
    );
  });
  lastObjectSha256 = warehouseResult.storedObject.objectSha256;

  let pageToken = null;
  let pageCount = 0;
  let finalTotalCount = null;
  const seenReturnIds = new Set();
  const seenPageTokens = new Set();
  do {
    const query = {
      shop_cipher: shop.shop_cipher,
      page_size: '50',
      sort_field: 'update_time',
      sort_order: 'ASC',
    };
    if (pageToken) {
      query.page_token = pageToken;
    }
    const result = await client.request({
      endpoint: '/return_refund/202610/returns/search',
      method: 'POST',
      body: {},
      query,
      runId,
      source: 'return.search.202610',
    });
    await registerResponseManifest(result.storedObject);
    const data = result.payload?.data ?? {};
    const rows = Array.isArray(data.return_orders) ? data.return_orders : [];
    const fetchedAt = new Date(result.storedObject.fetchedAtUtc);
    pageCount += 1;
    counts.pages += 1;
    const nextPageToken = typeof data.next_page_token === 'string'
      && data.next_page_token.length > 0
      ? data.next_page_token
      : null;
    if (Number.isSafeInteger(Number(data.total_count))) {
      finalTotalCount = Number(data.total_count);
    }
    for (const row of rows) {
      const returnId = textOrNull(row?.return_id);
      if (returnId) {
        seenReturnIds.add(returnId);
      }
    }
    await withTransaction(async (databaseClient) => {
      for (const row of rows) {
        await persistReturn(
          databaseClient,
          row,
          result.storedObject,
          fetchedAt,
        );
      }
      await databaseClient.query(
        `INSERT INTO meta.collection_cursor
           (endpoint_key, shop_id, scope_key, cursor, watermark,
            last_success_at, last_response_sha256, consecutive_failures)
         VALUES
           ('return.search.202610', $1, 'full', $2::jsonb, NULL,
            $3, $4, 0)
         ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
           cursor = EXCLUDED.cursor,
           last_success_at = EXCLUDED.last_success_at,
           last_response_sha256 = EXCLUDED.last_response_sha256,
           consecutive_failures = 0,
           updated_at = now()`,
        [
          shop.shop_id,
          JSON.stringify({
            complete: nextPageToken === null,
            next_page_token: nextPageToken,
            expected_total_count: finalTotalCount,
            observed_distinct_count: seenReturnIds.size,
            page_count: pageCount,
            sort_field: 'update_time',
            sort_order: 'ASC',
          }),
          fetchedAt,
          result.storedObject.objectSha256,
        ],
      );
    });
    lastObjectSha256 = result.storedObject.objectSha256;
    if (nextPageToken && seenPageTokens.has(nextPageToken)) {
      throw new Error('Return search pagination token repeated');
    }
    if (nextPageToken) {
      seenPageTokens.add(nextPageToken);
    }
    pageToken = nextPageToken;
  } while (pageToken);

  counts.distinctReturnIds = seenReturnIds.size;
  if (
    finalTotalCount !== null &&
    finalTotalCount !== seenReturnIds.size
  ) {
    await withTransaction(async (databaseClient) => {
      await addIssue(
        databaseClient,
        'core.return_snapshot',
        'full',
        'RETURN_COUNT_MISMATCH',
        'error',
        {
          expected: finalTotalCount,
          observedDistinct: seenReturnIds.size,
        },
      );
    });
  }
  const ok = counts.amountIssues === 0 &&
    (
      finalTotalCount === null ||
      finalTotalCount === seenReturnIds.size
    );
  await finishRun({
    runId,
    status: ok ? 'succeeded' : 'partial',
    errorMessage: ok ? null : 'After-sales collection completed with quality issues',
    metadata: {
      counts,
      expectedReturnCount: finalTotalCount,
      observedDistinctReturnIds: seenReturnIds.size,
      lastObjectSha256,
    },
  });
  console.log(
    JSON.stringify({
      ok,
      runId,
      shopId: shop.shop_id,
      expectedReturnCount: finalTotalCount,
      counts,
    }),
  );
  if (!ok) {
    process.exitCode = 1;
  }
} catch (error) {
  if (error.storedObject) {
    await registerResponseManifest(error.storedObject);
    lastObjectSha256 = error.storedObject.objectSha256;
  }
  await finishRun({
    runId,
    status:
      counts.warehouseVersionsInserted +
        counts.returnVersionsInserted +
        counts.returnLineItemVersionsInserted >
      0
        ? 'partial'
        : 'failed',
    errorMessage: String(error?.message || error).slice(0, 500),
    metadata: { counts, lastObjectSha256 },
  });
  throw error;
} finally {
  await closePool();
}
