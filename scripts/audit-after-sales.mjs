import {
  firstObject,
  isAfterSalesRestrictedKey,
} from '../lib/aftersales-transform.mjs';
import { moneyToMinor } from '../lib/money.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { recordHash } from '../lib/transform.mjs';

const pool = getPool();
const examples = [];
let rowsScanned = 0;
let rowsWithRestrictedKeys = 0;
let restrictedKeyOccurrences = 0;
let hashesChecked = 0;
let hashMismatches = 0;
let amountsChecked = 0;
let amountMismatches = 0;
let sourceParseIssues = 0;

function addExample(example) {
  if (examples.length < 12) {
    examples.push(example);
  }
}

function scanRestrictedKeys(value) {
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + scanRestrictedKeys(item), 0);
  }
  if (value && typeof value === 'object') {
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (isAfterSalesRestrictedKey(key)) {
        count += 1;
      }
      count += scanRestrictedKeys(item);
    }
    return count;
  }
  return 0;
}

function auditPayload(table, rows, keyAccessor, hashColumn) {
  for (const row of rows) {
    rowsScanned += 1;
    const restrictedCount = scanRestrictedKeys(row.payload);
    if (restrictedCount > 0) {
      rowsWithRestrictedKeys += 1;
      restrictedKeyOccurrences += restrictedCount;
      addExample({
        table,
        key: keyAccessor(row),
        issue: 'restricted_key_in_structured_payload',
        count: restrictedCount,
      });
    }
    hashesChecked += 1;
    if (recordHash(row.payload) !== row[hashColumn]) {
      hashMismatches += 1;
      addExample({
        table,
        key: keyAccessor(row),
        issue: 'structured_payload_hash_mismatch',
      });
    }
  }
}

function auditAmount(
  table,
  key,
  field,
  column,
  rawValue,
  currency,
  actualColumnValue,
) {
  amountsChecked += 1;
  const parsed = moneyToMinor(rawValue, String(currency ?? '').trim());
  const actual = rowValueAsString(actualColumnValue);
  if (parsed.issue) {
    sourceParseIssues += 1;
    addExample({ table, key, field, issue: parsed.issue });
  }
  if (String(parsed.value) !== actual) {
    amountMismatches += 1;
    addExample({
      table,
      key,
      field,
      column,
      expectedType: parsed.value === null ? 'null' : typeof parsed.value,
      actualType: actual === 'null' ? 'null' : 'value',
    });
  }
}

function rowValueAsString(value) {
  return value === null || value === undefined ? 'null' : String(value);
}

const warehouses = await pool.query(
  `SELECT warehouse_id, record_hash, payload
   FROM core.warehouse_snapshot`,
);
auditPayload(
  'core.warehouse_snapshot',
  warehouses.rows,
  (row) => ({ warehouseId: row.warehouse_id }),
  'record_hash',
);

const returns = await pool.query(
  `SELECT return_id, record_hash, currency, payload,
          refund_amount_minor, refund_subtotal_minor,
          refund_shipping_fee_minor, refund_tax_minor,
          buyer_service_fee_minor,
          product_platform_discount_minor,
          product_seller_discount_minor,
          shipping_fee_platform_discount_minor,
          shipping_fee_seller_discount_minor,
          buyer_paid_return_shipping_fee_minor,
          seller_paid_return_shipping_fee_minor,
          platform_paid_return_shipping_fee_minor
   FROM core.return_snapshot`,
);
auditPayload(
  'core.return_snapshot',
  returns.rows,
  (row) => ({ returnId: row.return_id }),
  'record_hash',
);
for (const row of returns.rows) {
  const refund = row.payload?.refund_amount ?? {};
  const discount = firstObject(row.payload?.discount_amount);
  const shipping = firstObject(row.payload?.shipping_fee_amount);
  const key = { returnId: row.return_id };
  const specs = [
    ['refund_amount.refund_total', 'refund_amount_minor', refund.refund_total],
    ['refund_amount.refund_subtotal', 'refund_subtotal_minor', refund.refund_subtotal],
    ['refund_amount.refund_shipping_fee', 'refund_shipping_fee_minor', refund.refund_shipping_fee],
    ['refund_amount.refund_tax', 'refund_tax_minor', refund.refund_tax],
    ['refund_amount.buyer_service_fee', 'buyer_service_fee_minor', refund.buyer_service_fee],
    ['discount_amount.product_platform_discount', 'product_platform_discount_minor', discount.product_platform_discount],
    ['discount_amount.product_seller_discount', 'product_seller_discount_minor', discount.product_seller_discount],
    ['discount_amount.shipping_fee_platform_discount', 'shipping_fee_platform_discount_minor', discount.shipping_fee_platform_discount],
    ['discount_amount.shipping_fee_seller_discount', 'shipping_fee_seller_discount_minor', discount.shipping_fee_seller_discount],
    ['shipping_fee_amount.buyer_paid_return_shipping_fee', 'buyer_paid_return_shipping_fee_minor', shipping.buyer_paid_return_shipping_fee],
    ['shipping_fee_amount.seller_paid_return_shipping_fee', 'seller_paid_return_shipping_fee_minor', shipping.seller_paid_return_shipping_fee],
    ['shipping_fee_amount.platform_paid_return_shipping_fee', 'platform_paid_return_shipping_fee_minor', shipping.platform_paid_return_shipping_fee],
  ];
  for (const [field, column, rawValue] of specs) {
    auditAmount(
      'core.return_snapshot',
      key,
      field,
      column,
      rawValue,
      row.currency,
      row[column],
    );
  }
}

