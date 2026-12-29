import { closePool, getPool } from '../lib/postgres.mjs';

const FORBIDDEN_KEY =
  /^(?:access_token|cookie|password|promo_code|signature|token|buyer|buyer_email|buyer_name|tracking_number|address|phone|email|url|uri)$/i;
const UNSAFE_VALUE = /https?:\/\/|www\.|Bearer\s|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function inspect(value, path, findings) {
  if (typeof value === 'string') {
    if (UNSAFE_VALUE.test(value)) findings.push(`unsafe_value:${path}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => inspect(item, `${path}[${index}]`, findings));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEY.test(key)) {
        findings.push(`forbidden_key:${path}.${key}`);
      }
      inspect(child, `${path}.${key}`, findings);
    }
  }
}

const pool = getPool();
try {
  const migrations = await pool.query(
    `SELECT version, applied_at
       FROM meta.schema_migration
      WHERE version IN (
        '055_commerce_reference_snapshots',
        '056_commerce_intelligence_observations',
        '057_commerce_auxiliary_snapshots'
      )
      ORDER BY version`,
  );
  const latestRuns = await pool.query(
    `SELECT DISTINCT ON (command)
            command, run_id::text, status, started_at, completed_at, metadata
       FROM meta.ingestion_run
      WHERE command IN (
        'collect/commerce-catalog-policy',
        'collect/commerce-operations'
      )
        AND status IN ('succeeded', 'partial', 'failed')
      ORDER BY command, started_at DESC, run_id DESC`,
  );
  const datasets = await pool.query(
    `SELECT dataset,
            count(*)::int AS rows,
            count(DISTINCT entity_id)::int AS entities,
            max(fetched_at) AS latest_fetched_at
       FROM core.commerce_auxiliary_snapshot
      GROUP BY dataset
      ORDER BY dataset`,
  );
  const projected = await pool.query(
    `SELECT dataset, entity_id, payload
       FROM core.commerce_auxiliary_snapshot`,
  );
  const findings = [];
  for (const row of projected.rows) {
    inspect(
      row.payload,
      `${row.dataset}.${row.entity_id === '__collection__' ? 'collection' : 'payload'}`,
      findings,
    );
  }
  const byDataset = Object.fromEntries(
    datasets.rows.map((row) => [row.dataset, row]),
  );
  const runByCommand = Object.fromEntries(
    latestRuns.rows.map((row) => [row.command, row]),
  );
  const requiredDatasets = [
    'category_attributes',
    'category_rules',
    'order_price_detail',
    'warehouse_delivery_options',
    'shipping_templates',
    'combinable_packages',
  ];
  const checks = {
    migrationsApplied: migrations.rowCount === 3,
    catalogRunSucceeded:
      runByCommand['collect/commerce-catalog-policy']?.status === 'succeeded',
    operationsRunSucceeded:
      runByCommand['collect/commerce-operations']?.status === 'succeeded',
    requiredDatasetsPresent: requiredDatasets.every(
      (dataset) => (byDataset[dataset]?.rows ?? 0) > 0,
    ),
    categoryPoliciesCoverLeaves:
      (byDataset.category_attributes?.entities ?? 0) >= 25
      && (byDataset.category_rules?.entities ?? 0) >= 25,
    priceDetailsCoverRecentOrders:
      (byDataset.order_price_detail?.entities ?? 0) >= 420,
    safeProjection: findings.length === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  process.stdout.write(`${JSON.stringify({
    ok,
    checkedAt: new Date().toISOString(),
    readOnly: true,
    checks,
    migrations: migrations.rows,
    latestRuns: Object.values(runByCommand).map((row) => ({
      command: row.command,
      run_id: row.run_id,
      status: row.status,
      started_at: row.started_at,
      completed_at: row.completed_at,
    })),
    datasets: datasets.rows,
    safetyFindings: findings.slice(0, 20),
  })}\n`);
  if (!ok) process.exitCode = 1;
} finally {
  await closePool();
}
