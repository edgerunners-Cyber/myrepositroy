import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const providerCode = 'miaoshou_erp';
const sourceAccountId = '9d66df66-834e-4401-b360-bc2e6f178652';
const manifestPath = path.join(
  projectRoot,
  'config',
  'wms',
  'providers',
  'miaoshou_erp.json',
);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const manifestSha256 = crypto
  .createHash('sha256')
  .update(fs.readFileSync(manifestPath))
  .digest('hex');
const pool = getPool();
try {
  const provider = await pool.query(
    `SELECT enabled, manifest_sha256, adapter_version
       FROM wms.provider
      WHERE provider_code = $1`,
    [providerCode],
  );
  const account = await pool.query(
    `SELECT enabled, credential_ref
       FROM wms.source_account
      WHERE source_account_id = $1::uuid AND provider_code = $2`,
    [sourceAccountId, providerCode],
  );
  const onboarding = await pool.query(
    `SELECT stage, verification_evidence_sha256
       FROM wms.provider_onboarding
      WHERE provider_code = $1`,
    [providerCode],
  );
  const capabilities = await pool.query(
    `SELECT capability_code, support_status
       FROM wms.provider_capability
      WHERE source_account_id = $1::uuid`,
    [sourceAccountId],
  );
  const latestRuns = await pool.query(
    `SELECT DISTINCT ON (dataset)
            dataset, run_id::text, status, complete_pagination,
            record_count, failed_count
       FROM wms.sync_run
      WHERE source_account_id = $1::uuid
        AND sync_mode = 'full'
        AND dataset IN (
          'warehouse', 'product', 'inventory_balance', 'stock_movement',
          'turnover_stat', 'supplier', 'purchase_order',
          'third_party_warehouse_auth', 'third_party_warehouse',
          'sales_stat', 'order_stat_item', 'after_sales_cancel',
          'after_sales_return'
        )
      ORDER BY dataset, started_at DESC, run_id DESC`,
    [sourceAccountId],
  );
  const counts = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM wms.warehouse_current_v1
         WHERE source_account_id = $1::uuid) AS warehouses,
       (SELECT count(*)::int FROM wms.item_current_v1
         WHERE source_account_id = $1::uuid) AS items,
       (SELECT count(*)::int FROM wms.inventory_balance_current_v1
         WHERE source_account_id = $1::uuid) AS inventory_balances,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'stock_movement') AS stock_movements,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'turnover_stat') AS turnover_stats,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'supplier') AS suppliers,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'purchase_order') AS purchase_orders,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'sales_stat') AS sales_stats,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'order_stat_item') AS order_stats_by_sku,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'after_sales_cancel') AS after_sales_cancellations,
       (SELECT count(*)::int FROM wms.provider_auxiliary_observation
         WHERE source_account_id = $1::uuid
           AND dataset = 'after_sales_return') AS after_sales_returns,
       (SELECT count(*)::int FROM wms.sync_stage s
          JOIN wms.sync_run r ON r.run_id = s.run_id
         WHERE r.source_account_id = $1::uuid
           AND s.payload::text ~*
             'purchasePrice|lastPurchasePrice|orderAmount|payAmount|consigneeInfo|buyerMessage|sellerNote|contactName|contactPhone|bankCard|accountNote|shippingFee|otherFee|https?://|[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}'
       ) AS unsafe_normalized`,
    [sourceAccountId],
  );
  const raw = await pool.query(
    `SELECT count(*)::int AS objects,
            count(*) FILTER (
              WHERE storage_rel_path LIKE 'data/wms-encrypted/miaoshou_erp/%'
            )::int AS provider_scoped
       FROM wms_raw.object
      WHERE source_account_id = $1::uuid`,
    [sourceAccountId],
  );
  const byDataset = Object.fromEntries(
    latestRuns.rows.map((row) => [row.dataset, row]),
  );
  const capabilityStatus = Object.fromEntries(
    capabilities.rows.map((row) => [
      row.capability_code,
      row.support_status,
    ]),
  );
  const checks = {
    providerEnabled: provider.rows[0]?.enabled === true,
    manifestCurrent:
      provider.rows[0]?.manifest_sha256 === manifestSha256,
    accountEnabled: account.rows[0]?.enabled === true,
    credentialNamespaceIsolated:
      account.rows[0]?.credential_ref === 'dpapi:wms/miaoshou_erp',
    onboardingActive: onboarding.rows[0]?.stage === 'active',
    coreCapabilitiesSupported:
      capabilityStatus.warehouse === 'supported'
      && capabilityStatus.item === 'supported'
      && capabilityStatus.inventory_balance === 'supported'
      && capabilityStatus.stock_movement === 'supported'
      && capabilityStatus.turnover_stat === 'supported'
      && capabilityStatus.supplier === 'supported'
      && capabilityStatus.purchase_order === 'supported'
      && capabilityStatus.third_party_warehouse_auth === 'supported'
      && capabilityStatus.third_party_warehouse === 'supported'
      && capabilityStatus.third_party_inventory === 'unknown'
      && capabilityStatus.sales_stat === 'supported'
      && capabilityStatus.order_stat_daily === 'unknown'
      && capabilityStatus.order_stat_item === 'supported'
      && capabilityStatus.sales_analysis_v2 === 'unsupported'
      && capabilityStatus.after_sales_cancel === 'unsupported'
      && capabilityStatus.after_sales_return === 'supported',
    packageCapabilityExplicitlyUnsupported:
      capabilityStatus.shipment_package === 'unsupported',
    latestCoreRunsComplete:
      ['warehouse', 'product', 'inventory_balance'].every(
        (dataset) =>
          byDataset[dataset]?.status === 'succeeded'
          && (
            byDataset[dataset]?.complete_pagination === true
            || manifest.datasets[dataset]?.removeInference === false
          )
          && byDataset[dataset]?.failed_count === 0,
      ),
    latestAuxiliaryRunsComplete:
      ['stock_movement', 'turnover_stat', 'supplier', 'purchase_order'].every(
        (dataset) =>
          byDataset[dataset]?.status === 'succeeded'
          && (
            dataset === 'turnover_stat'
            || byDataset[dataset]?.complete_pagination === true
          )
          && byDataset[dataset]?.failed_count === 0,
      ),
    latestExtendedRunsComplete:
      [
        'third_party_warehouse_auth',
        'third_party_warehouse',
        'sales_stat',
        'order_stat_item',
        'after_sales_return',
      ].every(
        (dataset) =>
          byDataset[dataset]?.status === 'succeeded'
          && byDataset[dataset]?.failed_count === 0,
      ),
    currentViewsPopulated:
      counts.rows[0].warehouses > 0
      && counts.rows[0].items > 0
      && counts.rows[0].inventory_balances > 0
      && counts.rows[0].stock_movements > 0
      && counts.rows[0].turnover_stats > 0
      && counts.rows[0].suppliers > 0
      && counts.rows[0].purchase_orders > 0
      && counts.rows[0].sales_stats > 0
      && counts.rows[0].order_stats_by_sku > 0
      && counts.rows[0].after_sales_returns > 0,
    normalizedProjectionPrivate:
      counts.rows[0].unsafe_normalized === 0,
    rawObjectsProviderScopedAndEncrypted:
      raw.rows[0].objects > 0
      && raw.rows[0].objects === raw.rows[0].provider_scoped,
  };
  const ok = Object.values(checks).every(Boolean);
  process.stdout.write(`${JSON.stringify({
    ok,
    checkedAt: new Date().toISOString(),
    readOnly: true,
    providerCode,
    manifestSha256,
    checks,
    counts: counts.rows[0],
    rawObjects: raw.rows[0],
    capabilities: capabilityStatus,
    latestRuns: latestRuns.rows,
    onboarding: onboarding.rows[0] ?? null,
  })}\n`);
  if (!ok) process.exitCode = 1;
} finally {
  await closePool();
}
