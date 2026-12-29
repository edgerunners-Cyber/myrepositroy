import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WmsProviderOnboardingService,
} from '../lib/wms/provider-onboarding.mjs';

async function main() {
  const pool = getPool();
  const onboarding = await new WmsProviderOnboardingService({ pool })
    .list({ limit: 20 });
  const accounts = await pool.query(
    `SELECT source_account_id::text, provider_code, display_name, enabled
       FROM wms.source_account
      ORDER BY provider_code, created_at`,
  );
  const runs = await pool.query(
    `SELECT provider_code, source_account_id::text, dataset, status,
            started_at, completed_at, page_count,
            request_count, record_count, inserted_count, unchanged_count,
            failed_count, error_code
       FROM wms.sync_run
      ORDER BY started_at DESC
      LIMIT 12`,
  );
  const observations = await pool.query(
    `SELECT provider_code, source_account_id::text, dataset, rows
       FROM (
         SELECT provider_code, source_account_id, 'merchant' AS dataset,
                count(*)::bigint AS rows
           FROM wms.merchant_observation
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'warehouse', count(*)::bigint
           FROM wms.warehouse_source_record
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'item', count(*)::bigint
           FROM wms.item_source_record
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'inventory_balance',
                count(*)::bigint
           FROM wms.inventory_balance_observation
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'asn', count(*)::bigint
           FROM wms.inbound_order_observation
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'outbound_order',
                count(*)::bigint
           FROM wms.outbound_order_observation
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'package',
                count(*)::bigint
           FROM wms.shipment_package_observation
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'return', count(*)::bigint
           FROM wms.return_order_observation
          GROUP BY provider_code, source_account_id
       ) counted
      ORDER BY provider_code, dataset`,
  );
  const currentViews = await pool.query(
    `SELECT provider_code, source_account_id::text, dataset, rows
       FROM (
         SELECT provider_code, source_account_id, 'merchant' AS dataset,
                count(*)::bigint AS rows
           FROM wms.merchant_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'warehouse',
                count(*)::bigint
           FROM wms.warehouse_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'item', count(*)::bigint
           FROM wms.item_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'inventory_balance',
                count(*)::bigint
           FROM wms.inventory_balance_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'asn', count(*)::bigint
           FROM wms.inbound_order_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'outbound_order',
                count(*)::bigint
           FROM wms.outbound_order_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'package',
                count(*)::bigint
           FROM wms.shipment_package_current_v1
          GROUP BY provider_code, source_account_id
         UNION ALL
         SELECT provider_code, source_account_id, 'return', count(*)::bigint
           FROM wms.return_order_current_v1
          GROUP BY provider_code, source_account_id
       ) counted
      ORDER BY provider_code, dataset`,
  );
  const objects = await pool.query(
    `SELECT count(*)::bigint AS objects,
            COALESCE(sum(byte_size), 0)::bigint AS bytes
       FROM wms_raw.object`,
  );
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      checked_at: new Date().toISOString(),
      account: accounts.rows.find(
        (row) => row.provider_code === 'boostware',
      ) ?? null,
      accounts: accounts.rows,
      onboarding,
      runs: runs.rows,
      observation_versions: observations.rows,
      current_views: currentViews.rows,
      raw_objects: objects.rows[0],
    })}\n`,
  );
}

try {
  await main();
} finally {
  await closePool();
}
