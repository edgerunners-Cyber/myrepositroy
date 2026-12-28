import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();

try {
  const { rows } = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, order_id)
             shop_id, order_id, status, payload
      FROM core.order_snapshot
      WHERE shop_id = (
        SELECT shop_id FROM meta.authorized_shop
        WHERE selected AND authorized AND region = 'SG'
      )
      ORDER BY shop_id, order_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT item.key,
           count(*)::int AS orders,
           count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_orders
    FROM latest
    CROSS JOIN LATERAL jsonb_object_keys(payload) AS item(key)
    GROUP BY item.key
    ORDER BY item.key
  `);
  const { rows: cancellationReasons } = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, order_id)
             shop_id, order_id, status, paid_at, payload
      FROM core.order_snapshot
      WHERE shop_id = (
        SELECT shop_id FROM meta.authorized_shop
        WHERE selected AND authorized AND region = 'SG'
      )
      ORDER BY shop_id, order_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT payload->>'cancel_reason' AS cancel_reason,
           payload->>'cancellation_initiator' AS cancellation_initiator,
           paid_at IS NOT NULL AS had_paid_at,
           count(*)::int AS orders
    FROM latest
    WHERE status = 'CANCELLED'
    GROUP BY 1, 2, 3
    ORDER BY orders DESC, cancel_reason, cancellation_initiator, had_paid_at
  `);

  console.log(JSON.stringify({
    matching_keys: rows.filter((row) =>
      /cancel|reason|refund|return|close|fail|status/i.test(row.key)),
    cancellation_reasons: cancellationReasons,
    all_keys: rows.map((row) => row.key),
  }, null, 2));
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
