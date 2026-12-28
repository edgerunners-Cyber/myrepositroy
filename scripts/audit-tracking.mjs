import { isAfterSalesRestrictedKey } from '../lib/aftersales-transform.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { recordHash } from '../lib/transform.mjs';

const pool = getPool();
const examples = [];
let rowsScanned = 0;
let restrictedKeyOccurrences = 0;
let rowsWithRestrictedKeys = 0;
let parentHashesChecked = 0;
let eventHashesChecked = 0;
let hashMismatches = 0;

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

const parents = await pool.query(
  `SELECT order_id, response_hash, tracking_count, first_event_at,
          last_event_at, payload
   FROM core.order_tracking_snapshot`,
);
for (const row of parents.rows) {
  rowsScanned += 1;
  const restrictedCount = scanRestrictedKeys(row.payload);
  if (restrictedCount > 0) {
    rowsWithRestrictedKeys += 1;
    restrictedKeyOccurrences += restrictedCount;
    addExample({
      orderId: row.order_id,
      issue: 'restricted_key_in_tracking_payload',
      count: restrictedCount,
    });
  }
  parentHashesChecked += 1;
  if (recordHash(row.payload) !== row.response_hash) {
    hashMismatches += 1;
    addExample({
      orderId: row.order_id,
      issue: 'tracking_response_hash_mismatch',
    });
  }
}

const events = await pool.query(
  `SELECT order_id, tracking_response_hash, event_index,
          event_record_hash, payload
   FROM core.order_tracking_event_snapshot`,
);
for (const row of events.rows) {
  rowsScanned += 1;
  const restrictedCount = scanRestrictedKeys(row.payload);
  if (restrictedCount > 0) {
    rowsWithRestrictedKeys += 1;
    restrictedKeyOccurrences += restrictedCount;
    addExample({
      orderId: row.order_id,
      eventIndex: row.event_index,
      issue: 'restricted_key_in_tracking_event',
      count: restrictedCount,
    });
  }
  eventHashesChecked += 1;
  if (recordHash(row.payload) !== row.event_record_hash) {
    hashMismatches += 1;
    addExample({
      orderId: row.order_id,
      eventIndex: row.event_index,
      issue: 'tracking_event_hash_mismatch',
    });
  }
}

