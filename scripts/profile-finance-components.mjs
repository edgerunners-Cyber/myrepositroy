import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();

try {
  const currencies = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             currency, transaction_type
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT currency, transaction_type, count(*)::int AS rows
    FROM latest
    GROUP BY currency, transaction_type
    ORDER BY currency, transaction_type
  `);

  const leaves = await pool.query(`
    WITH RECURSIVE latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             transaction_type, currency, payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), roots AS (
      SELECT transaction_type, component, payload->component AS value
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
    SELECT component, path,
           count(*) FILTER (
             WHERE NULLIF(value #>> '{}', '')::numeric <> 0
           )::int AS nonzero_rows,
           round(sum(NULLIF(value #>> '{}', '')::numeric) * 100)::text AS sum_minor,
           round(min(NULLIF(value #>> '{}', '')::numeric) * 100)::text AS min_minor,
           round(max(NULLIF(value #>> '{}', '')::numeric) * 100)::text AS max_minor
    FROM tree
    WHERE jsonb_typeof(value) = 'string'
      AND value #>> '{}' ~ '^-?[0-9]+([.][0-9]+)?$'
    GROUP BY component, path
    HAVING sum(NULLIF(value #>> '{}', '')::numeric) <> 0
    ORDER BY component, path
  `);

  const reconciliation = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             transaction_type, settlement_amount_minor, revenue_amount_minor,
             adjustment_amount_minor, shipping_cost_amount_minor,
             fee_tax_amount_minor, payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), sums AS (
      SELECT transaction_type,
             count(*)::int AS rows,
             sum((SELECT round(sum(NULLIF(item.value #>> '{}', '')::numeric) * 100)
                  FROM jsonb_each(
                    CASE WHEN jsonb_typeof(payload->'revenue_breakdown') = 'object'
                         THEN payload->'revenue_breakdown' ELSE '{}'::jsonb END
                  ) AS item))::bigint AS revenue_breakdown_minor,
             sum((SELECT round(sum(NULLIF(item.value #>> '{}', '')::numeric) * 100)
                  FROM jsonb_each(
                    CASE WHEN jsonb_typeof(payload->'fee_tax_breakdown') = 'object'
                         THEN payload->'fee_tax_breakdown' ELSE '{}'::jsonb END
                  ) AS item
                  WHERE jsonb_typeof(item.value) = 'string'))::bigint AS fee_tax_breakdown_minor,
             sum((SELECT round(sum(NULLIF(item.value #>> '{}', '')::numeric) * 100)
                  FROM jsonb_each(
                    CASE WHEN jsonb_typeof(payload->'shipping_cost_breakdown') = 'object'
                         THEN payload->'shipping_cost_breakdown' ELSE '{}'::jsonb END
                  ) AS item
                  WHERE jsonb_typeof(item.value) = 'string'))::bigint AS shipping_breakdown_minor,
             sum(revenue_amount_minor)::bigint AS revenue_minor,
             sum(fee_tax_amount_minor)::bigint AS fee_tax_minor,
             sum(shipping_cost_amount_minor)::bigint AS shipping_minor,
             sum(adjustment_amount_minor)::bigint AS adjustment_minor,
             sum(settlement_amount_minor)::bigint AS settlement_minor,
             sum(revenue_amount_minor + adjustment_amount_minor
                 + shipping_cost_amount_minor + fee_tax_amount_minor)::bigint AS calculated_minor
      FROM latest
      GROUP BY transaction_type
    )
    SELECT transaction_type, rows,
           revenue_breakdown_minor::text, revenue_minor::text,
           (revenue_breakdown_minor - revenue_minor)::text AS revenue_delta_minor,
           fee_tax_breakdown_minor::text, fee_tax_minor::text,
           (fee_tax_breakdown_minor - fee_tax_minor)::text AS fee_tax_delta_minor,
           shipping_breakdown_minor::text, shipping_minor::text,
           (shipping_breakdown_minor - shipping_minor)::text AS shipping_delta_minor,
           adjustment_minor::text, settlement_minor::text,
           calculated_minor::text,
           (calculated_minor - settlement_minor)::text AS settlement_delta_minor
    FROM sums
    ORDER BY transaction_type
  `);

  const nestedFeeTax = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             payload
      FROM core.finance_statement_transaction_snapshot
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), parts AS (
      SELECT item.key AS bucket, amount
      FROM latest,
           LATERAL jsonb_each(
             CASE WHEN jsonb_typeof(payload->'fee_tax_breakdown') = 'object'
                  THEN payload->'fee_tax_breakdown' ELSE '{}'::jsonb END
           ) AS item(key, value),
           LATERAL jsonb_each(
             CASE WHEN jsonb_typeof(item.value) = 'object'
                  THEN item.value ELSE '{}'::jsonb END
           ) AS leaf(key, value),
           LATERAL (SELECT NULLIF(leaf.value #>> '{}', '')::numeric AS amount) AS parsed
    )
    SELECT bucket, round(sum(amount) * 100)::text AS sum_minor,
           count(*) FILTER (WHERE amount <> 0)::int AS nonzero_rows
    FROM parts
    GROUP BY bucket
    ORDER BY bucket
  `);

  console.log(JSON.stringify({
    currencies: currencies.rows,
    reconciliation: reconciliation.rows,
    nestedFeeTax: nestedFeeTax.rows,
    topLeaves: leaves.rows.filter((row) =>
      row.component !== 'shipping_cost_breakdown'
      && row.component !== 'fee_tax_breakdown'
      && row.component !== 'supplementary_component'),
    nonzeroLeafCount: leaves.rows.length,
    largestLeaves: leaves.rows
      .filter((row) => row.component === 'fee_tax_breakdown')
      .sort((a, b) => Math.abs(Number(b.sum_minor)) - Math.abs(Number(a.sum_minor)))
      .slice(0, 20),
  }, null, 2));
} finally {
  await closePool();
}
