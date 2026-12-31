import crypto from 'node:crypto';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  orderCursorCanAdvance,
  selectCompletedOrderWatermark,
} from '../lib/order-collection.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { moneyToMinor, normalizeCurrency } from '../lib/money.mjs';
import { sanitizeOrderForCore } from '../lib/order-transform.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  booleanOrNull,
  epochSecondsToDate,
  integerOrNull,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const runId = crypto.randomUUID();
const command = 'collect/orders';
const args = process.argv.slice(2);
const modeFlags = args.filter((arg) => arg === '--baseline' || arg === '--incremental');
if (modeFlags.length > 1) {
  throw new Error('Choose only one of --baseline or --incremental');
}
const mode = modeFlags[0] === '--incremental' ? 'incremental' : 'baseline';
const shopIdArguments = args.filter((arg) => arg.startsWith('--shop-id='));
if (shopIdArguments.length > 1) {
  throw new Error('Choose only one --shop-id');
}
const requestedShopId = shopIdArguments.length
  ? shopIdArguments[0].slice('--shop-id='.length)
  : null;
if (
  requestedShopId !== null
  && !/^\d{6,30}$/.test(requestedShopId)
) {
  throw new Error('--shop-id must be a numeric TikTok shop id');
}
const lookbackArgument = args.find((arg) => arg.startsWith('--lookback-minutes='));
const unknownArguments = args.filter(
  (arg) =>
    arg !== '--baseline' &&
    arg !== '--incremental' &&
    !arg.startsWith('--shop-id=') &&
    !arg.startsWith('--lookback-minutes='),
);
if (unknownArguments.length) {
  throw new Error(`Unsupported collector arguments: ${unknownArguments.join(', ')}`);
}
const lookbackMinutes = lookbackArgument
  ? Number(lookbackArgument.slice('--lookback-minutes='.length))
  : 1440;
if (!Number.isSafeInteger(lookbackMinutes) || lookbackMinutes < 1) {
  throw new Error('--lookback-minutes must be a positive integer');
}
const pool = getPool();
let shop;
if (requestedShopId !== null) {
  shop = (
    await pool.query(
      `SELECT shop_id, shop_cipher, region, token_source
       FROM workflow_platform.shop_authorization_profile
       WHERE shop_id = $1
         AND credential_status = 'authorized'
         AND runtime_profile_status = 'ready'
       LIMIT 1`,
      [requestedShopId],
    )
  ).rows[0];
  if (!shop) {
    throw new Error(`No authorized ready shop profile for ${requestedShopId}`);
  }
} else {
  shop = (
    await pool.query(
      `SELECT shop_id, shop_cipher, region, 'region' AS token_source
       FROM meta.authorized_shop
       WHERE region = 'SG' AND selected AND authorized
       LIMIT 1`,
    )
  ).rows[0];
  if (!shop) {
    throw new Error('No selected SG shop');
  }
}
const region = shop.region;
const client = new TikTokShopClient({
  region,
  shopId: shop.token_source === 'shop' ? shop.shop_id : null,
});
const lookbackSeconds = mode === 'incremental' ? lookbackMinutes * 60 : 0;
const indexLagSeconds = 120;
let boundaryEpoch;
let windowStartEpoch = null;
let previousWatermark = null;
let sortField;
let requestFilterBody;
if (mode === 'baseline') {
  boundaryEpoch = Math.floor(Date.now() / 1000);
  sortField = 'create_time';
  requestFilterBody = { create_time_lt: boundaryEpoch };
} else {
  const cursorResult = await pool.query(
    `SELECT scope_key, cursor, watermark
     FROM meta.collection_cursor
     WHERE endpoint_key = 'order.search.202309'
       AND shop_id = $1
       AND scope_key IN ('baseline', 'incremental')`,
    [shop.shop_id],
  );
  const cursors = new Map(
    cursorResult.rows.map((row) => [row.scope_key, row]),
  );
  boundaryEpoch = Math.floor(Date.now() / 1000) - indexLagSeconds;
  const selectedWindow = selectCompletedOrderWatermark({
    baselineCursor: cursors.get('baseline') ?? null,
    incrementalCursor: cursors.get('incremental') ?? null,
    lookbackSeconds,
    upperBoundaryEpoch: boundaryEpoch,
  });
  previousWatermark = selectedWindow.previousWatermark;
  windowStartEpoch = selectedWindow.windowStartEpoch;
  sortField = 'update_time';
  requestFilterBody = {
    update_time_ge: windowStartEpoch,
    update_time_lt: boundaryEpoch,
  };
}
const boundaryTime = new Date(boundaryEpoch * 1000);
const effectiveWatermark =
  mode === 'incremental'
    ? new Date(Math.max(
      new Date(previousWatermark).getTime(),
      boundaryEpoch * 1000,
    ))
    : boundaryTime;
