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
  epochSecondsToDate,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const runId = crypto.randomUUID();
const command = 'collect/finance-statement-details';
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
const allowedArguments = args.every((argument) =>
  argument.startsWith('--limit=') || argument.startsWith('--shop-id='));
if (!allowedArguments) {
  throw new Error(`Unsupported collector arguments: ${args.join(', ')}`);
}
const limitArgument = args.find((argument) => argument.startsWith('--limit='));
const limit = limitArgument
  ? Number(limitArgument.slice('--limit='.length))
  : null;
if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
  throw new Error('--limit must be a positive integer');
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

const pendingResult = await pool.query(
  `WITH latest AS (
     SELECT DISTINCT ON (statement_id)
       statement_id, record_hash, statement_at, fetched_at
     FROM core.finance_statement_snapshot
     WHERE shop_id = $1
     ORDER BY statement_id, fetched_at DESC
   )
   SELECT latest.statement_id, latest.record_hash, latest.statement_at
   FROM latest
   LEFT JOIN meta.collection_cursor cursor
     ON cursor.endpoint_key = 'finance.statement_transactions'
    AND cursor.shop_id = $1
    AND cursor.scope_key = latest.statement_id
   WHERE cursor.scope_key IS NULL
      OR cursor.cursor->>'complete' IS DISTINCT FROM 'true'
      OR cursor.cursor->>'statement_record_hash'
         IS DISTINCT FROM latest.record_hash
   ORDER BY latest.statement_at DESC NULLS LAST, latest.statement_id
   ${limit === null ? '' : 'LIMIT $2'}`,
  limit === null ? [shop.shop_id] : [shop.shop_id, limit],
);
const statements = pendingResult.rows;

const counts = {
  statementsSelected: statements.length,
  statementsCompleted: 0,
  pages: 0,
  transactionsReturned: 0,
  transactionVersionsInserted: 0,
  totalVersionsInserted: 0,
  amountFieldsParsed: 0,
  qualityIssues: 0,
};
let activeStatementId = null;

await startRun({
  runId,
  region,
  command,
  metadata: {
    shopId: shop.shop_id,
    endpoint: '/finance/202501/statements/{statement_id}/statement_transactions',
    statementsSelected: statements.length,
    limit,
  },
});