const returnLines = await pool.query(
  `SELECT return_id, return_line_item_id, return_record_hash, item_record_hash,
          currency, payload, refund_amount_minor, refund_subtotal_minor,
          refund_shipping_fee_minor, refund_tax_minor,
          buyer_service_fee_minor
   FROM core.return_line_item_snapshot`,
);
auditPayload(
  'core.return_line_item_snapshot',
  returnLines.rows,
  (row) => ({
    returnId: row.return_id,
    returnLineItemId: row.return_line_item_id,
  }),
  'item_record_hash',
);
for (const row of returnLines.rows) {
  const refund = row.payload?.refund_amount ?? {};
  const key = {
    returnId: row.return_id,
    returnLineItemId: row.return_line_item_id,
  };
  const specs = [
    ['refund_amount.refund_total', 'refund_amount_minor', refund.refund_total],
    ['refund_amount.refund_subtotal', 'refund_subtotal_minor', refund.refund_subtotal],
    ['refund_amount.refund_shipping_fee', 'refund_shipping_fee_minor', refund.refund_shipping_fee],
    ['refund_amount.refund_tax', 'refund_tax_minor', refund.refund_tax],
    ['refund_amount.buyer_service_fee', 'buyer_service_fee_minor', refund.buyer_service_fee],
  ];
  for (const [field, column, rawValue] of specs) {
    auditAmount(
      'core.return_line_item_snapshot',
      key,
      field,
      column,
      rawValue,
      row.currency,
      row[column],
    );
  }
}

const cursors = await pool.query(
  `SELECT endpoint_key, cursor, last_success_at, last_response_sha256
   FROM meta.collection_cursor
   WHERE shop_id = (
     SELECT shop_id FROM meta.authorized_shop
     WHERE region = 'SG' AND selected AND authorized
     LIMIT 1
   )
     AND endpoint_key IN ('warehouse.list.202309', 'return.search.202610')`,
);
const cursorByEndpoint = new Map(
  cursors.rows.map((row) => [row.endpoint_key, row]),
);
const warehouseCursor = cursorByEndpoint.get('warehouse.list.202309');
const returnCursor = cursorByEndpoint.get('return.search.202610');

const completeness = await pool.query(
  `WITH parent_children AS (
     SELECT r.shop_id, r.return_id, r.record_hash, r.line_item_count,
            count(li.return_line_item_id)::int AS actual_line_items
     FROM core.return_snapshot r
     LEFT JOIN core.return_line_item_snapshot li
       ON li.shop_id = r.shop_id
      AND li.return_id = r.return_id
      AND li.return_record_hash = r.record_hash
     GROUP BY r.shop_id, r.return_id, r.record_hash, r.line_item_count
   )
   SELECT
     (SELECT count(*)::int FROM core.warehouse_snapshot) AS warehouse_versions,
     (SELECT count(DISTINCT warehouse_id)::int FROM core.warehouse_snapshot) AS distinct_warehouses,
     (SELECT count(*)::int FROM core.return_snapshot) AS return_versions,
     (SELECT count(DISTINCT return_id)::int FROM core.return_snapshot) AS distinct_returns,
     (SELECT count(*)::int FROM core.return_line_item_snapshot) AS return_line_versions,
     (SELECT count(*)::int
        FROM parent_children
       WHERE line_item_count <> actual_line_items) AS line_count_mismatches,
     (SELECT count(*)::int
        FROM core.return_line_item_snapshot li
        LEFT JOIN core.return_snapshot r
          ON r.shop_id = li.shop_id
         AND r.return_id = li.return_id
         AND r.record_hash = li.return_record_hash
       WHERE r.return_id IS NULL) AS orphan_return_lines,
     (SELECT count(*)::int
        FROM quality.issue
       WHERE domain = 'after_sales' AND resolved_at IS NULL) AS open_after_sales_issues`,
);
const totals = completeness.rows[0];

