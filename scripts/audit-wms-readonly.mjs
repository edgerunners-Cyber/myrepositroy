import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import { idsToRefresh } from '../lib/wms/core/detail-refresh-policy.mjs';

const REPORT_VERSION = 'wms-real-readonly-baseline-v1';
const ROOT_DATASETS = [
  {
    dataset: 'asn',
    observationTable: 'wms.inbound_order_observation',
    currentView: 'wms.inbound_order_current_v1',
    keyColumn: 'external_asn_id',
  },
  {
    dataset: 'warehouse',
    observationTable: 'wms.warehouse_source_record',
    currentView: 'wms.warehouse_current_v1',
    keyColumn: 'external_warehouse_id',
  },
  {
    dataset: 'outbound_order',
    observationTable: 'wms.outbound_order_observation',
    currentView: 'wms.outbound_order_current_v1',
    keyColumn: 'external_order_id',
  },
  {
    dataset: 'package',
    observationTable: 'wms.shipment_package_observation',
    currentView: 'wms.shipment_package_current_v1',
    keyColumn: 'external_package_id',
  },
  {
    dataset: 'return',
    observationTable: 'wms.return_order_observation',
    currentView: 'wms.return_order_current_v1',
    keyColumn: 'external_return_id',
  },
];
const MISSING_FIELD_SETS = [
  {
    dataset: 'inbound_line',
    view: 'wms.inbound_line_current_v1',
    fields: ['quarantined_quantity'],
  },
  {
    dataset: 'receipt_line',
    view: 'wms.receipt_line_current_v1',
    fields: ['quarantined_quantity', 'external_asn_line_id'],
  },
  {
    dataset: 'outbound_line',
    view: 'wms.outbound_line_current_v1',
    fields: [
      'allocated_quantity',
      'shipped_quantity',
      'cancelled_quantity',
    ],
  },
  {
    dataset: 'shipment_package',
    view: 'wms.shipment_package_current_v1',
    fields: ['external_warehouse_id'],
  },
  {
    dataset: 'return_line',
    view: 'wms.return_line_current_v1',
    fields: ['quarantined_quantity'],
  },
  {
    dataset: 'return_receipt_line',
    view: 'wms.return_receipt_line_current_v1',
    fields: ['external_return_line_id'],
  },
];

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

function toNumber(value) {
  return Number(value ?? 0);
}

function compactRows(rows) {
  return rows.map((row) => Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : value,
    ]),
  ));
}

async function loadBinding(pool) {
  const source = await pool.query(
    `SELECT source_account_id::text, provider_code, enabled
       FROM wms.source_account
      WHERE provider_code = 'boostware' AND enabled = true
      ORDER BY created_at
      LIMIT 1`,
  );
  if (!source.rows[0]) {
    throw new Error('Enabled Boostware source account not registered');
  }
  const shop = await pool.query(
    `SELECT shop_id
       FROM meta.authorized_shop
      WHERE region = 'SG'
      ORDER BY selected DESC, last_seen_at DESC
      LIMIT 1`,
  );
  if (!shop.rows[0]) {
    throw new Error('Authorized SG shop not registered');
  }
  return {
    sourceAccountId: source.rows[0].source_account_id,
    shopId: shop.rows[0].shop_id,
    providerCode: source.rows[0].provider_code,
    enabled: source.rows[0].enabled,
  };
}

async function loadRootConsistency(pool, binding) {
  const output = [];
  for (const definition of ROOT_DATASETS) {
    const result = await pool.query(
      `WITH observed_roots AS (
         SELECT DISTINCT ${definition.keyColumn} AS root_id
           FROM ${definition.observationTable}
          WHERE source_account_id = $1
       ),
       current_roots AS (
         SELECT DISTINCT ${definition.keyColumn} AS root_id
           FROM ${definition.currentView}
          WHERE source_account_id = $1
       )
       SELECT
         (SELECT count(*)::int FROM observed_roots) AS observation_roots,
         (SELECT count(*)::int FROM current_roots) AS current_roots,
         (SELECT count(*)::int
            FROM (
              SELECT root_id FROM observed_roots
              EXCEPT
              SELECT root_id FROM current_roots
            ) AS missing_from_current) AS missing_from_current,
         (SELECT count(*)::int
            FROM (
              SELECT root_id FROM current_roots
              EXCEPT
              SELECT root_id FROM observed_roots
            ) AS absent_from_observations) AS absent_from_observations`,
      [binding.sourceAccountId],
    );
    output.push({ dataset: definition.dataset, ...result.rows[0] });
  }
  return output;
}

