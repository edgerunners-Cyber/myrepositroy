import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();

try {
  const result = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             shop_id, statement_id, transaction_id, transaction_type, payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT 'root' AS scope, transaction_type, key, count(*)::int AS rows
    FROM latest, LATERAL jsonb_object_keys(payload) AS key
    GROUP BY transaction_type, key

    UNION ALL

    SELECT 'settlement_info' AS scope, transaction_type, key, count(*)::int AS rows
    FROM latest,
         LATERAL jsonb_object_keys(payload->'settlement_info') AS key
    WHERE jsonb_typeof(payload->'settlement_info') = 'object'
    GROUP BY transaction_type, key

    ORDER BY scope, transaction_type, key
  `);

  const nested = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             transaction_type, payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), components AS (
      SELECT transaction_type, component, payload->component AS value
      FROM latest,
           unnest(ARRAY[
             'revenue_breakdown',
             'fee_tax_breakdown',
             'shipping_cost_breakdown',
             'supplementary_component'
           ]) AS component
    )
    SELECT components.component, item.key,
           jsonb_typeof(item.value) AS value_type, count(*)::int AS rows
    FROM components,
         LATERAL jsonb_each(
           CASE WHEN jsonb_typeof(components.value) = 'object'
                THEN components.value ELSE '{}'::jsonb END
         ) AS item
    GROUP BY components.component, item.key, jsonb_typeof(item.value)
    ORDER BY components.component, item.key
  `);

  const leaves = await pool.query(`
    WITH RECURSIVE latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             transaction_type, payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), roots AS (
      SELECT transaction_type, component,
             payload->component AS value
      FROM latest,
           unnest(ARRAY[
             'revenue_breakdown',
             'fee_tax_breakdown',
             'shipping_cost_breakdown',
             'supplementary_component'
           ]) AS component
      WHERE jsonb_typeof(payload->component) = 'object'
    ), tree AS (
      SELECT transaction_type, component, component AS path, value
      FROM roots

      UNION ALL

      SELECT tree.transaction_type, tree.component,
             tree.path || '.' || item.key, item.value
      FROM tree,
           LATERAL jsonb_each(
             CASE WHEN jsonb_typeof(tree.value) = 'object'
                  THEN tree.value ELSE '{}'::jsonb END
           ) AS item
    )
    SELECT component, path, jsonb_typeof(value) AS value_type,
           count(*)::int AS rows,
           count(*) FILTER (
             WHERE value #>> '{}' NOT IN ('', '0', '0.00', '0.0', 'null')
               AND value <> 'null'::jsonb
           )::int AS nonzero_shape_rows
    FROM tree
    WHERE jsonb_typeof(value) <> 'object'
    GROUP BY component, path, jsonb_typeof(value)
    ORDER BY component, path
  `);

  console.log(JSON.stringify({
    keys: result.rows,
    nested: nested.rows,
    leaves: leaves.rows,
  }, null, 2));
} finally {
  await closePool();
}
