import { isAfterSalesRestrictedKey } from '../lib/aftersales-transform.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { recordHash } from '../lib/transform.mjs';

const pool = getPool();
const examples = [];
let rowsScanned = 0;
let restrictedKeyOccurrences = 0;
let rowsWithRestrictedKeys = 0;
let hashesChecked = 0;
let hashMismatches = 0;
let arrayShapeIssues = 0;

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

function isSortedUnique(values) {
  for (let index = 1; index < values.length; index += 1) {
    if (String(values[index - 1]).localeCompare(String(values[index])) >= 0) {
      return false;
    }
  }
  return true;
}

const packageRows = await pool.query(
  `SELECT package_id, record_hash, payload, status, order_ids,
          order_line_item_ids, order_count, order_line_item_count,
          source_created_at, source_updated_at
   FROM core.fulfillment_package_snapshot`,
);

for (const row of packageRows.rows) {
  rowsScanned += 1;
  const restrictedCount = scanRestrictedKeys(row.payload);
  if (restrictedCount > 0) {
    rowsWithRestrictedKeys += 1;
    restrictedKeyOccurrences += restrictedCount;
    addExample({
      packageId: row.package_id,
      issue: 'restricted_key_in_structured_payload',
      count: restrictedCount,
    });
  }

  hashesChecked += 1;
  if (recordHash(row.payload) !== row.record_hash) {
    hashMismatches += 1;
    addExample({
      packageId: row.package_id,
      issue: 'structured_payload_hash_mismatch',
    });
  }

  const orderIds = Array.isArray(row.order_ids) ? row.order_ids : [];
  const lineItemIds = Array.isArray(row.order_line_item_ids)
    ? row.order_line_item_ids
    : [];
  if (
    orderIds.length !== row.order_count ||
    lineItemIds.length !== row.order_line_item_count ||
    !isSortedUnique(orderIds) ||
    !isSortedUnique(lineItemIds)
  ) {
    arrayShapeIssues += 1;
    addExample({
      packageId: row.package_id,
      issue: 'package_array_shape_mismatch',
    });
  }
}

const completeness = await pool.query(
  `WITH latest_packages AS (
     SELECT DISTINCT ON (shop_id, package_id)
            shop_id, package_id, status, order_ids, order_line_item_ids,
            order_count, order_line_item_count, source_created_at
     FROM core.fulfillment_package_snapshot
     ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC
   ),
   package_orders AS (
     SELECT p.shop_id, p.package_id, o.order_id
     FROM latest_packages p
     CROSS JOIN LATERAL unnest(p.order_ids) AS o(order_id)
   ),
   package_lines AS (
     SELECT p.shop_id, p.package_id, p.order_ids, l.line_item_id
     FROM latest_packages p
     CROSS JOIN LATERAL unnest(p.order_line_item_ids) AS l(line_item_id)
   )
   SELECT
     (SELECT count(*)::int
        FROM core.fulfillment_package_snapshot) AS package_versions,
     (SELECT count(DISTINCT package_id)::int
        FROM core.fulfillment_package_snapshot) AS distinct_packages,
     (SELECT count(*)::int FROM latest_packages) AS latest_packages,
     (SELECT count(*)::int
        FROM latest_packages
       WHERE order_count = 0) AS packages_without_orders,
     (SELECT count(*)::int
        FROM latest_packages
       WHERE order_line_item_count = 0) AS packages_without_lines,
     (SELECT count(*)::int
        FROM package_orders po
       WHERE NOT EXISTS (
         SELECT 1
         FROM core.order_snapshot o
         WHERE o.shop_id = po.shop_id AND o.order_id = po.order_id
       )) AS unknown_order_references,
     (SELECT count(*)::int
        FROM package_lines pl
       WHERE NOT EXISTS (
         SELECT 1
         FROM core.order_line_item_snapshot li
         WHERE li.shop_id = pl.shop_id
           AND li.line_item_id = pl.line_item_id
       )) AS unknown_line_references,
     (SELECT count(*)::int
        FROM package_lines pl
       WHERE EXISTS (
         SELECT 1
         FROM core.order_line_item_snapshot li
         WHERE li.shop_id = pl.shop_id
           AND li.line_item_id = pl.line_item_id
       )
         AND NOT EXISTS (
           SELECT 1
           FROM core.order_line_item_snapshot li
           WHERE li.shop_id = pl.shop_id
             AND li.line_item_id = pl.line_item_id
             AND li.order_id = ANY(pl.order_ids)
         )) AS line_order_relationship_mismatches,
     (SELECT count(*)::int
        FROM quality.issue
       WHERE domain = 'fulfillment'
         AND rule_code LIKE 'PACKAGE%'
         AND resolved_at IS NULL) AS open_package_issues`,
);
const totals = completeness.rows[0];

const cursorResult = await pool.query(
  `SELECT cursor, last_success_at, last_response_sha256
   FROM meta.collection_cursor
   WHERE shop_id = (
     SELECT shop_id FROM meta.authorized_shop
     WHERE region = 'SG' AND selected AND authorized
     LIMIT 1
   )
     AND endpoint_key = 'package.search.202309'
     AND scope_key = 'full-time-partition'`,
);
const cursorRow = cursorResult.rows[0] ?? null;
const cursor = cursorRow?.cursor ?? null;
const windows = Array.isArray(cursor?.windows) ? cursor.windows : [];
const windowExpected = windows.reduce(
  (sum, window) => sum + Number(window.totalCount ?? 0),
  0,
);
const windowObserved = windows.reduce(
  (sum, window) => sum + Number(window.observedCount ?? 0),
  0,
);
const outsideCoverage = packageRows.rows.filter((row) => {
  if (!cursor || !row.source_created_at) {
    return true;
  }
  const seconds = Math.floor(new Date(row.source_created_at).getTime() / 1000);
  return seconds < cursor.coverage_from || seconds >= cursor.coverage_to;
}).length;

let cursorIssues = 0;
if (!cursorRow || !cursor) {
  cursorIssues += 1;
  addExample({ issue: 'package_cursor_missing' });
} else if (
  cursor.complete !== true ||
  cursor.expected_total_count !== cursor.observed_distinct_count ||
  cursor.expected_total_count !== totals.distinct_packages ||
  cursor.window_count !== windows.length ||
  windowExpected !== cursor.expected_total_count ||
  windowObserved !== cursor.expected_total_count
) {
  cursorIssues += 1;
  addExample({ issue: 'package_cursor_mismatch' });
}

const structuralIssues =
  arrayShapeIssues +
  totals.packages_without_orders +
  totals.packages_without_lines +
  totals.open_package_issues +
  cursorIssues +
  outsideCoverage;
const linkageIssues =
  totals.unknown_order_references +
  totals.unknown_line_references +
  totals.line_order_relationship_mismatches;
const ok =
  rowsScanned === totals.package_versions &&
  restrictedKeyOccurrences === 0 &&
  hashMismatches === 0 &&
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
      arrayShapeIssues,
      outsideCoverage,
      cursorIssues,
      structuralIssues,
      linkageIssues,
    },
    cursor: cursor
      ? {
          complete: cursor.complete,
          coverageFrom: cursor.coverage_from,
          coverageTo: cursor.coverage_to,
          windowCount: cursor.window_count,
          windowExpected,
          windowObserved,
          expectedPackages: cursor.expected_total_count,
          observedDistinct: cursor.observed_distinct_count,
        }
      : null,
    examples,
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
