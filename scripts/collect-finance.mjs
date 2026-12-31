import crypto from 'node:crypto';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import { sanitizeFinancePayload } from '../lib/finance-transform.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { moneyToMinor, normalizeCurrency } from '../lib/money.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  decimalOrNull,
  epochSecondsToDate,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const runId = crypto.randomUUID();
const command = 'collect/finance';
const args = process.argv.slice(2);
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
const unknownArguments = args.filter((arg) => !arg.startsWith('--shop-id='));
if (unknownArguments.length) {
  throw new Error(`Unsupported collector arguments: ${unknownArguments.join(', ')}`);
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

const counts = {
  statements: {
    pages: 0,
    returned: 0,
    inserted: 0,
    amountFieldsParsed: 0,
    qualityIssues: 0,
  },
  transactions: {
    pages: 0,
    returned: 0,
    inserted: 0,
    amountFieldsParsed: 0,
    qualityIssues: 0,
  },
  unsettled: {
    pages: 0,
    returned: 0,
    inserted: 0,
    amountFieldsParsed: 0,
    qualityIssues: 0,
  },
  payments: {
    pages: 0,
    returned: 0,
    inserted: 0,
    amountFieldsParsed: 0,
    qualityIssues: 0,
  },
};
let currentEndpointKey = null;
let lastObjectSha256 = null;

await startRun({
  runId,
  region,
  command,
  metadata: {
    shopId: shop.shop_id,
    endpoints: [
      '/finance/202309/statements',
      '/finance/202309/withdrawals',
      '/finance/202507/orders/unsettled',
      '/finance/202605/payments',
    ],
  },
});

async function addIssue(client, recordKey, ruleCode, severity, details, tableName) {
  await client.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'finance', $2, $3, $4, $5, $6::jsonb)`,
    [
      runId,
      tableName,
      recordKey,
      ruleCode,
      severity,
      JSON.stringify(details),
    ],
  );
  counts[currentEndpointKey].qualityIssues += 1;
}

async function parseAmount(
  client,
  tableName,
  recordKey,
  field,
  rawValue,
  currency,
) {
  const parsed = moneyToMinor(rawValue, currency);
  if (parsed.issue) {
    await addIssue(
      client,
      recordKey,
      'FINANCE_AMOUNT_INVALID',
      'error',
      {
        field,
        currency: currency ?? null,
        value: rawValue === null || rawValue === undefined
          ? null
          : String(rawValue),
        reason: parsed.issue,
      },
      tableName,
    );
  } else if (parsed.value !== null) {
    counts[currentEndpointKey].amountFieldsParsed += 1;
  }
  return parsed.value;
}

function timestampOrNull(value) {
  return epochSecondsToDate(value) ?? null;
}

function moneyObjectParts(rawValue) {
  const object = rawValue && typeof rawValue === 'object' ? rawValue : {};
  const currencyResult = normalizeCurrency(object.currency);
  return {
    currency: currencyResult.currency,
    value: object.value,
  };
}

async function persistStatement(client, rawItem, storedObject, fetchedAt) {
  const statementId = textOrNull(rawItem?.id);
  if (!statementId) {
    await addIssue(
      client,
      null,
      'FINANCE_STATEMENT_ID_MISSING',
      'error',
      {},
      'core.finance_statement_snapshot',
    );
    return;
  }

  const payload = sanitizeFinancePayload(rawItem);
  const currency = normalizeCurrency(payload.currency).currency;
  const settlementAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'settlement_amount',
    payload.settlement_amount,
    currency,
  );
  const revenueAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'revenue_amount',
    payload.revenue_amount,
    currency,
  );
  const feeAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'fee_amount',
    payload.fee_amount,
    currency,
  );
  const adjustmentAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'adjustment_amount',
    payload.adjustment_amount,
    currency,
  );
  const netSalesAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'net_sales_amount',
    payload.net_sales_amount,
    currency,
  );
  const shippingCostAmount = await parseAmount(
    client,
    'core.finance_statement_snapshot',
    statementId,
    'shipping_cost_amount',
    payload.shipping_cost_amount,
    currency,
  );
  const result = await client.query(
    `INSERT INTO core.finance_statement_snapshot
       (shop_id, statement_id, record_hash, source_object_sha256, run_id,
        fetched_at, statement_at, payment_at, payment_id, payment_status,
        currency, settlement_amount_minor, revenue_amount_minor,
        fee_amount_minor, adjustment_amount_minor, net_sales_amount_minor,
        shipping_cost_amount_minor, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18::jsonb)
     ON CONFLICT (shop_id, statement_id, record_hash) DO NOTHING
     RETURNING statement_id`,
    [
      shop.shop_id,
      statementId,
      recordHash(payload),
      storedObject.objectSha256,
      runId,
      fetchedAt,
      timestampOrNull(payload.statement_time),
      timestampOrNull(payload.payment_time),
      textOrNull(payload.payment_id),
      textOrNull(payload.payment_status),
      currency,
      settlementAmount,
      revenueAmount,
      feeAmount,
      adjustmentAmount,
      netSalesAmount,
      shippingCostAmount,
      JSON.stringify(payload),
    ],
  );
  counts[currentEndpointKey].inserted += result.rowCount;
}

async function persistTransaction(client, rawItem, storedObject, fetchedAt) {
  const transactionId = textOrNull(rawItem?.id);
  if (!transactionId) {
    await addIssue(
      client,
      null,
      'FINANCE_TRANSACTION_ID_MISSING',
      'error',
      {},
      'core.finance_transaction_snapshot',
    );
    return;
  }

  const payload = sanitizeFinancePayload(rawItem);
  const currency = normalizeCurrency(payload.currency).currency;
  const amount = await parseAmount(
    client,
    'core.finance_transaction_snapshot',
    transactionId,
    'amount',
    payload.amount,
    currency,
  );
  const result = await client.query(
    `INSERT INTO core.finance_transaction_snapshot
       (shop_id, transaction_id, record_hash, source_object_sha256, run_id,
        fetched_at, transaction_type, status, currency, amount_minor,
        occurred_at, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
     ON CONFLICT (shop_id, transaction_id, record_hash) DO NOTHING
     RETURNING transaction_id`,
    [
      shop.shop_id,
      transactionId,
      recordHash(payload),
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.type),
      textOrNull(payload.status),
      currency,
      amount,
      timestampOrNull(payload.create_time),
      JSON.stringify(payload),
    ],
  );
  counts[currentEndpointKey].inserted += result.rowCount;
}

async function persistUnsettled(client, rawItem, storedObject, fetchedAt) {
  const transactionId = textOrNull(rawItem?.id);
  if (!transactionId) {
    await addIssue(
      client,
      null,
      'FINANCE_UNSETTLED_ID_MISSING',
      'error',
      {},
      'core.finance_unsettled_transaction_snapshot',
    );
    return;
  }

  const payload = sanitizeFinancePayload(rawItem);
  const currency = normalizeCurrency(payload.currency).currency;
  const estimatedSettlement = await parseAmount(
    client,
    'core.finance_unsettled_transaction_snapshot',
    transactionId,
    'est_settlement_amount',
    payload.est_settlement_amount,
    currency,
  );
  const estimatedRevenue = await parseAmount(
    client,
    'core.finance_unsettled_transaction_snapshot',
    transactionId,
    'est_revenue_amount',
    payload.est_revenue_amount,
    currency,
  );
  const estimatedAdjustment = await parseAmount(
    client,
    'core.finance_unsettled_transaction_snapshot',
    transactionId,
    'est_adjustment_amount',
    payload.est_adjustment_amount,
    currency,
  );
  const estimatedFeeTax = await parseAmount(
    client,
    'core.finance_unsettled_transaction_snapshot',
    transactionId,
    'est_fee_tax_amount',
    payload.est_fee_tax_amount,
    currency,
  );
  const estimatedShipping = await parseAmount(
    client,
    'core.finance_unsettled_transaction_snapshot',
    transactionId,
    'est_shipping_cost_amount',
    payload.est_shipping_cost_amount,
    currency,
  );
  const estimatedSettlementSource = textOrNull(payload.estimated_settlement);
  const estimatedSettlementAt = timestampOrNull(payload.estimated_settlement);
  const result = await client.query(
    `INSERT INTO core.finance_unsettled_transaction_snapshot
       (shop_id, transaction_id, record_hash, source_object_sha256, run_id,
        fetched_at, transaction_type, status, currency, order_id,
        adjustment_id, adjustment_order_id, order_created_at,
        order_delivered_at, estimated_settlement_source,
        estimated_settlement_at, unsettled_reason,
        estimated_settlement_amount_minor, estimated_revenue_amount_minor,
        estimated_adjustment_amount_minor, estimated_fee_tax_amount_minor,
        estimated_shipping_cost_amount_minor, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb)
     ON CONFLICT (shop_id, transaction_id, record_hash) DO NOTHING
     RETURNING transaction_id`,
    [
      shop.shop_id,
      transactionId,
      recordHash(payload),
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.type),
      textOrNull(payload.status),
      currency,
      textOrNull(payload.order_id),
      textOrNull(payload.adjustment_id),
      textOrNull(payload.adjustment_order_id),
      timestampOrNull(payload.order_create_time),
      timestampOrNull(payload.order_delivery_time),
      estimatedSettlementSource,
      estimatedSettlementAt,
      textOrNull(payload.unsettled_reason),
      estimatedSettlement,
      estimatedRevenue,
      estimatedAdjustment,
      estimatedFeeTax,
      estimatedShipping,
      JSON.stringify(payload),
    ],
  );
  counts[currentEndpointKey].inserted += result.rowCount;
}

async function persistPayment(client, rawItem, storedObject, fetchedAt) {
  const paymentId = textOrNull(rawItem?.id);
  if (!paymentId) {
    await addIssue(
      client,
      null,
      'FINANCE_PAYMENT_ID_MISSING',
      'error',
      {},
      'core.finance_payment_snapshot',
    );
    return;
  }

  const payload = sanitizeFinancePayload(rawItem);
  const payment = moneyObjectParts(payload.amount);
  const settlement = moneyObjectParts(payload.settlement_amount);
  const original = moneyObjectParts(payload.payment_amount_before_exchange);
  const paymentAmount = await parseAmount(
    client,
    'core.finance_payment_snapshot',
    paymentId,
    'amount.value',
    payment.value,
    payment.currency,
  );
  const settlementAmount = await parseAmount(
    client,
    'core.finance_payment_snapshot',
    paymentId,
    'settlement_amount.value',
    settlement.value,
    settlement.currency,
  );
  const originalPaymentAmount = await parseAmount(
    client,
    'core.finance_payment_snapshot',
    paymentId,
    'payment_amount_before_exchange.value',
    original.value,
    original.currency,
  );
  const result = await client.query(
    `INSERT INTO core.finance_payment_snapshot
       (shop_id, payment_id, record_hash, source_object_sha256, run_id,
        fetched_at, status, created_at_source, paid_at, payment_currency,
        payment_amount_minor, settlement_currency, settlement_amount_minor,
        original_payment_currency, original_payment_amount_minor,
        exchange_rate, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17::jsonb)
     ON CONFLICT (shop_id, payment_id, record_hash) DO NOTHING
     RETURNING payment_id`,
    [
      shop.shop_id,
      paymentId,
      recordHash(payload),
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.status),
      timestampOrNull(payload.create_time),
      timestampOrNull(payload.paid_time),
      payment.currency,
      paymentAmount,
      settlement.currency,
      settlementAmount,
      original.currency,
      originalPaymentAmount,
      decimalOrNull(payload.exchange_rate),
      JSON.stringify(payload),
    ],
  );
  counts[currentEndpointKey].inserted += result.rowCount;
}

const collections = [
  {
    key: 'statements',
    endpoint: '/finance/202309/statements',
    source: 'finance.statements',
    responseKey: 'statements',
    query: {
      sort_field: 'statement_time',
      sort_order: 'DESC',
    },
    persist: persistStatement,
  },
  {
    key: 'transactions',
    endpoint: '/finance/202309/withdrawals',
    source: 'finance.transactions',
    responseKey: 'withdrawals',
    query: {
      types: 'WITHDRAW,SETTLE,TRANSFER,REVERSE,PAYMENT,REFUND,POLICY_VIOLATION_DEDUCTION,REWARD',
    },
    persist: persistTransaction,
  },
  {
    key: 'unsettled',
    endpoint: '/finance/202507/orders/unsettled',
    source: 'finance.unsettled',
    responseKey: 'transactions',
    query: {
      sort_field: 'order_create_time',
      sort_order: 'DESC',
    },
    persist: persistUnsettled,
  },
  {
    key: 'payments',
    endpoint: '/finance/202605/payments',
    source: 'finance.payments',
    responseKey: 'payments',
    query: {
      sort_field: 'create_time',
      sort_order: 'DESC',
    },
    persist: persistPayment,
  },
];

const endpointResults = [];
let completedCollections = 0;

try {
  for (const config of collections) {
    currentEndpointKey = config.key;
    let pageToken = null;
    const seenPageTokens = new Set();
    let firstTotalCount = null;
    let lastTotalCount = null;
    do {
      const query = {
        shop_cipher: shop.shop_cipher,
        page_size: 100,
        ...config.query,
      };
      if (pageToken) {
        query.page_token = pageToken;
      }
      const result = await client.request({
        endpoint: config.endpoint,
        query,
        runId,
        source: config.source,
      });
      await registerResponseManifest(result.storedObject);
      const data = result.payload.data ?? {};
      const rows = Array.isArray(data[config.responseKey])
        ? data[config.responseKey]
        : [];
      const totalCount = Number.isSafeInteger(Number(data.total_count))
        ? Number(data.total_count)
        : null;
      if (firstTotalCount === null) {
        firstTotalCount = totalCount;
      }
      lastTotalCount = totalCount;
      const fetchedAt = new Date(result.storedObject.fetchedAtUtc);
      await withTransaction(async (databaseClient) => {
        for (const row of rows) {
          await config.persist(
            databaseClient,
            row,
            result.storedObject,
            fetchedAt,
          );
        }
      });
      counts[config.key].pages += 1;
      counts[config.key].returned += rows.length;
      lastObjectSha256 = result.storedObject.objectSha256;
      pageToken = data.next_page_token || null;
      if (pageToken) {
        if (seenPageTokens.has(pageToken)) {
          throw new Error(`${config.key} pagination returned a repeated token`);
        }
        seenPageTokens.add(pageToken);
      }
      if (counts[config.key].pages > 100_000) {
        throw new Error(`${config.key} pagination safety limit reached`);
      }
    } while (pageToken);

    const countMatches =
      firstTotalCount === null ||
      (counts[config.key].returned === firstTotalCount &&
        firstTotalCount === lastTotalCount);
    endpointResults.push({
      key: config.key,
      endpoint: config.endpoint,
      countMatches,
      firstTotalCount,
      lastTotalCount,
    });
    if (!countMatches) {
      throw new Error(`${config.key} pagination completeness check failed`);
    }
    completedCollections += 1;
    console.log(JSON.stringify({
      endpoint: config.key,
      pages: counts[config.key].pages,
      returned: counts[config.key].returned,
      inserted: counts[config.key].inserted,
      totalCount: firstTotalCount,
    }));
  }

  await withTransaction(async (databaseClient) => {
    for (const [metricName, metricValue] of Object.entries(counts)) {
      await databaseClient.query(
        `INSERT INTO quality.run_metric
           (run_id, domain, metric_name, metric_value)
         VALUES ($1, 'finance', $2, $3)`,
        [runId, `${metricName}.pages`, metricValue.pages],
      );
      for (const subMetric of [
        'returned',
        'inserted',
        'amountFieldsParsed',
        'qualityIssues',
      ]) {
        await databaseClient.query(
          `INSERT INTO quality.run_metric
             (run_id, domain, metric_name, metric_value)
           VALUES ($1, 'finance', $2, $3)`,
          [runId, `${metricName}.${subMetric}`, metricValue[subMetric]],
        );
      }
    }
  });
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: {
      counts,
      endpointResults,
      lastObjectSha256,
    },
  });
  console.log(JSON.stringify({
    ok: true,
    runId,
    shopId: shop.shop_id,
    counts,
  }));
} catch (error) {
  if (error.storedObject) {
    await registerResponseManifest(error.storedObject);
  }
  await finishRun({
    runId,
    status: completedCollections > 0 ? 'partial' : 'failed',
    errorMessage: String(error.message).slice(0, 500),
    metadata: {
      counts,
      endpointResults,
      lastObjectSha256,
    },
  });
  console.log(JSON.stringify({
    ok: false,
    runId,
    completedCollections,
    counts,
    httpStatus: error.httpStatus ?? null,
    apiCode: error.apiCode ?? null,
    message: error.message,
  }));
  process.exitCode = 1;
} finally {
  await closePool();
}
