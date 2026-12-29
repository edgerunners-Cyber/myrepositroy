import { closePool, getPool } from '../lib/postgres.mjs';

const FORBIDDEN_KEY =
  /^(?:title|description|text|url|uri|image_url|main_images|hash_tags|nick_name|user_name|username|open_id|creator_id|creator|reference_images|how_to_solve|smart_texts|seo_words|query_words|promo_code|token|secret|password|authorization|cookie|signature)$/i;
const UNSAFE_VALUE = /https?:\/\/|www\.|Bearer\s|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function inspectValue(value, path = '$', findings = []) {
  if (typeof value === 'string') {
    if (UNSAFE_VALUE.test(value)) findings.push(`unsafe_value:${path}`);
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => inspectValue(item, `${path}[${index}]`, findings));
    return findings;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const allowedOpportunityLabel =
        key === 'title' && path.endsWith('opportunity.context');
      if (FORBIDDEN_KEY.test(key) && !allowedOpportunityLabel) {
        findings.push(`forbidden_key:${path}.${key}`);
      }
      inspectValue(child, `${path}.${key}`, findings);
    }
  }
  return findings;
}

const pool = getPool();
try {
  const migration = await pool.query(
    `SELECT version, applied_at
       FROM meta.schema_migration
      WHERE version IN (
        '055_commerce_reference_snapshots',
        '056_commerce_intelligence_observations'
      )
      ORDER BY version`,
  );
  const latestRun = await pool.query(
    `SELECT run_id::text, status, started_at, completed_at, metadata
       FROM meta.ingestion_run
      WHERE command = 'collect/commerce-intelligence'
        AND status IN ('succeeded', 'partial', 'failed')
      ORDER BY started_at DESC, run_id DESC
      LIMIT 1`,
  );
  const domains = await pool.query(
    `SELECT domain,
            count(*)::int AS rows,
            count(DISTINCT entity_id)::int AS entities,
            max(observed_at) AS latest_observed_at
       FROM core.commerce_entity_observation
      GROUP BY domain
      ORDER BY domain`,
  );
  const diagnoses = await pool.query(
    `SELECT count(*)::int AS rows,
            count(DISTINCT product_id)::int AS products,
            count(DISTINCT issue_code)::int AS issue_codes,
            max(observed_at) AS latest_observed_at
       FROM core.product_diagnosis_observation`,
  );
  const metricFacts = await pool.query(
    `SELECT count(*)::int AS rows,
            count(DISTINCT domain)::int AS domains,
            count(DISTINCT metric_path)::int AS metric_paths,
            max(observed_at) AS latest_observed_at
       FROM core.commerce_metric_fact`,
  );
  const projected = await pool.query(
    `SELECT domain, metrics, context
       FROM core.commerce_entity_observation`,
  );
  const findings = [];
  for (const row of projected.rows) {
    inspectValue(row.metrics, `${row.domain}.metrics`, findings);
    inspectValue(row.context, `${row.domain}.context`, findings);
  }
  const domainCounts = Object.fromEntries(
    domains.rows.map((row) => [row.domain, Number(row.rows)]),
  );
  const requiredDomains = [
    'coupon',
    'listing_prerequisite',
    'opportunity',
    'product_performance',
    'sku_performance',
    'video_overview',
    'video_performance',
  ];
  const latestProfileFailures = Array.isArray(
    latestRun.rows[0]?.metadata?.failedProfiles,
  )
    ? latestRun.rows[0].metadata.failedProfiles
    : [];
  const checks = {
    migrationsApplied: migration.rowCount === 2,
    latestRunSucceeded:
      latestRun.rows[0]?.status === 'succeeded'
      && latestProfileFailures.length === 0,
    requiredDomainsPresent: requiredDomains.every(
      (domain) => (domainCounts[domain] ?? 0) > 0,
    ),
    productDiagnosesPresent: Number(diagnoses.rows[0]?.rows ?? 0) > 0,
    metricFactsPresent: Number(metricFacts.rows[0]?.rows ?? 0) > 0,
    safeProjection: findings.length === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  process.stdout.write(`${JSON.stringify({
    ok,
    checkedAt: new Date().toISOString(),
    readOnly: true,
    checks,
    migrations: migration.rows,
    latestRun: latestRun.rows[0]
      ? {
        run_id: latestRun.rows[0].run_id,
        status: latestRun.rows[0].status,
        started_at: latestRun.rows[0].started_at,
        completed_at: latestRun.rows[0].completed_at,
        failedProfiles: latestProfileFailures,
      }
      : null,
    domains: domains.rows,
    diagnoses: diagnoses.rows[0],
    metricFacts: metricFacts.rows[0],
    safetyFindings: findings.slice(0, 20),
  })}\n`);
  if (!ok) process.exitCode = 1;
} finally {
  await closePool();
}