const linkage = await pool.query(
  `WITH latest_returns AS (
     SELECT DISTINCT ON (shop_id, return_id)
            shop_id, return_id, order_id
     FROM core.return_snapshot
     ORDER BY shop_id, return_id, fetched_at DESC, created_at DESC
   ),
   latest_lines AS (
     SELECT DISTINCT ON (shop_id, return_id, return_line_item_id)
            shop_id, return_id, return_line_item_id,
            order_line_item_id, sku_id, seller_sku, sku_name
     FROM core.return_line_item_snapshot
     ORDER BY shop_id, return_id, return_line_item_id,
              fetched_at DESC, created_at DESC
   ),
   latest_order_lines AS (
     SELECT DISTINCT ON (shop_id, line_item_id)
            shop_id, line_item_id, product_id, sku_id
     FROM core.order_line_item_snapshot
     ORDER BY shop_id, line_item_id, fetched_at DESC, created_at DESC,
              record_hash DESC
   ),
   resolved_lines AS (
     SELECT li.*,
            ol.product_id,
            i.identity_source
     FROM latest_lines li
     LEFT JOIN latest_order_lines ol
       ON ol.shop_id = li.shop_id
      AND ol.line_item_id = li.order_line_item_id
     LEFT JOIN mart.shop_sku_identity i
       ON i.shop_id = li.shop_id
      AND i.product_id = ol.product_id
      AND i.sku_id = li.sku_id
   )
   SELECT
     (SELECT count(*)::int FROM latest_returns
       WHERE order_id IS NULL OR length(order_id) = 0) AS returns_missing_order_id,
     (SELECT count(*)::int
        FROM latest_returns r
       WHERE r.order_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM core.order_snapshot o
           WHERE o.shop_id = r.shop_id AND o.order_id = r.order_id
         )) AS returns_with_unknown_order,
     (SELECT count(*)::int FROM latest_lines
       WHERE order_line_item_id IS NULL OR length(order_line_item_id) = 0) AS lines_missing_order_line_item_id,
     (SELECT count(*)::int
        FROM latest_lines li
       WHERE li.order_line_item_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM core.order_line_item_snapshot o
           WHERE o.shop_id = li.shop_id
             AND o.line_item_id = li.order_line_item_id
         )) AS lines_with_unknown_order_line_item,
     (SELECT count(*)::int FROM latest_lines
       WHERE sku_id IS NULL OR length(sku_id) = 0) AS lines_missing_sku_id,
     (SELECT count(*)::int
       FROM resolved_lines
       WHERE identity_source = 'official_order_history_only') AS lines_with_historical_only_sku,
     (SELECT count(*)::int
       FROM (
         SELECT DISTINCT product_id, sku_id
         FROM resolved_lines
         WHERE identity_source = 'official_order_history_only'
       ) historical) AS distinct_historical_only_skus,
     (SELECT count(*)::int
       FROM resolved_lines
       WHERE sku_id IS NOT NULL
         AND length(sku_id) > 0
         AND identity_source IS NULL) AS lines_with_unresolved_sku,
     (SELECT count(*)::int
       FROM (
         SELECT DISTINCT product_id, sku_id
         FROM resolved_lines
         WHERE sku_id IS NOT NULL
           AND length(sku_id) > 0
           AND identity_source IS NULL
       ) unresolved) AS distinct_unresolved_skus,
     (SELECT count(*)::int
        FROM latest_order_lines ol
        JOIN mart.shop_sku_identity i
          ON i.shop_id = ol.shop_id
         AND i.product_id = ol.product_id
         AND i.sku_id = ol.sku_id
       WHERE i.identity_source = 'official_order_history_only') AS order_lines_with_historical_only_sku,
     (SELECT count(*)::int
        FROM latest_order_lines ol
       WHERE ol.sku_id IS NOT NULL
         AND length(ol.sku_id) > 0
         AND NOT EXISTS (
           SELECT 1 FROM mart.shop_sku_identity i
           WHERE i.shop_id = ol.shop_id
             AND i.product_id = ol.product_id
             AND i.sku_id = ol.sku_id
         )) AS order_lines_with_unresolved_sku`,
);
const links = linkage.rows[0];
const unknownGroups = await pool.query(
  `WITH latest_lines AS (
     SELECT DISTINCT ON (shop_id, return_id, return_line_item_id)
            shop_id, order_line_item_id, sku_id, seller_sku, sku_name
     FROM core.return_line_item_snapshot
     ORDER BY shop_id, return_id, return_line_item_id,
              fetched_at DESC, created_at DESC
   ),
   latest_order_lines AS (
     SELECT DISTINCT ON (shop_id, line_item_id)
            shop_id, line_item_id, product_id, sku_id
     FROM core.order_line_item_snapshot
     ORDER BY shop_id, line_item_id, fetched_at DESC, created_at DESC,
              record_hash DESC
   )
   SELECT ol.product_id, li.sku_id, max(li.seller_sku) AS seller_sku,
          max(li.sku_name) AS sku_name, count(*)::int AS line_count,
          min(li.shop_id) = max(li.shop_id) AS single_shop
   FROM latest_lines li
   LEFT JOIN latest_order_lines ol
     ON ol.shop_id = li.shop_id
    AND ol.line_item_id = li.order_line_item_id
   WHERE li.sku_id IS NOT NULL
     AND length(li.sku_id) > 0
     AND NOT EXISTS (
       SELECT 1 FROM mart.shop_sku_identity i
       WHERE i.shop_id = li.shop_id
         AND i.product_id = ol.product_id
         AND i.sku_id = li.sku_id
     )
   GROUP BY ol.product_id, li.sku_id
   ORDER BY line_count DESC, ol.product_id, li.sku_id
   LIMIT 20`,
);

