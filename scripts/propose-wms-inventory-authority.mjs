import { closePool, getPool } from '../lib/postgres.mjs';
import { findEnabledWmsContext } from '../lib/wms/operations.mjs';

function option(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

const argv = process.argv.slice(2);
const providerCode = option(argv, 'provider-code', 'boostware');
const segment = option(argv, 'segment', 'sellable');
if (!['sellable', 'quarantine', 'in_transit', 'return'].includes(segment)) {
  throw new Error('--segment invalid');
}
const pool = getPool();
try {
  const binding = await findEnabledWmsContext(pool, {
    providerCode,
    sourceAccountId: option(argv, 'source-account-id'),
    shopId: option(argv, 'shop-id'),
  });
  const rows = (await pool.query(
    `SELECT b.external_warehouse_id, w.name,
            count(*)::int AS balance_rows,
            sum(b.on_hand_quantity)::numeric AS on_hand_quantity
       FROM wms.inventory_balance_current_v1 b
       LEFT JOIN LATERAL (
         SELECT name FROM wms.warehouse_current_v1 w
          WHERE w.source_account_id = b.source_account_id
            AND w.external_warehouse_id = b.external_warehouse_id
          ORDER BY w.fetched_at DESC LIMIT 1
       ) w ON true
      WHERE b.source_account_id = $1::uuid
      GROUP BY b.external_warehouse_id, w.name
      ORDER BY b.external_warehouse_id`,
    [binding.sourceAccountId],
  )).rows;
  const warehouses = [];
  for (const row of rows) {
    const existing = await pool.query(
      `SELECT authority_id::text, status FROM wms.inventory_authority
        WHERE shop_id = $1 AND provider_code = $2
          AND source_account_id = $3::uuid
          AND external_warehouse_id = $4
          AND inventory_segment = $5
          AND status IN ('proposed', 'approved') AND valid_to IS NULL
        ORDER BY valid_from DESC LIMIT 1`,
      [binding.shopId, providerCode, binding.sourceAccountId,
        row.external_warehouse_id, segment],
    );
    if (existing.rows[0]) {
      warehouses.push({
        externalWarehouseId: row.external_warehouse_id,
        warehouseName: row.name,
        authorityId: existing.rows[0].authority_id,
        status: existing.rows[0].status,
        created: false,
      });
      continue;
    }
    const inserted = await pool.query(
      `INSERT INTO wms.inventory_authority (
         shop_id, physical_warehouse_id, inventory_segment, provider_code,
         source_account_id, external_warehouse_id, valid_from, status, reason
       ) VALUES ($1, NULL, $2, $3, $4::uuid, $5, now(), 'proposed', $6)
       RETURNING authority_id::text`,
      [
        binding.shopId,
        segment,
        providerCode,
        binding.sourceAccountId,
        row.external_warehouse_id,
        `Official current inventory warehouse: ${row.name ?? 'unnamed'}; `
          + `${row.balance_rows} balances; on_hand=${row.on_hand_quantity}. `
          + 'Requires owner review before approval.',
      ],
    );
    warehouses.push({
      externalWarehouseId: row.external_warehouse_id,
      warehouseName: row.name,
      authorityId: inserted.rows[0].authority_id,
      status: 'proposed',
      created: true,
    });
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    providerCode,
    sourceAccountId: binding.sourceAccountId,
    segment,
    warehouses,
  })}\n`);
} finally {
  await closePool();
}
