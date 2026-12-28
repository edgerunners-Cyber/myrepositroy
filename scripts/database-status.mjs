import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
const totals = await pool.query(
  `SELECT
     (SELECT count(*)::int FROM meta.api_response) AS api_responses,
     (SELECT count(*)::int FROM meta.ingestion_run) AS ingestion_runs,
     (SELECT count(*)::int FROM core.product_snapshot) AS product_versions,
     (SELECT count(DISTINCT product_id)::int FROM core.product_snapshot) AS distinct_products,
     (SELECT count(*)::int FROM core.product_sku_snapshot) AS sku_versions,
     (SELECT count(DISTINCT sku_id)::int FROM core.product_sku_snapshot) AS distinct_skus,
     (SELECT count(*)::int FROM core.product_inventory_snapshot) AS inventory_versions,
     (SELECT count(*)::int FROM core.order_snapshot) AS order_versions,
     (SELECT count(DISTINCT order_id)::int FROM core.order_snapshot) AS distinct_orders,
     (SELECT count(*)::int FROM core.order_line_item_snapshot) AS order_line_item_versions,
     (SELECT count(*)::int FROM core.order_package_snapshot) AS order_package_versions,
     (SELECT count(*)::int FROM quality.issue WHERE resolved_at IS NULL) AS open_quality_issues`,
);
const issueGroups = await pool.query(
  `SELECT rule_code, severity, count(*)::int AS issue_count
   FROM quality.issue
   WHERE resolved_at IS NULL
   GROUP BY rule_code, severity
   ORDER BY issue_count DESC`,
);
console.log(JSON.stringify({ totals: totals.rows[0], issueGroups: issueGroups.rows }));
await closePool();