await startRun({
  runId,
  region,
  command,
  metadata: {
    shopId: shop.shop_id,
    endpoint: '/order/202309/orders/search',
    mode,
    sortField,
    windowStartEpoch,
    upperBoundaryEpoch: boundaryEpoch,
    lookbackSeconds,
  },
});

const counts = {
  pages: 0,
  ordersReturned: 0,
  distinctOrderIds: 0,
  duplicateOrderAppearances: 0,
  orderVersionsInserted: 0,
  lineItemsReturned: 0,
  lineItemVersionsInserted: 0,
  packagesReturned: 0,
  packageVersionsInserted: 0,
  amountFieldsParsed: 0,
  qualityIssues: 0,
};
const seenOrderIds = new Set();
let firstTotalCount = null;
let lastTotalCount = null;
let lastObjectSha256 = null;

async function addIssue(client, recordKey, ruleCode, severity, details, tableName) {
  await client.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'order', $2, $3, $4, $5, $6::jsonb)`,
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
  client,
  recordKey,
  field,
  rawValue,
  currency,
  ruleCode,
  tableName,
) {
  const parsed = moneyToMinor(rawValue, currency);
  if (parsed.issue) {
    await addIssue(
      client,
      recordKey,
      ruleCode,
      'error',
      {
        field,
        currency,
        value: rawValue === null || rawValue === undefined ? null : String(rawValue),
        reason: parsed.issue,
      },
      tableName,
    );
  } else if (parsed.value !== null) {
    counts.amountFieldsParsed += 1;
  }
  return parsed.value;
}

async function persistOrder(client, order, storedObject, fetchedAt) {
  const orderId = textOrNull(order?.id);
  if (!orderId) {
    await addIssue(
      client,
      null,
      'ORDER_ID_MISSING',
      'error',
      {},
      'core.order_snapshot',
    );
    return;
  }

  const sanitizedOrder = sanitizeOrderForCore(order);
  const orderRecordHash = recordHash(sanitizedOrder);
  const payment = order.payment && typeof order.payment === 'object'
    ? order.payment
    : null;
  const currencyResult = normalizeCurrency(payment?.currency);
  const currency = currencyResult.currency;
  if (currencyResult.invalid) {
    await addIssue(
      client,
      orderId,
      'ORDER_CURRENCY_INVALID',
      'warning',
      { currency: payment?.currency ?? null },
      'core.order_snapshot',
    );
  }
  if (!payment) {
    await addIssue(
      client,
      orderId,
      'ORDER_PAYMENT_MISSING',
      'warning',
      {},
      'core.order_snapshot',
    );
  }

  for (const field of ['create_time', 'update_time']) {
    if (!epochSecondsToDate(order[field])) {
      await addIssue(
        client,
        orderId,
        `ORDER_${field.toUpperCase()}_INVALID`,
        'warning',
        { value: order[field] ?? null },
        'core.order_snapshot',
      );
    }
  }

  const paymentFields = [
    ['buyer_service_fee', 'payment_buyer_service_fee_minor'],
    ['original_shipping_fee', 'payment_original_shipping_fee_minor'],
    ['original_total_product_price', 'payment_original_total_product_price_minor'],
    ['platform_discount', 'payment_platform_discount_minor'],
    ['product_tax', 'payment_product_tax_minor'],
    ['seller_discount', 'payment_seller_discount_minor'],
    ['shipping_fee', 'payment_shipping_fee_minor'],
    ['shipping_fee_cofunded_discount', 'payment_shipping_fee_cofunded_discount_minor'],
    ['shipping_fee_platform_discount', 'payment_shipping_fee_platform_discount_minor'],
    ['shipping_fee_seller_discount', 'payment_shipping_fee_seller_discount_minor'],
    ['shipping_fee_tax', 'payment_shipping_fee_tax_minor'],
    ['sub_total', 'payment_sub_total_minor'],
    ['tax', 'payment_tax_minor'],
    ['total_amount', 'payment_total_amount_minor'],
  ];
  const paymentMinor = {};
  for (const [sourceField, column] of paymentFields) {
    paymentMinor[column] = await parseAmount(
      client,
      orderId,
      sourceField,
      payment?.[sourceField],
      currency,
      'ORDER_PAYMENT_AMOUNT_INVALID',
      'core.order_snapshot',
    );
  }

  const insertedOrder = await client.query(
    `INSERT INTO core.order_snapshot
       (shop_id, order_id, record_hash, source_object_sha256, run_id, fetched_at,
        source_created_at, source_updated_at, paid_at, rts_at, collection_at,
        delivery_at, status, order_type, commerce_platform, fulfillment_type,
        delivery_type, shipping_type, payment_method_name, warehouse_id,
        currency, line_item_count, package_count, is_cod, is_sample_order,
        is_replacement_order, is_refundable_sample, is_on_hold_order,
        authentication_required, payment_buyer_service_fee_minor,
        payment_original_shipping_fee_minor,
        payment_original_total_product_price_minor,
        payment_platform_discount_minor, payment_product_tax_minor,
        payment_seller_discount_minor, payment_shipping_fee_minor,
        payment_shipping_fee_cofunded_discount_minor,
        payment_shipping_fee_platform_discount_minor,
        payment_shipping_fee_seller_discount_minor,
        payment_shipping_fee_tax_minor, payment_sub_total_minor,
        payment_tax_minor, payment_total_amount_minor, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
        $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28,
        $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41,
        $42, $43, $44::jsonb)
     ON CONFLICT (shop_id, order_id, record_hash) DO NOTHING`,
    [
      shop.shop_id,
      orderId,
      orderRecordHash,
      storedObject.objectSha256,
      runId,
      fetchedAt,
      epochSecondsToDate(order.create_time),
      epochSecondsToDate(order.update_time),
      epochSecondsToDate(order.paid_time),
      epochSecondsToDate(order.rts_time),
      epochSecondsToDate(order.collection_time),
      epochSecondsToDate(order.delivery_time),
      textOrNull(order.status),
      textOrNull(order.order_type),
      textOrNull(order.commerce_platform),
      textOrNull(order.fulfillment_type),
      textOrNull(order.delivery_type),
      textOrNull(order.shipping_type),
      textOrNull(order.payment_method_name),
      textOrNull(order.warehouse_id),
      currency,
      Array.isArray(order.line_items) ? order.line_items.length : 0,
      Array.isArray(order.packages) ? order.packages.length : 0,
      booleanOrNull(order.is_cod),
      booleanOrNull(order.is_sample_order),
      booleanOrNull(order.is_replacement_order),
      booleanOrNull(order.is_refundable_sample),
      booleanOrNull(order.is_on_hold_order),
      booleanOrNull(order.authentication_required),
      ...paymentFields.map(([, column]) => paymentMinor[column]),
      JSON.stringify(sanitizedOrder),
    ],
  );
  if (insertedOrder.rowCount) {
    counts.orderVersionsInserted += 1;
  }

  for (const lineItem of Array.isArray(order.line_items) ? order.line_items : []) {
    counts.lineItemsReturned += 1;
    const lineItemId = textOrNull(lineItem?.id);
    if (!lineItemId) {
      await addIssue(
        client,
        orderId,
        'ORDER_LINE_ITEM_ID_MISSING',
        'error',
        {},
        'core.order_line_item_snapshot',
      );
      continue;
    }
    const sanitizedLineItem = sanitizeOrderForCore(lineItem);
    const lineCurrencyResult = normalizeCurrency(lineItem.currency);
    const lineCurrency = lineCurrencyResult.currency;
    if (lineCurrencyResult.invalid) {
      await addIssue(
        client,
        `${orderId}:${lineItemId}`,
        'ORDER_LINE_ITEM_CURRENCY_INVALID',
        'warning',
        { currency: lineItem.currency ?? null },
        'core.order_line_item_snapshot',
      );
    } else if (lineCurrency && currency && lineCurrency !== currency) {
      await addIssue(
        client,
        `${orderId}:${lineItemId}`,
        'ORDER_LINE_ITEM_CURRENCY_MISMATCH',
        'warning',
        { lineCurrency, orderCurrency: currency },
        'core.order_line_item_snapshot',
      );
    }

    const lineAmountFields = [
      ['original_price', 'original_price_minor'],
      ['sale_price', 'sale_price_minor'],
      ['platform_discount', 'platform_discount_minor'],
      ['seller_discount', 'seller_discount_minor'],
      ['buyer_service_fee', 'buyer_service_fee_minor'],
      ['gift_retail_price', 'gift_retail_price_minor'],
      ['shipping_vat_amount', 'shipping_vat_amount_minor'],
    ];
    const lineMinor = {};
    for (const [sourceField, column] of lineAmountFields) {
      lineMinor[column] = await parseAmount(
        client,
        `${orderId}:${lineItemId}`,
        sourceField,
        lineItem[sourceField],
        lineCurrency,
        'ORDER_LINE_ITEM_AMOUNT_INVALID',
        'core.order_line_item_snapshot',
      );
    }

    const insertedLine = await client.query(
      `INSERT INTO core.order_line_item_snapshot
         (shop_id, order_id, line_item_id, record_hash, order_record_hash,
          source_object_sha256, run_id, fetched_at, product_id, sku_id,
          seller_sku, product_name, sku_name, sku_type, display_status,
          package_id, package_status, is_gift, currency,
          original_price_minor, sale_price_minor, platform_discount_minor,
          seller_discount_minor, buyer_service_fee_minor,
          gift_retail_price_minor, shipping_vat_amount_minor,
          shipping_vat_rate_source, shipping_provider_id,
          shipping_provider_name, room_id, source_rts_at, payload)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27,
          $28, $29, $30, $31, $32::jsonb)
       ON CONFLICT (shop_id, order_id, line_item_id, record_hash) DO NOTHING`,
      [
        shop.shop_id,
        orderId,
        lineItemId,
        recordHash(sanitizedLineItem),
        orderRecordHash,
        storedObject.objectSha256,
        runId,
        fetchedAt,
        textOrNull(lineItem.product_id),
        textOrNull(lineItem.sku_id),
        textOrNull(lineItem.seller_sku),
        textOrNull(lineItem.product_name),
        textOrNull(lineItem.sku_name),
        textOrNull(lineItem.sku_type),
        textOrNull(lineItem.display_status),
        textOrNull(lineItem.package_id),
        textOrNull(lineItem.package_status),
        booleanOrNull(lineItem.is_gift),
        lineCurrency,
        ...lineAmountFields.map(([, column]) => lineMinor[column]),
        textOrNull(lineItem.shipping_vat_rate),
        textOrNull(lineItem.shipping_provider_id),
        textOrNull(lineItem.shipping_provider_name),
        textOrNull(lineItem.room_id),
        epochSecondsToDate(lineItem.rts_time),
        JSON.stringify(sanitizedLineItem),
      ],
    );
    if (insertedLine.rowCount) {
      counts.lineItemVersionsInserted += 1;
    }
  }

  for (const pkg of Array.isArray(order.packages) ? order.packages : []) {
    counts.packagesReturned += 1;
    const packageId = textOrNull(pkg?.id);
    if (!packageId) {
      await addIssue(
        client,
        orderId,
        'ORDER_PACKAGE_ID_MISSING',
        'error',
        {},
        'core.order_package_snapshot',
      );
      continue;
    }
    const sanitizedPackage = sanitizeOrderForCore(pkg);
    const insertedPackage = await client.query(
      `INSERT INTO core.order_package_snapshot
         (shop_id, order_id, package_id, record_hash, order_record_hash,
          source_object_sha256, run_id, fetched_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (shop_id, order_id, package_id, record_hash) DO NOTHING`,
      [
        shop.shop_id,
        orderId,
        packageId,
        recordHash(sanitizedPackage),
        orderRecordHash,
        storedObject.objectSha256,
        runId,
        fetchedAt,
        JSON.stringify(sanitizedPackage),
      ],
    );
    if (insertedPackage.rowCount) {
      counts.packageVersionsInserted += 1;
    }
  }
}

async function persistPage({ orders, storedObject }) {
  const fetchedAt = new Date(storedObject.fetchedAtUtc);
  await withTransaction(async (client) => {
    for (const order of orders) {
      counts.ordersReturned += 1;
      const orderId = textOrNull(order?.id);
      if (orderId) {
        if (seenOrderIds.has(orderId)) {
          counts.duplicateOrderAppearances += 1;
        } else {
          seenOrderIds.add(orderId);
        }
      }
      await persistOrder(client, order, storedObject, fetchedAt);
    }
  });
  counts.distinctOrderIds = seenOrderIds.size;
}

try {
  let pageToken = null;
  const seenPageTokens = new Set();
  let paginationComplete = false;
  do {
    const query = {
      shop_cipher: shop.shop_cipher,
      page_size: 100,
      sort_field: sortField,
      sort_order: 'ASC',
    };
    if (pageToken) {
      query.page_token = pageToken;
    }
    const result = await client.request({
      endpoint: '/order/202309/orders/search',
      method: 'POST',
      query,
      body: requestFilterBody,
      runId,
      source: 'order.search',
    });
    await registerResponseManifest(result.storedObject);
    const data = result.payload.data ?? {};
    const orders = Array.isArray(data.orders) ? data.orders : [];
    const totalCount = integerOrNull(data.total_count);
    if (firstTotalCount === null) {
      firstTotalCount = totalCount;
    }
    lastTotalCount = totalCount;
    await persistPage({ orders, storedObject: result.storedObject });
    counts.pages += 1;
    lastObjectSha256 = result.storedObject.objectSha256;
    pageToken = data.next_page_token || null;
    if (pageToken) {
      if (seenPageTokens.has(pageToken)) {
        throw new Error('Order pagination returned a repeated page token');
      }
      seenPageTokens.add(pageToken);
    }
    console.log(
      JSON.stringify({
        page: counts.pages,
        received: orders.length,
        totalCount,
        hasNextPage: Boolean(pageToken),
      }),
    );
    if (counts.pages > 100_000) {
      throw new Error('Pagination safety limit reached');
    }
  } while (pageToken);
  paginationComplete = true;

  const countMatches = orderCursorCanAdvance({
    paginationComplete,
    firstTotalCount,
    lastTotalCount,
    returnedCount: counts.ordersReturned,
    distinctCount: counts.distinctOrderIds,
  });
  const finalStatus = countMatches ? 'succeeded' : 'partial';
  await withTransaction(async (client) => {
    if (countMatches) {
      await client.query(
        `INSERT INTO meta.collection_cursor
           (endpoint_key, shop_id, scope_key, cursor, watermark, last_success_at,
            last_response_sha256, consecutive_failures, updated_at)
         VALUES ('order.search.202309', $1, $2, $3::jsonb, $4, now(),
                 $5, 0, now())
         ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
           cursor = EXCLUDED.cursor,
           watermark = EXCLUDED.watermark,
           last_success_at = EXCLUDED.last_success_at,
           last_response_sha256 = EXCLUDED.last_response_sha256,
           consecutive_failures = 0,
           updated_at = now()`,
        [
          shop.shop_id,
          mode,
          JSON.stringify({
            complete: paginationComplete,
            boundaryEpoch,
            windowStartEpoch,
            lookbackSeconds,
            pages: counts.pages,
            apiTotalCount: firstTotalCount,
            distinctOrderIds: counts.distinctOrderIds,
          }),
          effectiveWatermark,
          lastObjectSha256,
        ],
      );
    }
    for (const [metricName, metricValue] of Object.entries(counts)) {
      await client.query(
        `INSERT INTO quality.run_metric
           (run_id, domain, metric_name, metric_value)
         VALUES ($1, 'order', $2, $3)`,
        [runId, metricName, metricValue],
      );
    }
  });
  await finishRun({
    runId,
    status: finalStatus,
    errorMessage: countMatches ? null : 'Pagination completeness check failed',
    metadata: {
      counts,
      mode,
      sortField,
      windowStartEpoch,
      upperBoundaryEpoch: boundaryEpoch,
      lookbackSeconds,
      firstTotalCount,
      lastTotalCount,
    },
  });
  console.log(
    JSON.stringify({
      ok: countMatches,
      status: finalStatus,
      runId,
      shopId: shop.shop_id,
      mode,
      sortField,
      windowStartEpoch,
      upperBoundaryEpoch: boundaryEpoch,
      lookbackSeconds,
      apiTotalCount: firstTotalCount,
      counts,
    }),
  );
  if (!countMatches) {
    process.exitCode = 1;
  }
} catch (error) {
  if (error.storedObject) {
    await registerResponseManifest(error.storedObject);
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO meta.collection_cursor
         (endpoint_key, shop_id, scope_key, consecutive_failures, updated_at)
       VALUES ('order.search.202309', $1, $2, 1, now())
       ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
         consecutive_failures = meta.collection_cursor.consecutive_failures + 1,
         updated_at = now()`,
      [shop.shop_id, mode],
    );
  });
  await finishRun({
    runId,
    status: counts.pages > 0 ? 'partial' : 'failed',
    errorMessage: String(error.message).slice(0, 500),
    metadata: {
      counts,
      mode,
      sortField,
      windowStartEpoch,
      upperBoundaryEpoch: boundaryEpoch,
      lookbackSeconds,
      firstTotalCount,
      lastTotalCount,
    },
  });
  console.log(
    JSON.stringify({
      ok: false,
      runId,
      counts,
      mode,
      sortField,
      windowStartEpoch,
      upperBoundaryEpoch: boundaryEpoch,
      lookbackSeconds,
      httpStatus: error.httpStatus ?? null,
      apiCode: error.apiCode ?? null,
      message: error.message,
      objectSha256: error.storedObject?.objectSha256 ?? null,
    }),
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
