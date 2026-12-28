import { moneyToMinor } from '../lib/money.mjs';
import { recordHash } from '../lib/transform.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
const sensitiveFinanceKey =
  /(bank.?account|account.?number|iban|swift.?code|access.?token|app.?secret|password)/i;
let rowsScanned = 0;
let amountsChecked = 0;
let amountMismatches = 0;
let sourceParseIssues = 0;
let sensitiveKeyOccurrences = 0;
let rowsWithSensitiveKeys = 0;
const examples = [];

function addExample(example) {
  if (examples.length < 12) {
    examples.push(example);
  }
}

function scanSensitiveKeys(value) {
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + scanSensitiveKeys(item), 0);
  }
  if (value && typeof value === 'object') {
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (sensitiveFinanceKey.test(key)) {
        count += 1;
      }
      count += scanSensitiveKeys(item);
    }
    return count;
  }
  return 0;
}

function valueAt(object, dottedPath) {
  return dottedPath.split('.').reduce(
    (value, key) => (value && typeof value === 'object' ? value[key] : undefined),
    object,
  );
}

function auditRows(table, rows, amountSpecs, keyAccessor) {
  for (const row of rows) {
    rowsScanned += 1;
    const sensitiveCount = scanSensitiveKeys(row.payload);
    if (sensitiveCount > 0) {
      rowsWithSensitiveKeys += 1;
      sensitiveKeyOccurrences += sensitiveCount;
      addExample({
        table,
        key: keyAccessor(row),
        issue: 'sensitive_key_in_structured_payload',
        count: sensitiveCount,
      });
    }

    for (const specification of amountSpecs) {
      amountsChecked += 1;
      const rawValue = specification.raw(row);
      const currency = String(specification.currency(row) ?? '').trim();
      const parsed = moneyToMinor(rawValue, currency);
      const actual = row[specification.column] === null
        ? null
        : String(row[specification.column]);
      if (parsed.issue) {
        sourceParseIssues += 1;
        addExample({
          table,
          key: keyAccessor(row),
          field: specification.field,
          issue: parsed.issue,
        });
      }
      if (String(parsed.value) !== String(actual)) {
        amountMismatches += 1;
        addExample({
          table,
          key: keyAccessor(row),
          field: specification.field,
          column: specification.column,
          expectedType: parsed.value === null ? 'null' : typeof parsed.value,
          actualType: actual === null ? 'null' : typeof actual,
        });
      }
    }
  }
}

function directSpecs(fields) {
  return fields.map(([field, column]) => ({
    field,
    column,
    raw: (row) => row.payload?.[field],
    currency: (row) => row.currency,
  }));
}

const statementRows = await pool.query(
  `SELECT statement_id, currency, payload,
          settlement_amount_minor, revenue_amount_minor, fee_amount_minor,
          adjustment_amount_minor, net_sales_amount_minor,
          shipping_cost_amount_minor
   FROM core.finance_statement_snapshot`,
);
auditRows(
  'core.finance_statement_snapshot',
  statementRows.rows,
  directSpecs([
    ['settlement_amount', 'settlement_amount_minor'],
    ['revenue_amount', 'revenue_amount_minor'],
    ['fee_amount', 'fee_amount_minor'],
    ['adjustment_amount', 'adjustment_amount_minor'],
    ['net_sales_amount', 'net_sales_amount_minor'],
    ['shipping_cost_amount', 'shipping_cost_amount_minor'],
  ]),
  (row) => ({ statementId: row.statement_id }),
);

const transactionRows = await pool.query(
  `SELECT transaction_id, currency, payload, amount_minor
   FROM core.finance_transaction_snapshot`,
);
auditRows(
  'core.finance_transaction_snapshot',
  transactionRows.rows,
  directSpecs([['amount', 'amount_minor']]),
  (row) => ({ transactionId: row.transaction_id }),
);

const unsettledRows = await pool.query(
  `SELECT transaction_id, currency, payload,
          estimated_settlement_amount_minor, estimated_revenue_amount_minor,
          estimated_adjustment_amount_minor,
          estimated_fee_tax_amount_minor,
          estimated_shipping_cost_amount_minor
   FROM core.finance_unsettled_transaction_snapshot`,
);
auditRows(
  'core.finance_unsettled_transaction_snapshot',
  unsettledRows.rows,
  directSpecs([
    ['est_settlement_amount', 'estimated_settlement_amount_minor'],
    ['est_revenue_amount', 'estimated_revenue_amount_minor'],
    ['est_adjustment_amount', 'estimated_adjustment_amount_minor'],
    ['est_fee_tax_amount', 'estimated_fee_tax_amount_minor'],
    ['est_shipping_cost_amount', 'estimated_shipping_cost_amount_minor'],
  ]),
  (row) => ({ transactionId: row.transaction_id }),
);

