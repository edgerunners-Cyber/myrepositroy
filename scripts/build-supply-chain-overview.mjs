import fs from 'node:fs';
import path from 'node:path';

import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
const outputPath = path.resolve('reports', 'supply-chain-overview-v1.json');

try {
  const inventory = await pool.query(`
    SELECT measure_unit,
           count(DISTINCT external_sku)::int AS sku_count,
           count(DISTINCT external_warehouse_id)::int AS warehouse_count,
           count(*)::int AS balance_rows,
           coalesce(sum(on_hand_quantity), 0)::numeric AS on_hand_quantity,
           coalesce(sum(available_quantity), 0)::numeric AS available_quantity,
           coalesce(sum(allocated_quantity), 0)::numeric AS allocated_quantity,
           coalesce(sum(quarantined_quantity), 0)::numeric AS quarantined_quantity,
           coalesce(sum(in_transit_quantity), 0)::numeric AS in_transit_quantity
      FROM wms.inventory_balance_current_v1
     GROUP BY measure_unit
     ORDER BY measure_unit`);
  const inbound = await pool.query(`
    SELECT a.official_status_category,
           count(DISTINCT a.external_asn_id)::int AS asn_count,
           coalesce(sum(w.expected_quantity), 0)::numeric AS expected_quantity,
           coalesce(sum(w.received_quantity), 0)::numeric AS received_quantity,
           count(w.external_asn_id) FILTER (
             WHERE w.received_quantity > 0
               AND w.received_quantity < w.expected_quantity
           )::int AS partial_lines,
           count(w.external_asn_id) FILTER (
             WHERE w.expected_quantity > 0
               AND w.received_quantity >= w.expected_quantity
           )::int AS complete_lines
      FROM wms.inbound_order_current_v1 a
      LEFT JOIN wms.inbound_warehouse_current_v1 w
        ON w.external_asn_id = a.external_asn_id
       AND w.source_account_id = a.source_account_id
     GROUP BY a.official_status_category
     ORDER BY a.official_status_category NULLS LAST`);
  const lots = await pool.query(`
    SELECT count(*)::int AS lot_rows,
           count(*) FILTER (
             WHERE expiry_date IS NOT NULL AND expiry_date < current_date
           )::int AS expired_lots,
           count(*) FILTER (
             WHERE expiry_date >= current_date
               AND expiry_date < current_date + 30
           )::int AS expiring_in_30_days
      FROM wms.inventory_lot_current_v1`);
  const mappings = await pool.query(`
    SELECT 'sku'::text AS entity, status, count(*)::int AS rows
      FROM wms.channel_catalog_mapping
     GROUP BY status
    UNION ALL
    SELECT 'external_link', status, count(*)::int
      FROM wms.external_record_link
     GROUP BY status
    UNION ALL
    SELECT 'inventory_authority', status, count(*)::int
      FROM wms.inventory_authority
     GROUP BY status
    ORDER BY entity, status`);
  const report = {
    schema_version: 1,
    report: 'supply-chain-overview-v1',
    generated_at: new Date().toISOString(),
    read_only: true,
    cost_basis: null,
    profit_basis: null,
    inventory: inventory.rows,
    inbound: inbound.rows,
    lots: lots.rows[0],
    mappings: mappings.rows,
  };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({ ...report, path: outputPath })}\n`);
} finally {
  await closePool();
}