let cursorIssues = 0;
if (!warehouseCursor) {
  cursorIssues += 1;
  addExample({ issue: 'warehouse_cursor_missing' });
} else {
  if (
    warehouseCursor.cursor?.complete !== true ||
    warehouseCursor.cursor?.returned_count !== totals.distinct_warehouses
  ) {
    cursorIssues += 1;
    addExample({ issue: 'warehouse_cursor_mismatch' });
  }
}
if (!returnCursor) {
  cursorIssues += 1;
  addExample({ issue: 'return_cursor_missing' });
} else {
  const expected = returnCursor.cursor?.expected_total_count;
  const observed = returnCursor.cursor?.observed_distinct_count;
  if (
    returnCursor.cursor?.complete !== true ||
    expected !== observed ||
    expected !== totals.distinct_returns
  ) {
    cursorIssues += 1;
    addExample({
      issue: 'return_cursor_mismatch',
      expectedType: Number.isInteger(expected) ? 'integer' : typeof expected,
      observedType: Number.isInteger(observed) ? 'integer' : typeof observed,
    });
  }
}

const structuralIssues =
  totals.line_count_mismatches +
  totals.orphan_return_lines +
  totals.open_after_sales_issues +
  cursorIssues;
const linkageIssues =
  links.returns_missing_order_id +
  links.returns_with_unknown_order +
  links.lines_missing_order_line_item_id +
  links.lines_with_unknown_order_line_item +
  links.lines_missing_sku_id +
  links.lines_with_unresolved_sku +
  links.order_lines_with_unresolved_sku;
const historicalOnlyCatalogReferences =
  links.lines_with_historical_only_sku;
const ok =
  restrictedKeyOccurrences === 0 &&
  hashMismatches === 0 &&
  amountMismatches === 0 &&
  sourceParseIssues === 0 &&
  structuralIssues === 0 &&
  linkageIssues === 0;

console.log(
  JSON.stringify({
    ok,
    totals,
    audit: {
      rowsScanned,
      restrictedKeyOccurrences,
      rowsWithRestrictedKeys,
      hashesChecked,
      hashMismatches,
      amountsChecked,
      amountMismatches,
      sourceParseIssues,
      cursorIssues,
      structuralIssues,
      linkageIssues,
      historicalOnlyCatalogReferences,
    },
    linkage: links,
    unresolvedReturnSkuGroups: unknownGroups.rows,
    examples,
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
