import { moneyToMinor } from '../lib/money.mjs';
import { isRedactedKey } from '../lib/order-transform.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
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
const lineAmountFields = [
  ['original_price', 'original_price_minor'],
  ['sale_price', 'sale_price_minor'],
  ['platform_discount', 'platform_discount_minor'],
  ['seller_discount', 'seller_discount_minor'],
  ['buyer_service_fee', 'buyer_service_fee_minor'],
  ['gift_retail_price', 'gift_retail_price_minor'],
  ['shipping_vat_amount', 'shipping_vat_amount_minor'],
];
const paymentColumns = paymentFields.map(([, column]) => column);
const lineAmountColumns = lineAmountFields.map(([, column]) => column);
let paymentAmountsChecked = 0;
let lineAmountsChecked = 0;
let amountMismatches = 0;
let redactedKeyOccurrences = 0;
let rowsScanned = 0;
let rowsWithRedactedKeys = 0;

function scanRedactedKeys(value) {
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + scanRedactedKeys(item), 0);
  }
  if (value && typeof value === 'object') {
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (isRedactedKey(key)) {
        count += 1;
      }
      count += scanRedactedKeys(item);
    }
    return count;
  }
  return 0;
}

function auditRows(rows, sourceAccessor, fields, currencyAccessor, rowKey) {
  for (const row of rows) {
    rowsScanned += 1;
    const redactedCount = scanRedactedKeys(row.payload);
    if (redactedCount > 0) {
      rowsWithRedactedKeys += 1;
      redactedKeyOccurrences += redactedCount;
    }
    const source = sourceAccessor(row) ?? {};
    const currency = String(currencyAccessor(row) ?? '').trim();
    for (const [sourceField, column] of fields) {
      const expected = moneyToMinor(source[sourceField], currency).value;
      const actual = row[column];
      if (String(expected ?? 'NULL') !== String(actual ?? 'NULL')) {
        amountMismatches += 1;
        if (amountMismatches <= 5) {
          console.log(
            JSON.stringify({
              mismatch: rowKey(row),
              field: sourceField,
              column,
              expectedType: expected === null ? 'null' : typeof expected,
            }),
          );
        }
      }
      if (column.startsWith('payment_')) {
        paymentAmountsChecked += 1;
      } else {
        lineAmountsChecked += 1;
      }
    }
  }
}

const orderSelect = paymentColumns.join(', ');
const orders = await pool.query(
  `SELECT order_id, currency, payload, ${orderSelect}
   FROM core.order_snapshot`,
);
auditRows(
  orders.rows,
  (row) => row.payload?.payment,
  paymentFields,
  (row) => row.currency,
  (row) => ({ orderId: row.order_id }),
);

const lineSelect = lineAmountColumns.join(', ');
const lineItems = await pool.query(
  `SELECT order_id, line_item_id, currency, payload, ${lineSelect}
   FROM core.order_line_item_snapshot`,
);
auditRows(
  lineItems.rows,
  (row) => row.payload,
  lineAmountFields,
  (row) => row.currency,
  (row) => ({ orderId: row.order_id, lineItemId: row.line_item_id }),
);

const totals = await pool.query(
  `SELECT
     (SELECT count(*)::int FROM core.order_snapshot) AS order_versions,
     (SELECT count(DISTINCT order_id)::int FROM core.order_snapshot) AS distinct_orders,
     (SELECT count(*)::int FROM core.order_line_item_snapshot) AS line_item_versions,
     (SELECT count(*)::int FROM core.order_package_snapshot) AS package_versions,
     (SELECT count(*)::int
        FROM quality.issue
       WHERE domain = 'order' AND resolved_at IS NULL) AS open_order_issues`,
);

const ok = amountMismatches === 0 && redactedKeyOccurrences === 0;
console.log(
  JSON.stringify({
    ok,
    totals: totals.rows[0],
    audit: {
      rowsScanned,
      paymentAmountsChecked,
      lineAmountsChecked,
      amountMismatches,
      rowsWithRedactedKeys,
      redactedKeyOccurrences,
    },
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