const paymentRows = await pool.query(
  `SELECT payment_id, payload, payment_currency, payment_amount_minor,
          settlement_currency, settlement_amount_minor,
          original_payment_currency, original_payment_amount_minor
   FROM core.finance_payment_snapshot`,
);
auditRows(
  'core.finance_payment_snapshot',
  paymentRows.rows,
  [
    ['amount', 'payment_amount_minor', 'payment_currency'],
    ['settlement_amount', 'settlement_amount_minor', 'settlement_currency'],
    [
      'payment_amount_before_exchange',
      'original_payment_amount_minor',
      'original_payment_currency',
    ],
  ].map(([field, column, currencyColumn]) => ({
    field,
    column,
    raw: (row) => row.payload?.[field]?.value,
    currency: (row) => row[currencyColumn],
  })),
  (row) => ({ paymentId: row.payment_id }),
);

const totalRows = await pool.query(
  `SELECT statement_id, currency, payload, payable_amount_minor,
          total_reserve_amount_minor, total_settlement_amount_minor,
          total_revenue_amount_minor, total_shipping_cost_amount_minor,
          total_fee_tax_amount_minor, total_adjustment_amount_minor
   FROM core.finance_statement_total_snapshot`,
);
auditRows(
  'core.finance_statement_total_snapshot',
  totalRows.rows,
  [
    ['payable_amount', 'payable_amount_minor'],
    ['total_reserve_amount', 'total_reserve_amount_minor'],
    ['total_settlement_amount', 'total_settlement_amount_minor'],
    [
      'total_settlement_breakdown.total_revenue_amount',
      'total_revenue_amount_minor',
    ],
    [
      'total_settlement_breakdown.total_shipping_cost_amount',
      'total_shipping_cost_amount_minor',
    ],
    [
      'total_settlement_breakdown.total_fee_tax_amount',
      'total_fee_tax_amount_minor',
    ],
    [
      'total_settlement_breakdown.total_adjustment_amount',
      'total_adjustment_amount_minor',
    ],
  ].map(([field, column]) => ({
    field,
    column,
    raw: (row) => valueAt(row.payload, field),
    currency: (row) => row.currency,
  })),
  (row) => ({ statementId: row.statement_id }),
);

const detailRows = await pool.query(
  `SELECT statement_id, transaction_id, currency, payload,
          settlement_amount_minor, revenue_amount_minor,
          adjustment_amount_minor, shipping_cost_amount_minor,
          fee_tax_amount_minor
   FROM core.finance_statement_transaction_snapshot`,
);
auditRows(
  'core.finance_statement_transaction_snapshot',
  detailRows.rows,
  directSpecs([
    ['settlement_amount', 'settlement_amount_minor'],
    ['revenue_amount', 'revenue_amount_minor'],
    ['adjustment_amount', 'adjustment_amount_minor'],
    ['shipping_cost_amount', 'shipping_cost_amount_minor'],
    ['fee_tax_amount', 'fee_tax_amount_minor'],
  ]),
  (row) => ({
    statementId: row.statement_id,
    transactionId: row.transaction_id,
  }),
);

const completeness = await pool.query(
  `WITH statements AS (
     SELECT DISTINCT shop_id, statement_id
     FROM core.finance_statement_snapshot
   ),
   latest_totals AS (
     SELECT DISTINCT ON (shop_id, statement_id)
            shop_id, statement_id, record_hash, run_id,
            transaction_count, fetched_at, payload
     FROM core.finance_statement_total_snapshot
     ORDER BY shop_id, statement_id, fetched_at DESC, created_at DESC
   ),
   detail_counts AS (
     SELECT shop_id, statement_id,
            count(DISTINCT transaction_id)::int AS transaction_count
     FROM core.finance_statement_transaction_snapshot
     GROUP BY shop_id, statement_id
   ),
   completed AS (
     SELECT shop_id, scope_key AS statement_id,
            cursor->>'complete' = 'true' AS complete,
            cursor->>'aggregate_hash' AS aggregate_hash,
            (cursor->>'transaction_count')::int AS transaction_count
     FROM meta.collection_cursor
     WHERE endpoint_key = 'finance.statement_transactions'
   )
   SELECT
     (SELECT count(*)::int FROM statements) AS statements,
     count(t.statement_id)::int AS statements_with_completed_details,
     count(t.statement_id) FILTER (
       WHERE c.complete IS DISTINCT FROM true
          OR c.transaction_count IS DISTINCT FROM d.transaction_count
          OR t.transaction_count IS DISTINCT FROM d.transaction_count
          OR (t.payload->>'total_count')::int IS DISTINCT FROM d.transaction_count
     )::int AS incomplete_or_count_mismatch,
     count(t.statement_id) FILTER (
       WHERE c.aggregate_hash IS DISTINCT FROM t.record_hash
     )::int AS aggregate_hash_mismatch
   FROM statements s
   LEFT JOIN latest_totals t USING (shop_id, statement_id)
   LEFT JOIN detail_counts d USING (shop_id, statement_id)
   LEFT JOIN completed c USING (shop_id, statement_id)`,
);

