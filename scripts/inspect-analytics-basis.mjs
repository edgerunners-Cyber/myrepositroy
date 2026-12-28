import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
const shopSql = `(SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG' LIMIT 1)`;

try {
  const orderShape = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, order_id)
             shop_id, order_id, record_hash, status, order_type, currency,
             paid_at, source_created_at, is_sample_order, is_replacement_order,
             line_item_count
      FROM core.order_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT status, order_type, currency,
           count(*)::int AS orders,
           count(*) FILTER (WHERE paid_at IS NULL)::int AS without_paid_at,
           count(*) FILTER (WHERE is_sample_order)::int AS sample_orders,
           count(*) FILTER (WHERE is_replacement_order)::int AS replacement_orders,
           min(paid_at) AS first_paid_at, max(paid_at) AS last_paid_at
    FROM latest
    GROUP BY status, order_type, currency
    ORDER BY orders DESC
  `);

  const lineVersion = await pool.query(`
    WITH latest_orders AS (
      SELECT DISTINCT ON (shop_id, order_id)
             shop_id, order_id, record_hash, status
      FROM core.order_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC
    ), latest_lines AS (
      SELECT DISTINCT ON (shop_id, order_id, line_item_id)
             shop_id, order_id, line_item_id, order_record_hash, sku_id,
             original_price_minor, sale_price_minor
      FROM core.order_line_item_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, line_item_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT count(*)::int AS lines,
           count(*) FILTER (WHERE orders.order_id IS NULL)::int AS missing_order,
           count(*) FILTER (
             WHERE lines.order_record_hash = orders.record_hash
           )::int AS matching_latest_order_hash,
           count(*) FILTER (
             WHERE orders.status = 'COMPLETED'
           )::int AS completed_order_lines
    FROM latest_lines AS lines
    LEFT JOIN latest_orders AS orders
      ON orders.shop_id = lines.shop_id AND orders.order_id = lines.order_id
  `);

  const orderLineAggregate = await pool.query(`
    WITH latest_orders AS (
      SELECT DISTINCT ON (shop_id, order_id)
             *
      FROM core.order_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC
    ), latest_lines AS (
      SELECT DISTINCT ON (shop_id, order_id, line_item_id)
             *
      FROM core.order_line_item_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, line_item_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), grouped AS (
      SELECT shop_id, order_id,
             count(*)::int AS lines,
             sum(original_price_minor)::bigint AS original_price_minor,
             sum(sale_price_minor)::bigint AS sale_price_minor,
             sum(platform_discount_minor)::bigint AS platform_discount_minor,
             sum(seller_discount_minor)::bigint AS seller_discount_minor,
             sum(buyer_service_fee_minor)::bigint AS buyer_service_fee_minor,
             sum(shipping_vat_amount_minor)::bigint AS shipping_vat_minor
      FROM latest_lines
      GROUP BY shop_id, order_id
    )
    SELECT orders.status,
           count(*)::int AS orders,
           sum(grouped.lines)::int AS lines,
           sum(orders.line_item_count)::int AS declared_lines,
           sum(grouped.original_price_minor)::text AS line_original_price,
           sum(orders.payment_original_total_product_price_minor)::text AS order_original_product_price,
           sum(grouped.sale_price_minor)::text AS line_sale_price,
           sum(orders.payment_sub_total_minor)::text AS order_payment_subtotal,
           sum(grouped.platform_discount_minor)::text AS line_platform_discount,
           sum(orders.payment_platform_discount_minor)::text AS order_platform_discount,
           sum(grouped.seller_discount_minor)::text AS line_seller_discount,
           sum(orders.payment_seller_discount_minor)::text AS order_seller_discount,
           sum(grouped.buyer_service_fee_minor)::text AS line_buyer_service_fee,
           sum(orders.payment_buyer_service_fee_minor)::text AS order_buyer_service_fee,
           sum(grouped.shipping_vat_minor)::text AS line_shipping_vat,
           sum(orders.payment_shipping_fee_tax_minor)::text AS order_shipping_vat
    FROM latest_orders AS orders
    LEFT JOIN grouped
      ON grouped.shop_id = orders.shop_id AND grouped.order_id = orders.order_id
    GROUP BY orders.status
    ORDER BY orders DESC
  `);

  const statementScope = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id)
             statement_id, payment_status, statement_at, payment_at,
             settlement_amount_minor
      FROM core.finance_statement_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, statement_id, fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT payment_status, count(*)::int AS statements,
           min(statement_at) AS first_statement_at,
           max(statement_at) AS last_statement_at,
           min(payment_at) AS first_payment_at,
           max(payment_at) AS last_payment_at,
           sum(settlement_amount_minor)::text AS settlement_minor
    FROM latest
    GROUP BY payment_status
    ORDER BY payment_status
  `);

  const financialScope = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, transaction_id)
             transaction_type, status, occurred_at, amount_minor
      FROM core.finance_transaction_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT transaction_type, status, count(*)::int AS rows,
           min(occurred_at) AS first_at, max(occurred_at) AS last_at,
           sum(amount_minor)::text AS amount_minor
    FROM latest
    GROUP BY transaction_type, status
    ORDER BY transaction_type, status
  `);

  const settlementCoverage = await pool.query(`
    WITH latest_orders AS (
      SELECT DISTINCT ON (shop_id, order_id)
             shop_id, order_id, status
      FROM core.order_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC
    ), latest_transactions AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             shop_id, statement_id, transaction_id, transaction_type, order_id,
             settlement_amount_minor, revenue_amount_minor
      FROM core.finance_statement_transaction_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), line_counts AS (
      SELECT shop_id, order_id, count(*)::int AS lines
      FROM (
        SELECT DISTINCT ON (shop_id, order_id, line_item_id)
               shop_id, order_id, line_item_id
        FROM core.order_line_item_snapshot
        WHERE shop_id = ${shopSql}
        ORDER BY shop_id, order_id, line_item_id,
                 fetched_at DESC, created_at DESC, record_hash DESC
      ) AS latest_lines
      GROUP BY shop_id, order_id
    )
    SELECT transactions.transaction_type,
           count(*)::int AS transactions,
           count(*) FILTER (WHERE orders.order_id IS NULL)::int AS unmatched_transactions,
           count(*) FILTER (WHERE lines.lines IS NULL)::int AS without_lines,
           count(*) FILTER (WHERE lines.lines = 1)::int AS single_line_transactions,
           count(*) FILTER (WHERE lines.lines > 1)::int AS multi_line_transactions,
           count(DISTINCT transactions.order_id)::int AS distinct_orders,
           sum(transactions.settlement_amount_minor)::text AS settlement_minor,
           sum(transactions.settlement_amount_minor)
             FILTER (WHERE orders.order_id IS NULL)::text AS unmatched_settlement_minor,
           sum(transactions.revenue_amount_minor)::text AS revenue_minor
    FROM latest_transactions AS transactions
    LEFT JOIN latest_orders AS orders
      ON orders.shop_id = transactions.shop_id
     AND orders.order_id = transactions.order_id
    LEFT JOIN line_counts AS lines
      ON lines.shop_id = transactions.shop_id
     AND lines.order_id = transactions.order_id
    GROUP BY transactions.transaction_type
    ORDER BY transactions DESC
  `);

  const shippingLeaves = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             payload
      FROM core.finance_statement_transaction_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), parts AS (
      SELECT item.key, NULLIF(item.value #>> '{}', '')::numeric AS amount
      FROM latest,
           LATERAL jsonb_each(payload->'shipping_cost_breakdown') AS item
      WHERE jsonb_typeof(item.value) = 'string'
    )
    SELECT key, round(sum(amount) * 100)::text AS sum_minor,
           count(*) FILTER (WHERE amount <> 0)::int AS nonzero_rows
    FROM parts
    GROUP BY key
    HAVING sum(amount) <> 0
    ORDER BY abs(sum(amount)) DESC
  `);

  const lineShape = await pool.query(`
    WITH latest_lines AS (
      SELECT DISTINCT ON (shop_id, order_id, line_item_id)
             payload, is_gift
      FROM core.order_line_item_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, line_item_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT
      count(*)::int AS lines,
      count(*) FILTER (WHERE is_gift)::int AS gift_lines,
      count(*) FILTER (WHERE payload ? 'quantity')::int AS with_quantity,
      min(NULLIF(payload->>'quantity', '')::numeric)::text AS min_quantity,
      max(NULLIF(payload->>'quantity', '')::numeric)::text AS max_quantity,
      sum(NULLIF(payload->>'quantity', '')::numeric)::text AS sum_quantity
    FROM latest_lines
  `);

  const lineKeys = await pool.query(`
    WITH latest_lines AS (
      SELECT DISTINCT ON (shop_id, order_id, line_item_id)
             payload
      FROM core.order_line_item_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, order_id, line_item_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT key, jsonb_typeof(value) AS value_type, count(*)::int AS rows
    FROM latest_lines, LATERAL jsonb_each(payload) AS item(key, value)
    GROUP BY key, jsonb_typeof(value)
    ORDER BY key, value_type
  `);

  const statementTransactionStatus = await pool.query(`
    WITH latest_statements AS (
      SELECT DISTINCT ON (shop_id, statement_id)
             shop_id, statement_id, payment_status
      FROM core.finance_statement_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, statement_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    ), latest_transactions AS (
      SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
             shop_id, statement_id, transaction_id, settlement_amount_minor
      FROM core.finance_statement_transaction_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, statement_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT statements.payment_status,
           count(*)::int AS transactions,
           count(DISTINCT statements.statement_id)::int AS statements,
           sum(transactions.settlement_amount_minor)::text AS settlement_minor
    FROM latest_transactions AS transactions
    JOIN latest_statements AS statements
      ON statements.shop_id = transactions.shop_id
     AND statements.statement_id = transactions.statement_id
    GROUP BY statements.payment_status
    ORDER BY statements.payment_status
  `);

  const returns = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, return_id)
             return_type, return_status, refund_amount_minor, source_created_at
      FROM core.return_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, return_id, fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT return_type, return_status, count(*)::int AS returns,
           min(source_created_at) AS first_created_at,
           max(source_created_at) AS last_created_at,
           sum(refund_amount_minor)::text AS refund_minor
    FROM latest
    GROUP BY return_type, return_status
    ORDER BY returns DESC
  `);

  const unsettled = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (shop_id, transaction_id)
             transaction_type, status, currency,
             estimated_settlement_amount_minor,
             estimated_revenue_amount_minor,
             estimated_fee_tax_amount_minor,
             estimated_shipping_cost_amount_minor,
             order_created_at
      FROM core.finance_unsettled_transaction_snapshot
      WHERE shop_id = ${shopSql}
      ORDER BY shop_id, transaction_id,
               fetched_at DESC, created_at DESC, record_hash DESC
    )
    SELECT transaction_type, status, currency, count(*)::int AS rows,
           min(order_created_at) AS first_order_at,
           max(order_created_at) AS last_order_at,
           sum(estimated_settlement_amount_minor)::text AS estimated_settlement_minor,
           sum(estimated_revenue_amount_minor)::text AS estimated_revenue_minor,
           sum(estimated_fee_tax_amount_minor)::text AS estimated_fee_tax_minor,
           sum(estimated_shipping_cost_amount_minor)::text AS estimated_shipping_minor
    FROM latest
    GROUP BY transaction_type, status, currency
    ORDER BY rows DESC
  `);

  console.log(JSON.stringify({
    orderShape: orderShape.rows,
    lineVersion: lineVersion.rows[0],
    orderLineAggregate: orderLineAggregate.rows,
    statementScope: statementScope.rows,
    financialScope: financialScope.rows,
    settlementCoverage: settlementCoverage.rows,
    shippingLeaves: shippingLeaves.rows,
    lineShape: lineShape.rows[0],
    lineKeys: lineKeys.rows,
    statementTransactionStatus: statementTransactionStatus.rows,
    returns: returns.rows,
    unsettled: unsettled.rows,
  }, null, 2));
} finally {
  await closePool();
}