async function addIssue(client, ruleCode, severity, details, tableName) {
  await client.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'finance', $2, $3, $4, $5, $6::jsonb)`,
    [
      runId,
      tableName,
      activeStatementId,
      ruleCode,
      severity,
      JSON.stringify(details),
    ],
  );
  counts.qualityIssues += 1;
}

async function parseAmount(
  client,
  tableName,
  field,
  rawValue,
  currency,
  recordKey = activeStatementId,
) {
  const parsed = moneyToMinor(rawValue, currency);
  if (parsed.issue) {
    await addIssue(
      client,
      'FINANCE_AMOUNT_INVALID',
      'error',
      {
        field,
        currency: currency ?? null,
        value: rawValue === null || rawValue === undefined
          ? null
          : String(rawValue),
        reason: parsed.issue,
        recordKey,
      },
      tableName,
    );
  } else if (parsed.value !== null) {
    counts.amountFieldsParsed += 1;
  }
  return parsed.value;
}

function timestampOrNull(value) {
  return epochSecondsToDate(value) ?? null;
}

async function persistTransaction(
  client,
  rawItem,
  currency,
  storedObject,
  fetchedAt,
) {
  const transactionId = textOrNull(rawItem?.id);
  if (!transactionId) {
    await addIssue(
      client,
      'FINANCE_STATEMENT_TRANSACTION_ID_MISSING',
      'error',
      {},
      'core.finance_statement_transaction_snapshot',
    );
    return null;
  }

  const payload = sanitizeFinancePayload(rawItem);
  const settlementAmount = await parseAmount(
    client,
    'core.finance_statement_transaction_snapshot',
    'settlement_amount',
    payload.settlement_amount,
    currency,
    transactionId,
  );
  const revenueAmount = await parseAmount(
    client,
    'core.finance_statement_transaction_snapshot',
    'revenue_amount',
    payload.revenue_amount,
    currency,
    transactionId,
  );
  const adjustmentAmount = await parseAmount(
    client,
    'core.finance_statement_transaction_snapshot',
    'adjustment_amount',
    payload.adjustment_amount,
    currency,
    transactionId,
  );
  const shippingCostAmount = await parseAmount(
    client,
    'core.finance_statement_transaction_snapshot',
    'shipping_cost_amount',
    payload.shipping_cost_amount,
    currency,
    transactionId,
  );
  const feeTaxAmount = await parseAmount(
    client,
    'core.finance_statement_transaction_snapshot',
    'fee_tax_amount',
    payload.fee_tax_amount,
    currency,
    transactionId,
  );
  const payloadHash = recordHash(payload);
  const result = await client.query(
    `INSERT INTO core.finance_statement_transaction_snapshot
       (shop_id, statement_id, transaction_id, record_hash,
        source_object_sha256, run_id, fetched_at, transaction_type,
        currency, order_id, adjustment_id, adjustment_order_id,
        order_created_at, settlement_amount_minor, revenue_amount_minor,
        adjustment_amount_minor, shipping_cost_amount_minor,
        fee_tax_amount_minor, payload)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19::jsonb)
     ON CONFLICT (shop_id, statement_id, transaction_id, record_hash)
     DO NOTHING
     RETURNING transaction_id`,
    [
      shop.shop_id,
      activeStatementId,
      transactionId,
      payloadHash,
      storedObject.objectSha256,
      runId,
      fetchedAt,
      textOrNull(payload.type),
      currency,
      textOrNull(payload.order_id),
      textOrNull(payload.adjustment_id),
      textOrNull(payload.adjustment_order_id),
      timestampOrNull(payload.order_create_time),
      settlementAmount,
      revenueAmount,
      adjustmentAmount,
      shippingCostAmount,
      feeTaxAmount,
      JSON.stringify(payload),
    ],
  );
  counts.transactionVersionsInserted += result.rowCount;
  counts.transactionsReturned += 1;
  return payloadHash;
}

let finished = false;
try {
  for (const statement of statements) {
    activeStatementId = statement.statement_id;
    let pageToken = null;
    const seenPageTokens = new Set();
    const seenTransactionIds = new Set();
    const transactionHashes = [];
    let firstHeader = null;
    let firstStoredObject = null;
    let firstFetchedAt = null;
    let firstTotalCount = null;
    let lastTotalCount = null;
    let statementPages = 0;

    do {
      const query = {
        shop_cipher: shop.shop_cipher,
        sort_field: 'order_create_time',
        sort_order: 'DESC',
      };
      if (pageToken) {
        query.page_token = pageToken;
      }
      const result = await client.request({
        endpoint: `/finance/202501/statements/${encodeURIComponent(activeStatementId)}/statement_transactions`,
        query,
        runId,
        source: 'finance.statement_transactions',
      });
      await registerResponseManifest(result.storedObject);
      const data = result.payload.data ?? {};
      const transactions = Array.isArray(data.transactions)
        ? data.transactions
        : [];
      const currency = normalizeCurrency(data.currency).currency;
      const fetchedAt = new Date(result.storedObject.fetchedAtUtc);
      if (firstHeader === null) {
        firstHeader = sanitizeFinancePayload({
          id: data.id,
          create_time: data.create_time,
          status: data.status,
          currency: data.currency,
          payable_amount: data.payable_amount,
          total_reserve_amount: data.total_reserve_amount,
          total_settlement_amount: data.total_settlement_amount,
          total_settlement_breakdown: data.total_settlement_breakdown,
          total_count: data.total_count,
        });
        firstStoredObject = result.storedObject;
        firstFetchedAt = fetchedAt;
        const parsedTotalCount = Number(data.total_count);
        firstTotalCount = Number.isSafeInteger(parsedTotalCount)
          ? parsedTotalCount
          : null;
      }
      const parsedLastTotalCount = Number(data.total_count);
      lastTotalCount = Number.isSafeInteger(parsedLastTotalCount)
        ? parsedLastTotalCount
        : null;

      await withTransaction(async (databaseClient) => {
        for (const transaction of transactions) {
          const transactionId = textOrNull(transaction?.id);
          if (transactionId) {
            if (seenTransactionIds.has(transactionId)) {
              await addIssue(
                databaseClient,
                'FINANCE_STATEMENT_TRANSACTION_REPEATED',
                'warning',
                { transactionId },
                'core.finance_statement_transaction_snapshot',
              );
            }
            seenTransactionIds.add(transactionId);
          }
          const hash = await persistTransaction(
            databaseClient,
            transaction,
            currency,
            result.storedObject,
            fetchedAt,
          );
          if (hash) {
            transactionHashes.push(hash);
          }
        }
      });

      statementPages += 1;
      counts.pages += 1;
      pageToken = data.next_page_token || null;
      if (pageToken) {
        if (seenPageTokens.has(pageToken)) {
          throw new Error('Statement detail pagination returned a repeated token');
        }
        seenPageTokens.add(pageToken);
      }
      if (statementPages > 10_000) {
        throw new Error('Statement detail pagination safety limit reached');
      }
    } while (pageToken);

    const countMatches =
      firstTotalCount !== null &&
      lastTotalCount === firstTotalCount &&
      seenTransactionIds.size === firstTotalCount;
    if (!countMatches) {
      throw new Error(
        `Statement ${activeStatementId} detail completeness check failed`,
      );
    }

    const currency = normalizeCurrency(firstHeader.currency).currency;
    const breakdown = firstHeader.total_settlement_breakdown ?? {};
    const aggregate = {
      ...firstHeader,
      transaction_hashes: [...transactionHashes].sort(),
    };
    const aggregateHash = recordHash(aggregate);
    await withTransaction(async (databaseClient) => {
      const payableAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'payable_amount',
        firstHeader.payable_amount,
        currency,
      );
      const reserveAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_reserve_amount',
        firstHeader.total_reserve_amount,
        currency,
      );
      const settlementAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_settlement_amount',
        firstHeader.total_settlement_amount,
        currency,
      );
      const revenueAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_settlement_breakdown.total_revenue_amount',
        breakdown.total_revenue_amount,
        currency,
      );
      const shippingAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_settlement_breakdown.total_shipping_cost_amount',
        breakdown.total_shipping_cost_amount,
        currency,
      );
      const feeTaxAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_settlement_breakdown.total_fee_tax_amount',
        breakdown.total_fee_tax_amount,
        currency,
      );
      const adjustmentAmount = await parseAmount(
        databaseClient,
        'core.finance_statement_total_snapshot',
        'total_settlement_breakdown.total_adjustment_amount',
        breakdown.total_adjustment_amount,
        currency,
      );
      const insertResult = await databaseClient.query(
        `INSERT INTO core.finance_statement_total_snapshot
           (shop_id, statement_id, record_hash, source_object_sha256, run_id,
            fetched_at, statement_created_at, status, currency,
            payable_amount_minor, total_reserve_amount_minor,
            total_settlement_amount_minor, total_revenue_amount_minor,
            total_shipping_cost_amount_minor, total_fee_tax_amount_minor,
            total_adjustment_amount_minor, transaction_count, page_count,
            payload)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
            $15, $16, $17, $18, $19::jsonb)
         ON CONFLICT (shop_id, statement_id, record_hash) DO NOTHING
         RETURNING statement_id`,
        [
          shop.shop_id,
          activeStatementId,
          aggregateHash,
          firstStoredObject.objectSha256,
          runId,
          firstFetchedAt,
          timestampOrNull(firstHeader.create_time),
          textOrNull(firstHeader.status),
          currency,
          payableAmount,
          reserveAmount,
          settlementAmount,
          revenueAmount,
          shippingAmount,
          feeTaxAmount,
          adjustmentAmount,
          seenTransactionIds.size,
          statementPages,
          JSON.stringify(firstHeader),
        ],
      );
      counts.totalVersionsInserted += insertResult.rowCount;
      await databaseClient.query(
        `INSERT INTO meta.collection_cursor
           (endpoint_key, shop_id, scope_key, cursor, watermark,
            last_success_at, last_response_sha256, consecutive_failures,
            updated_at)
         VALUES
           ('finance.statement_transactions', $1, $2, $3::jsonb,
            $4, now(), $5, 0, now())
         ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
           cursor = EXCLUDED.cursor,
           watermark = EXCLUDED.watermark,
           last_success_at = EXCLUDED.last_success_at,
           last_response_sha256 = EXCLUDED.last_response_sha256,
           consecutive_failures = 0,
           updated_at = now()`,
        [
          shop.shop_id,
          activeStatementId,
          JSON.stringify({
            complete: true,
            statement_record_hash: statement.record_hash,
            aggregate_hash: aggregateHash,
            transaction_hashes: [...transactionHashes].sort(),
            transaction_count: seenTransactionIds.size,
            page_count: statementPages,
          }),
          timestampOrNull(firstHeader.create_time),
          firstStoredObject.objectSha256,
        ],
      );
    });
    counts.statementsCompleted += 1;
    if (
      counts.statementsCompleted === 1 ||
      counts.statementsCompleted % 25 === 0 ||
      counts.statementsCompleted === statements.length
    ) {
      console.log(JSON.stringify({
        completed: counts.statementsCompleted,
        selected: counts.statementsSelected,
        transactions: counts.transactionsReturned,
      }));
    }
  }

  await withTransaction(async (databaseClient) => {
    for (const [metricName, metricValue] of Object.entries(counts)) {
      await databaseClient.query(
        `INSERT INTO quality.run_metric
           (run_id, domain, metric_name, metric_value)
         VALUES ($1, 'finance', $2, $3)`,
        [runId, `statementDetails.${metricName}`, metricValue],
      );
    }
  });
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: { counts, lastStatementId: activeStatementId },
  });
  finished = true;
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
  if (activeStatementId) {
    await pool.query(
      `INSERT INTO meta.collection_cursor
         (endpoint_key, shop_id, scope_key, consecutive_failures, updated_at)
       VALUES ('finance.statement_transactions', $1, $2, 1, now())
       ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
         consecutive_failures =
           meta.collection_cursor.consecutive_failures + 1,
         updated_at = now()`,
      [shop.shop_id, activeStatementId],
    );
  }
  await finishRun({
    runId,
    status: counts.statementsCompleted > 0 ? 'partial' : 'failed',
    errorMessage: String(error.message).slice(0, 500),
    metadata: { counts, lastStatementId: activeStatementId },
  });
  console.log(JSON.stringify({
    ok: false,
    runId,
    counts,
    statementId: activeStatementId,
    httpStatus: error.httpStatus ?? null,
    apiCode: error.apiCode ?? null,
    message: error.message,
  }));
  process.exitCode = 1;
} finally {
  if (!finished) {
    activeStatementId = null;
  }
  await closePool();
}