const totals = await pool.query(
  `SELECT
     (SELECT count(*)::int FROM core.finance_statement_snapshot) AS statement_versions,
     (SELECT count(DISTINCT statement_id)::int FROM core.finance_statement_snapshot) AS distinct_statements,
     (SELECT count(*)::int FROM core.finance_transaction_snapshot) AS transaction_versions,
     (SELECT count(DISTINCT transaction_id)::int FROM core.finance_transaction_snapshot) AS distinct_transactions,
     (SELECT count(*)::int FROM core.finance_unsettled_transaction_snapshot) AS unsettled_versions,
     (SELECT count(DISTINCT transaction_id)::int FROM core.finance_unsettled_transaction_snapshot) AS distinct_unsettled_transactions,
     (SELECT count(*)::int FROM core.finance_payment_snapshot) AS payment_versions,
     (SELECT count(DISTINCT payment_id)::int FROM core.finance_payment_snapshot) AS distinct_payments,
     (SELECT count(*)::int FROM core.finance_statement_total_snapshot) AS statement_detail_total_versions,
     (SELECT count(DISTINCT statement_id)::int FROM core.finance_statement_total_snapshot) AS completed_statements,
     (SELECT count(*)::int FROM core.finance_statement_transaction_snapshot) AS statement_transaction_versions,
     (SELECT count(DISTINCT (statement_id, transaction_id))::int FROM core.finance_statement_transaction_snapshot) AS distinct_statement_transactions,
     (SELECT count(*)::int
        FROM quality.issue
       WHERE domain = 'finance' AND resolved_at IS NULL) AS open_finance_issues`,
);

const hashRows = await pool.query(
  `WITH latest_totals AS (
     SELECT DISTINCT ON (shop_id, statement_id)
            shop_id, statement_id, record_hash, transaction_count, payload
     FROM core.finance_statement_total_snapshot
     ORDER BY shop_id, statement_id, fetched_at DESC, created_at DESC
   ),
   detail_hashes AS (
     SELECT shop_id, statement_id,
            array_agg(DISTINCT record_hash ORDER BY record_hash) AS stored_hashes
     FROM core.finance_statement_transaction_snapshot
     GROUP BY shop_id, statement_id
   )
   SELECT t.shop_id, t.statement_id, t.record_hash, t.transaction_count, t.payload,
          c.cursor->>'aggregate_hash' AS cursor_hash,
          c.cursor->'transaction_hashes' AS cursor_transaction_hashes,
          coalesce(d.stored_hashes, ARRAY[]::text[]) AS stored_hashes
   FROM latest_totals t
   LEFT JOIN detail_hashes d
     ON d.shop_id = t.shop_id
    AND d.statement_id = t.statement_id
   LEFT JOIN meta.collection_cursor c
     ON c.endpoint_key = 'finance.statement_transactions'
    AND c.shop_id = t.shop_id
    AND c.scope_key = t.statement_id`,
);
let aggregateHashMismatches = 0;
for (const row of hashRows.rows) {
  const cursorHashes = Array.isArray(row.cursor_transaction_hashes)
    ? row.cursor_transaction_hashes
    : null;
  const transactionHashes = cursorHashes ?? row.stored_hashes;
  const storedHashes = new Set(row.stored_hashes);
  const cursorHashSetValid =
    cursorHashes === null ||
    (
      cursorHashes.length === row.transaction_count &&
      cursorHashes.every((hash) => storedHashes.has(hash))
    );
  const recomputed = recordHash({
    ...row.payload,
    transaction_hashes: transactionHashes,
  });
  if (
    recomputed !== row.record_hash ||
    row.cursor_hash !== row.record_hash ||
    !cursorHashSetValid
  ) {
    aggregateHashMismatches += 1;
    addExample({
      table: 'core.finance_statement_total_snapshot',
      key: { statementId: row.statement_id },
      issue: 'aggregate_hash_mismatch',
    });
  }
}

const completenessRow = completeness.rows[0];
const ok =
  amountMismatches === 0 &&
  sourceParseIssues === 0 &&
  sensitiveKeyOccurrences === 0 &&
  completenessRow.incomplete_or_count_mismatch === 0 &&
  completenessRow.aggregate_hash_mismatch === 0 &&
  aggregateHashMismatches === 0;

console.log(
  JSON.stringify({
    ok,
    totals: totals.rows[0],
    completeness: completenessRow,
    audit: {
      rowsScanned,
      amountsChecked,
      amountMismatches,
      sourceParseIssues,
      rowsWithSensitiveKeys,
      sensitiveKeyOccurrences,
      recomputedAggregateHashes: hashRows.rowCount,
      aggregateHashMismatches,
      examples,
    },
  }),
);

if (!ok) {
  process.exitCode = 1;
}
await closePool();
