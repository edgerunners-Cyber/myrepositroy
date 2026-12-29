import { closePool, getPool } from '../lib/postgres.mjs';

function number(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function countStatuses(rows, key) {
  return rows.reduce(
    (counts, row) => {
      counts[key(row)] = number(row.row_count);
      return counts;
    },
    {},
  );
}

async function main() {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');

    const migration = await client.query(
      `SELECT version, applied_at
         FROM meta.schema_migration
        WHERE version = $1`,
      ['036_wms_connection_coverage'],
    );
    const receiptScopeMigration = await client.query(
      `SELECT version, applied_at
         FROM meta.schema_migration
        WHERE version = $1`,
      ['037_wms_return_receipt_run_scope'],
    );
    const receiptScopeIndex = await client.query(
      `SELECT indexname
         FROM pg_indexes
        WHERE schemaname = $1
          AND tablename = $2
          AND indexname = $3`,
      [
        'wms',
        'return_receipt_line_observation',
        'wms_return_receipt_line_run_scope_idx',
      ],
    );
    const orderIdentifiers = await client.query(
      `SELECT count(*)::bigint AS total,
              count(*) FILTER (WHERE marketplace IS NOT NULL)::bigint
                AS marketplace_present,
              count(*) FILTER (WHERE marketplace = $1)::bigint
                AS tiktok_rows,
              count(*) FILTER (
                WHERE marketplace = $1
                  AND order_number IS NOT NULL
                  AND order_number <> $2
              )::bigint AS tiktok_identifier_present
         FROM wms.outbound_order_current_v1`,
      ['TIKTOK', ''],
    );
    const packageIdentifiers = await client.query(
      `SELECT count(*)::bigint AS total,
              count(*) FILTER (
                WHERE marketplace_package_id IS NOT NULL
                  AND marketplace_package_id <> $1
              )::bigint AS identifier_present,
              count(*) FILTER (
                WHERE marketplace_package_id IS NULL
                   OR marketplace_package_id = $1
              )::bigint AS identifier_empty
         FROM wms.shipment_package_current_v1`,
      [''],
    );
    const orderSchemaVersions = await client.query(
      `SELECT schema_version, count(*)::bigint AS row_count
         FROM wms.outbound_order_current_v1
        GROUP BY schema_version
        ORDER BY schema_version`,
    );
    const skuMappings = await client.query(
      `SELECT status, mapping_role, count(*)::bigint AS row_count
         FROM wms.channel_catalog_mapping
        GROUP BY status, mapping_role
        ORDER BY status, mapping_role`,
    );
    const externalLinks = await client.query(
      `SELECT left_record_type, right_record_type, status,
              count(*)::bigint AS row_count
         FROM wms.external_record_link
        GROUP BY left_record_type, right_record_type, status
        ORDER BY left_record_type, right_record_type, status`,
    );
    const authority = await client.query(
      `SELECT status, count(*)::bigint AS row_count
         FROM wms.inventory_authority
        GROUP BY status
        ORDER BY status`,
    );
    const warehouseMappings = await client.query(
      `SELECT approval_status AS status,
              count(*)::bigint AS row_count
         FROM wms.warehouse_mapping
        GROUP BY approval_status
        ORDER BY approval_status`,
    );
    const authorityReview = await client.query(
      `SELECT count(*) FILTER (
                WHERE authority.status = 'approved'
              )::bigint AS approved_count,
              count(*) FILTER (
                WHERE authority.status = 'approved'
                  AND (
                    authority.reviewed_by IS NULL
                    OR btrim(authority.reviewed_by) = ''
                    OR authority.reviewed_at IS NULL
                    OR (
                      authority.physical_warehouse_id IS NULL
                      AND (
                        authority.external_warehouse_id IS NULL
                        OR btrim(authority.external_warehouse_id) = ''
                      )
                    )
                    OR latest_review.decision IS DISTINCT FROM 'approved'
                    OR latest_review.reviewed_by IS DISTINCT FROM
                       authority.reviewed_by
                    OR latest_review.reviewed_at IS DISTINCT FROM
                       authority.reviewed_at
                    OR latest_review.evidence IS NULL
                  )
              )::bigint AS invalid_approved_count
         FROM wms.inventory_authority authority
         LEFT JOIN LATERAL (
           SELECT review.decision,
                  review.reviewed_by,
                  review.reviewed_at,
                  review.evidence
             FROM wms.review_event review
            WHERE review.entity_type = 'inventory_authority'
              AND review.entity_id = authority.authority_id
            ORDER BY review.reviewed_at DESC, review.review_event_id DESC
            LIMIT 1
         ) latest_review ON true
        WHERE authority.status = 'approved'`,
    );
    const latestMaintenance = await client.query(
      `SELECT maintenance_run_id::text,
              trigger_source,
              status,
              started_at,
              completed_at,
              duration_ms,
              collection_summary,
              reconciliation_summary,
              health_summary,
              error_summary,
              mapping_summary->>$1 AS sku_proposed_count,
              mapping_summary->>$2 AS order_proposed_count,
              mapping_summary->>$3 AS package_proposed_count,
              mapping_summary->>$4 AS backfilled_count,
              mapping_summary #>> $5::text[] AS sku_unique_candidates,
              mapping_summary #>> $6::text[] AS order_unique_candidates,
              mapping_summary #>> $7::text[] AS package_unique_candidates,
              mapping_summary #>> $8::text[] AS sku_approved,
              mapping_summary #>> $9::text[] AS order_approved,
              mapping_summary #>> $10::text[] AS package_approved,
              mapping_summary #>> $11::text[] AS inventory_missing_warehouses
         FROM wms.maintenance_run
        WHERE status IN ('succeeded', 'partial', 'failed')
        ORDER BY started_at DESC, maintenance_run_id DESC
        LIMIT 1`,
      [
        'skuProposedCount',
        'orderProposedCount',
        'packageProposedCount',
        'backfilledCount',
        ['coverage', 'sku', 'unique_candidates'],
        ['coverage', 'order', 'unique_candidates'],
        ['coverage', 'package', 'unique_candidates'],
        ['coverage', 'sku', 'approved'],
        ['coverage', 'order', 'approved'],
        ['coverage', 'package', 'approved'],
        ['coverage', 'inventoryAuthority', 'missing_warehouses'],
      ],
    );
    const maintenanceInProgress = await client.query(
      `SELECT maintenance_run_id::text,
              trigger_source,
              started_at
         FROM wms.maintenance_run
        WHERE status = 'running'
        ORDER BY started_at DESC, maintenance_run_id DESC
        LIMIT 1`,
    );
    const reconciliations = await client.query(
      `SELECT reconciliation_kind, status, matched_count,
              difference_count, unmatched_count, completed_at
         FROM (
           SELECT DISTINCT ON (reconciliation_kind)
                  reconciliation_kind, status, matched_count,
                  difference_count, unmatched_count, completed_at
             FROM wms.reconciliation_run
            ORDER BY reconciliation_kind, started_at DESC,
                     reconciliation_run_id DESC
         ) latest
        ORDER BY reconciliation_kind`,
    );
    const openWorkOrders = await client.query(
      `SELECT count(*)::bigint AS open_count
         FROM ops.work_order
        WHERE evidence->>$1 = $2
          AND status NOT IN ($3, $4)`,
      ['maintenanceDomain', 'wms', 'resolved', 'closed'],
    );
    const openWorkOrderRows = await client.query(
      `SELECT work_order_id::text,
              dedupe_key,
              severity,
              category,
              title,
              summary,
              occurrence_count,
              detected_at,
              last_seen_at
         FROM ops.work_order
        WHERE evidence->>$1 = $2
          AND status NOT IN ($3, $4)
        ORDER BY severity, dedupe_key`,
      ['maintenanceDomain', 'wms', 'resolved', 'closed'],
    );
    const latestFullSnapshots = await client.query(
      `SELECT DISTINCT ON (dataset)
              dataset,
              run_id::text,
              status,
              complete_pagination,
              page_count,
              request_count,
              record_count,
              inserted_count,
              unchanged_count,
              failed_count,
              error_code,
              started_at,
              completed_at
         FROM wms.sync_run
        WHERE sync_mode = $1
          AND provider_code = 'boostware'
        ORDER BY dataset, started_at DESC, run_id::text DESC`,
      ['full'],
    );
    const openSourceIssues = await client.query(
      `SELECT dataset,
              rule_code,
              severity,
              COALESCE(details->>$1, 'unknown') AS failure_code,
              count(*)::bigint AS row_count
         FROM wms.source_issue
        WHERE status = $2
          AND provider_code = 'boostware'
        GROUP BY
          dataset, rule_code, severity,
          COALESCE(details->>$1, 'unknown')
        ORDER BY severity, dataset, rule_code, failure_code`,
      ['code', 'open'],
    );
    const approvedMappingReview = await client.query(
      `WITH approved AS (
         SELECT 'sku_mapping'::text AS entity_type,
                mapping_id AS entity_id, reviewed_by, reviewed_at
           FROM wms.channel_catalog_mapping
          WHERE status = 'approved'
         UNION ALL
         SELECT 'warehouse_mapping'::text,
                mapping_id, reviewed_by, reviewed_at
           FROM wms.warehouse_mapping
          WHERE approval_status = 'approved'
         UNION ALL
         SELECT 'inventory_authority'::text,
                authority_id, reviewed_by, reviewed_at
           FROM wms.inventory_authority
          WHERE status = 'approved'
         UNION ALL
         SELECT 'external_record_link'::text,
                link_id, reviewed_by, reviewed_at
           FROM wms.external_record_link
          WHERE status = 'approved'
       )
       SELECT count(*)::bigint AS approved_count,
              count(*) FILTER (
                WHERE approved.reviewed_by IS NULL
                   OR btrim(approved.reviewed_by) = ''
                   OR approved.reviewed_at IS NULL
                   OR latest_review.decision IS DISTINCT FROM 'approved'
                   OR latest_review.reviewed_by IS DISTINCT FROM
                      approved.reviewed_by
                   OR latest_review.reviewed_at IS DISTINCT FROM
                      approved.reviewed_at
                   OR latest_review.evidence IS NULL
                   OR jsonb_typeof(latest_review.evidence) <> 'object'
              )::bigint AS invalid_approved_count
         FROM approved
         LEFT JOIN LATERAL (
           SELECT review.decision,
                  review.reviewed_by,
                  review.reviewed_at,
                  review.evidence
             FROM wms.review_event review
            WHERE review.entity_type = approved.entity_type
              AND review.entity_id = approved.entity_id
            ORDER BY review.reviewed_at DESC, review.review_event_id DESC
            LIMIT 1
         ) latest_review ON true`,
    );

    await client.query('COMMIT');

    const skuStatus = countStatuses(
      skuMappings.rows,
      (row) => `${row.mapping_role}:${row.status}`,
    );
    const linkStatus = countStatuses(
      externalLinks.rows,
      (row) =>
        `${row.left_record_type}->${row.right_record_type}:${row.status}`,
    );
    const authorityStatus = countStatuses(authority.rows, (row) => row.status);
    const warehouseStatus = countStatuses(
      warehouseMappings.rows,
      (row) => row.status,
    );
    const latest = latestMaintenance.rows[0] ?? null;
    const approvedMappingsReviewed =
      number(approvedMappingReview.rows[0]?.approved_count) ===
        Object.entries(skuStatus)
          .filter(([key]) => key.endsWith(':approved'))
          .reduce((sum, [, value]) => sum + number(value), 0)
        + Object.entries(linkStatus)
          .filter(([key]) => key.endsWith(':approved'))
          .reduce((sum, [, value]) => sum + number(value), 0)
        + number(authorityStatus.approved)
        + number(warehouseStatus.approved) &&
      number(approvedMappingReview.rows[0]?.invalid_approved_count) === 0;
    const approvedInventoryAuthorityReviewed =
      number(authorityReview.rows[0]?.approved_count) ===
        number(authorityStatus.approved) &&
      number(authorityReview.rows[0]?.invalid_approved_count) === 0;
    const checks = {
      migrationApplied:
        migration.rowCount === 1 &&
        receiptScopeMigration.rowCount === 1 &&
        receiptScopeIndex.rowCount === 1,
      approvedMappingsReviewed,
      approvedInventoryAuthorityReviewed,
      latestMaintenanceSucceeded: latest?.status === 'succeeded',
      latestReconciliationsSucceeded:
        reconciliations.rows.length > 0 &&
        reconciliations.rows.every((row) => row.status === 'succeeded'),
      noOpenWmsWorkOrders: number(openWorkOrders.rows[0]?.open_count) === 0,
      noOpenErrorSourceIssues:
        openSourceIssues.rows
          .filter((row) => ['error', 'fatal'].includes(row.severity))
          .reduce((sum, row) => sum + number(row.row_count), 0) === 0,
    };
    const output = {
      ok: Object.values(checks).every(Boolean),
      checkedAt: new Date().toISOString(),
      readOnly: true,
      checks,
      migration: migration.rows[0] ?? null,
      receiptScopeMigration: receiptScopeMigration.rows[0] ?? null,
      receiptScopeIndex: receiptScopeIndex.rows[0] ?? null,
      identifiers: {
        order: orderIdentifiers.rows[0],
        package: packageIdentifiers.rows[0],
        currentOrderSchemaVersions: orderSchemaVersions.rows,
      },
      mappings: {
        sku: skuStatus,
        externalLinks: linkStatus,
        inventoryAuthority: authorityStatus,
        warehouse: warehouseStatus,
        inventoryAuthorityReview: {
          approved_count: number(authorityReview.rows[0]?.approved_count),
          invalid_approved_count:
            number(authorityReview.rows[0]?.invalid_approved_count),
        },
        approvedReview: {
          approved_count: number(
            approvedMappingReview.rows[0]?.approved_count,
          ),
          invalid_approved_count: number(
            approvedMappingReview.rows[0]?.invalid_approved_count,
          ),
        },
      },
      latestMaintenance: latest,
      maintenanceInProgress:
        maintenanceInProgress.rows[0] ?? null,
      reconciliations: reconciliations.rows,
      openWmsWorkOrders: number(openWorkOrders.rows[0]?.open_count),
      openWmsWorkOrderRows: openWorkOrderRows.rows,
      latestFullSnapshots: latestFullSnapshots.rows,
      openSourceIssues: openSourceIssues.rows,
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    if (!output.ok) {
      process.exitCode = 1;
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

try {
  await main();
} finally {
  await closePool();
}