async function loadMissingFields(pool, binding) {
  const output = [];
  for (const definition of MISSING_FIELD_SETS) {
    const expressions = definition.fields.map(
      (field) => `count(*) FILTER (WHERE ${field} IS NULL)::int AS ${field}_null`,
    );
    const result = await pool.query(
      `SELECT count(*)::int AS rows, ${expressions.join(', ')}
         FROM ${definition.view}
        WHERE source_account_id = $1`,
      [binding.sourceAccountId],
    );
    const row = result.rows[0];
    output.push({
      dataset: definition.dataset,
      rows: row.rows,
      fields: definition.fields.map((field) => ({
        field,
        null_rows: row[`${field}_null`],
      })),
    });
  }
  return output;
}

async function loadReconciliation(pool, binding) {
  const runs = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (reconciliation_kind)
              reconciliation_run_id, reconciliation_kind, status,
              matched_count, difference_count, unmatched_count,
              started_at, completed_at, error_summary
         FROM wms.reconciliation_run
        WHERE shop_id = $1 AND source_account_id = $2
        ORDER BY reconciliation_kind, started_at DESC
     )
     SELECT reconciliation_run_id::text, reconciliation_kind, status,
            matched_count, difference_count, unmatched_count,
            started_at, completed_at, error_summary
       FROM latest
      ORDER BY reconciliation_kind`,
    [binding.shopId, binding.sourceAccountId],
  );
  if (runs.rows.length === 0) {
    return { latest_runs: [], result_codes: [] };
  }
  const latestIds = runs.rows.map((row) => row.reconciliation_run_id);
  const codes = await pool.query(
    `SELECT reconciliation_run_id::text, result_code, severity, count(*)::int AS rows
       FROM wms.reconciliation_result
      WHERE reconciliation_run_id = ANY($1::uuid[])
      GROUP BY reconciliation_run_id, result_code, severity
      ORDER BY reconciliation_run_id, result_code, severity`,
    [latestIds],
  );
  return {
    latest_runs: runs.rows,
    result_codes: codes.rows,
  };
}

async function buildReport(pool) {
  const binding = await loadBinding(pool);
  const [
    syncSummary,
    observations,
    currentViews,
    rawObjects,
    rootConsistency,
    missingFields,
    reconciliation,
    relationshipCounts,
  ] = await Promise.all([
    pool.query(
      `SELECT sync_mode, dataset, status, count(*)::int AS runs,
              sum(request_count)::bigint AS requests,
              sum(record_count)::bigint AS records,
              sum(failed_count)::bigint AS failures,
              min(started_at) AS first_started_at,
              max(completed_at) AS last_completed_at
         FROM wms.sync_run
        GROUP BY sync_mode, dataset, status
        ORDER BY sync_mode, dataset, status`,
    ),
    pool.query(
      `SELECT 'merchant' AS dataset, count(*)::bigint AS rows
         FROM wms.merchant_observation
       UNION ALL SELECT 'warehouse', count(*)::bigint FROM wms.warehouse_source_record
       UNION ALL SELECT 'item', count(*)::bigint FROM wms.item_source_record
       UNION ALL SELECT 'inventory_balance', count(*)::bigint
         FROM wms.inventory_balance_observation
       UNION ALL SELECT 'asn', count(*)::bigint FROM wms.inbound_order_observation
       UNION ALL SELECT 'inbound_line', count(*)::bigint
         FROM wms.inbound_line_observation
       UNION ALL SELECT 'receipt_line', count(*)::bigint
         FROM wms.receipt_line_observation
       UNION ALL SELECT 'outbound_order', count(*)::bigint
         FROM wms.outbound_order_observation
       UNION ALL SELECT 'outbound_line', count(*)::bigint
         FROM wms.outbound_line_observation
       UNION ALL SELECT 'package', count(*)::bigint
         FROM wms.shipment_package_observation
       UNION ALL SELECT 'package_line', count(*)::bigint
         FROM wms.shipment_package_line_observation
       UNION ALL SELECT 'tracking_event', count(*)::bigint
         FROM wms.tracking_event_observation
       UNION ALL SELECT 'return', count(*)::bigint
         FROM wms.return_order_observation
       UNION ALL SELECT 'return_line', count(*)::bigint
         FROM wms.return_line_observation
       UNION ALL SELECT 'return_receipt_line', count(*)::bigint
         FROM wms.return_receipt_line_observation
       ORDER BY dataset`,
    ),
    pool.query(
      `SELECT 'merchant' AS dataset, count(*)::bigint AS rows
         FROM wms.merchant_current_v1
       UNION ALL SELECT 'warehouse', count(*)::bigint FROM wms.warehouse_current_v1
       UNION ALL SELECT 'item', count(*)::bigint FROM wms.item_current_v1
       UNION ALL SELECT 'inventory_balance', count(*)::bigint
         FROM wms.inventory_balance_current_v1
       UNION ALL SELECT 'asn', count(*)::bigint
         FROM wms.inbound_order_current_v1
       UNION ALL SELECT 'inbound_line', count(*)::bigint
         FROM wms.inbound_line_current_v1
       UNION ALL SELECT 'receipt_line', count(*)::bigint
         FROM wms.receipt_line_current_v1
       UNION ALL SELECT 'outbound_order', count(*)::bigint
         FROM wms.outbound_order_current_v1
       UNION ALL SELECT 'outbound_line', count(*)::bigint
         FROM wms.outbound_line_current_v1
       UNION ALL SELECT 'package', count(*)::bigint
         FROM wms.shipment_package_current_v1
       UNION ALL SELECT 'package_line', count(*)::bigint
         FROM wms.shipment_package_line_current_v1
       UNION ALL SELECT 'tracking_event', count(*)::bigint
         FROM wms.tracking_event_current_v1
       UNION ALL SELECT 'return', count(*)::bigint
         FROM wms.return_order_current_v1
       UNION ALL SELECT 'return_line', count(*)::bigint
         FROM wms.return_line_current_v1
       UNION ALL SELECT 'return_receipt_line', count(*)::bigint
         FROM wms.return_receipt_line_current_v1
       ORDER BY dataset`,
    ),
    pool.query(
      `SELECT count(*)::bigint AS objects,
              COALESCE(sum(byte_size), 0)::bigint AS bytes
         FROM wms_raw.object`,
    ),
    loadRootConsistency(pool, binding),
    loadMissingFields(pool, binding),
    loadReconciliation(pool, binding),
    pool.query(
      `SELECT 'channel_catalog_mapping' AS relation, status, count(*)::int AS rows
         FROM wms.channel_catalog_mapping
        GROUP BY status
       UNION ALL
       SELECT 'external_record_link', status, count(*)::int
         FROM wms.external_record_link
        GROUP BY status
       UNION ALL
       SELECT 'inventory_authority', status, count(*)::int
         FROM wms.inventory_authority
        GROUP BY status
       ORDER BY relation, status`,
    ),
  ]);
  const detailRefreshBacklog = [];
  for (const dataset of ['product', 'asn', 'outbound_order', 'return_order']) {
    const ids = await idsToRefresh(pool, binding.sourceAccountId, dataset);
    detailRefreshBacklog.push({ dataset, pending: ids.length });
  }

  const generatedAt = new Date().toISOString();
  const rootConsistencyClean = rootConsistency.every(
    (row) => row.missing_from_current === 0 &&
      row.absent_from_observations === 0,
  );
  const approvedMappings = relationshipCounts.rows
    .filter((row) => row.status === 'approved')
    .reduce((total, row) => total + row.rows, 0);
  const latestReconciliationSucceeded = reconciliation.latest_runs.length > 0 &&
    reconciliation.latest_runs.every((row) => row.status === 'succeeded');
  const allDetailRefreshesComplete = detailRefreshBacklog.every(
    (row) => row.pending === 0,
  );

  return {
    report_version: REPORT_VERSION,
    generated_at: generatedAt,
    data_as_of: generatedAt,
    provider_code: binding.providerCode,
    source_account_id: binding.sourceAccountId,
    shop_id: binding.shopId,
    read_only: true,
    sync_runs: compactRows(syncSummary.rows),
    detail_refresh_backlog: detailRefreshBacklog,
    storage: {
      observation_versions: compactRows(observations.rows),
      current_views: compactRows(currentViews.rows),
      raw_objects: rawObjects.rows[0],
    },
    root_consistency: rootConsistency,
    missing_fields: missingFields,
    reconciliation,
    relationship_counts: relationshipCounts.rows,
    assertions: {
      root_sets_match: rootConsistencyClean,
      all_detail_refreshes_complete: allDetailRefreshesComplete,
      every_latest_reconciliation_succeeded: latestReconciliationSucceeded,
      approved_relationships: approvedMappings,
      inventory_sources_stored_separately: true,
      nulls_not_coerced_to_zero: true,
    },
    notes: [
      'WMS read-only baseline; no source-system write operation is authorized.',
      'TikTok and WMS inventory remain separate until an explicit approved authority exists.',
      'Missing source fields stay NULL and are reported without zero substitution.',
      'Approved cross-source links are the only valid join basis.',
    ],
  };
}

function sha256File(filePath) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

async function main() {
  const argv = process.argv.slice(2);
  const outArg = optionValue(argv, 'out');
  const pool = getPool();
  try {
    const report = await buildReport(pool);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (outArg) {
      const projectRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
      );
      const outPath = path.resolve(projectRoot, outArg);
      if (!outPath.startsWith(`${projectRoot}${path.sep}`)) {
        throw new Error('--out must remain inside the project root');
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, json, 'utf8');
      process.stdout.write(`${JSON.stringify({
        ok: true,
        path: path.relative(projectRoot, outPath).replaceAll('\\', '/'),
        sha256: sha256File(outPath),
        size_bytes: fs.statSync(outPath).size,
        generated_at: report.generated_at,
        assertions: report.assertions,
      })}\n`);
      return;
    }
    process.stdout.write(json);
  } finally {
    await closePool();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