const completeness = await pool.query(
  `WITH parent_children AS (
     SELECT p.shop_id, p.order_id, p.response_hash, p.tracking_count,
            p.first_event_at, p.last_event_at,
            count(e.event_index)::int AS actual_events,
            min(e.source_event_at) AS actual_first,
            max(e.source_event_at) AS actual_last
     FROM core.order_tracking_snapshot p
     LEFT JOIN core.order_tracking_event_snapshot e
       ON e.shop_id = p.shop_id
      AND e.order_id = p.order_id
      AND e.tracking_response_hash = p.response_hash
     GROUP BY p.shop_id, p.order_id, p.response_hash, p.tracking_count,
              p.first_event_at, p.last_event_at
   ),
   package_orders AS (
     SELECT DISTINCT p.shop_id, o.order_id
     FROM (
       SELECT DISTINCT ON (shop_id, package_id) shop_id, order_ids
       FROM core.fulfillment_package_snapshot
       ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC
     ) p
     CROSS JOIN LATERAL unnest(p.order_ids) AS o(order_id)
   )
   SELECT
     (SELECT count(*)::int
        FROM core.order_tracking_snapshot) AS response_versions,
     (SELECT count(DISTINCT (shop_id, order_id))::int
        FROM core.order_tracking_snapshot) AS orders_with_responses,
     (SELECT count(*)::int
        FROM core.order_tracking_event_snapshot) AS event_versions,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state
       WHERE status = 'succeeded') AS succeeded_orders,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state
       WHERE status = 'empty') AS empty_orders,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state
       WHERE status = 'unsupported') AS unsupported_orders,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state
       WHERE status = 'failed') AS failed_orders,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state
       WHERE status IN ('succeeded', 'empty', 'unsupported')
         AND last_package_fingerprint IS NULL)
       AS states_without_package_fingerprint,
     (SELECT count(DISTINCT order_id)::int FROM package_orders)
       AS package_orders,
     (SELECT count(*)::int
        FROM core.order_tracking_collection_state s
       WHERE NOT EXISTS (
         SELECT 1 FROM package_orders p
         WHERE p.shop_id = s.shop_id AND p.order_id = s.order_id
       )) AS states_outside_package_orders,
     (SELECT count(*)::int
        FROM package_orders p
       WHERE NOT EXISTS (
         SELECT 1
         FROM core.order_tracking_collection_state s
         WHERE s.shop_id = p.shop_id AND s.order_id = p.order_id
       )) AS package_orders_without_state,
     (SELECT count(*)::int
        FROM parent_children
       WHERE tracking_count <> actual_events) AS event_count_mismatches,
     (SELECT count(*)::int
        FROM parent_children
       WHERE actual_events > 0
         AND (first_event_at IS DISTINCT FROM actual_first
              OR last_event_at IS DISTINCT FROM actual_last))
       AS event_time_bounds_mismatches,
     (SELECT count(*)::int
        FROM core.order_tracking_event_snapshot e
       WHERE NOT EXISTS (
         SELECT 1
         FROM core.order_tracking_snapshot p
         WHERE p.shop_id = e.shop_id
           AND p.order_id = e.order_id
           AND p.response_hash = e.tracking_response_hash
       )) AS orphan_events,
     (SELECT count(*)::int
        FROM core.order_tracking_event_snapshot
       WHERE source_event_time_millis IS NOT NULL
         AND source_event_at IS DISTINCT FROM
             to_timestamp(source_event_time_millis / 1000.0))
       AS event_timestamp_mismatches,
     (SELECT count(*)::int
        FROM quality.issue
       WHERE domain = 'fulfillment'
         AND rule_code LIKE 'TRACKING%'
         AND resolved_at IS NULL) AS open_tracking_issues`,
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
     AND endpoint_key = 'order.tracking.202309'
     AND scope_key = 'package-orders'`,
);
const cursorRow = cursorResult.rows[0] ?? null;
const cursor = cursorRow?.cursor ?? null;
const cursorIssues = !cursorRow || !cursor?.complete ? 1 : 0;
if (cursorIssues > 0) {
  addExample({ issue: 'tracking_cursor_incomplete' });
}

const structuralIssues =
  totals.states_outside_package_orders +
  totals.package_orders_without_state +
  totals.event_count_mismatches +
  totals.event_time_bounds_mismatches +
  totals.orphan_events +
  totals.event_timestamp_mismatches +
  totals.states_without_package_fingerprint +
  totals.open_tracking_issues +
  cursorIssues;
const stateCoverageIssues =
  totals.package_orders -
  totals.succeeded_orders -
  totals.empty_orders -
  totals.unsupported_orders;
const responseCoverageIssues =
  Math.abs(
    totals.orders_with_responses -
    totals.succeeded_orders -
    totals.empty_orders,
  );
const ok =
  restrictedKeyOccurrences === 0 &&
  hashMismatches === 0 &&
  structuralIssues === 0 &&
  stateCoverageIssues === 0 &&
  responseCoverageIssues === 0 &&
  totals.failed_orders === 0;

console.log(
  JSON.stringify({
    ok,
    totals,
    audit: {
      rowsScanned,
      restrictedKeyOccurrences,
      rowsWithRestrictedKeys,
      parentHashesChecked,
      eventHashesChecked,
      hashMismatches,
      structuralIssues,
      stateCoverageIssues,
      responseCoverageIssues,
      cursorIssues,
    },
    cursor: cursorRow
      ? {
          cursor,
          lastSuccessAt: cursorRow.last_success_at,
          lastResponseSha256: cursorRow.last_response_sha256,
        }
      : null,
    examples,
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
