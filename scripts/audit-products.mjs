import { moneyToMinor } from '../lib/money.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const amountFields = [
  ['tax_exclusive_price', 'tax_exclusive_price_minor'],
  ['sale_price', 'sale_price_minor'],
  ['starting_bid_price', 'starting_bid_price_minor'],
];
const pool = getPool();
const rows = await pool.query(
  `SELECT sku_id, currency,
          tax_exclusive_price::text,
          sale_price::text,
          starting_bid_price::text,
          tax_exclusive_price_minor,
          sale_price_minor,
          starting_bid_price_minor
   FROM core.product_sku_snapshot`,
);
let amountsChecked = 0;
let amountMismatches = 0;
let sourceParseIssues = 0;
const examples = [];

for (const row of rows.rows) {
  const currency = String(row.currency ?? '').trim();
  for (const [sourceField, minorField] of amountFields) {
    amountsChecked += 1;
    const result = moneyToMinor(row[sourceField], currency);
    const expected = result.value;
    const actual = row[minorField] === null ? null : String(row[minorField]);
    if (result.issue) {
      sourceParseIssues += 1;
      if (examples.length < 5) {
        examples.push({
          sku_id: row.sku_id,
          source_field: sourceField,
          issue: result.issue,
        });
      }
    }
    if (expected !== actual) {
      amountMismatches += 1;
      if (examples.length < 5) {
        examples.push({
          sku_id: row.sku_id,
          source_field: sourceField,
          expected_type: expected === null ? 'null' : typeof expected,
          actual_type: actual === null ? 'null' : typeof actual,
        });
      }
    }
  }
}

const ok = amountMismatches === 0 && sourceParseIssues === 0;
console.log(
  JSON.stringify({
    ok,
    sku_versions_scanned: rows.rowCount,
    amounts_checked: amountsChecked,
    amount_mismatches: amountMismatches,
    source_parse_issues: sourceParseIssues,
    examples,
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
