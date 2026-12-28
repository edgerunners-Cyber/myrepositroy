import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();

async function rows(sql) {
  return (await pool.query(sql)).rows;
}

try {
  const [
    orders,
    statements,
    statementTransactions,
    unsettled,
    financeTransactions,
    returns,
    lineItems,
  ] = await Promise.all([
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, order_id)
               shop_id, order_id, status, order_type, currency, paid_at,
               payment_total_amount_minor, payment_sub_total_minor,
               payment_platform_discount_minor, payment_seller_discount_minor,
               payment_shipping_fee_minor, payment_buyer_service_fee_minor
        FROM core.order_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT status, currency, count(*)::int AS orders,
             min(paid_at) AS first_paid_at, max(paid_at) AS last_paid_at,
             sum(payment_total_amount_minor)::text AS payment_total_minor,
             sum(payment_sub_total_minor)::text AS payment_subtotal_minor,
             sum(payment_platform_discount_minor)::text AS platform_discount_minor,
             sum(payment_seller_discount_minor)::text AS seller_discount_minor,
             sum(payment_shipping_fee_minor)::text AS shipping_minor,
             sum(payment_buyer_service_fee_minor)::text AS buyer_service_fee_minor
      FROM latest
      GROUP BY status, currency
      ORDER BY orders DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, statement_id)
               *
        FROM core.finance_statement_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, statement_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, payment_status, count(*)::int AS statements,
             min(statement_at) AS first_statement_at, max(statement_at) AS last_statement_at,
             sum(settlement_amount_minor)::text AS settlement_minor,
             sum(revenue_amount_minor)::text AS revenue_minor,
             sum(fee_amount_minor)::text AS fee_minor,
             sum(adjustment_amount_minor)::text AS adjustment_minor,
             sum(net_sales_amount_minor)::text AS net_sales_minor,
             sum(shipping_cost_amount_minor)::text AS shipping_cost_minor
      FROM latest
      GROUP BY currency, payment_status
      ORDER BY statements DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
               *
        FROM core.finance_statement_transaction_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, statement_id, transaction_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, transaction_type, count(*)::int AS transactions,
             count(DISTINCT statement_id)::int AS statements,
             count(DISTINCT order_id)::int AS orders,
             min(order_created_at) AS first_order_at,
             max(order_created_at) AS last_order_at,
             sum(settlement_amount_minor)::text AS settlement_minor,
             sum(revenue_amount_minor)::text AS revenue_minor,
             sum(adjustment_amount_minor)::text AS adjustment_minor,
             sum(shipping_cost_amount_minor)::text AS shipping_cost_minor,
             sum(fee_tax_amount_minor)::text AS fee_tax_minor
      FROM latest
      GROUP BY currency, transaction_type
      ORDER BY transactions DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, transaction_id)
               *
        FROM core.finance_unsettled_transaction_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, transaction_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, transaction_type, status, count(*)::int AS transactions,
             min(order_created_at) AS first_order_at, max(order_created_at) AS last_order_at,
             sum(estimated_settlement_amount_minor)::text AS estimated_settlement_minor,
             sum(estimated_revenue_amount_minor)::text AS estimated_revenue_minor,
             sum(estimated_adjustment_amount_minor)::text AS estimated_adjustment_minor,
             sum(estimated_fee_tax_amount_minor)::text AS estimated_fee_tax_minor,
             sum(estimated_shipping_cost_amount_minor)::text AS estimated_shipping_cost_minor
      FROM latest
      GROUP BY currency, transaction_type, status
      ORDER BY transactions DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, transaction_id)
               *
        FROM core.finance_transaction_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, transaction_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, transaction_type, status, count(*)::int AS transactions,
             min(occurred_at) AS first_occurred_at, max(occurred_at) AS last_occurred_at,
             sum(amount_minor)::text AS amount_minor
      FROM latest
      GROUP BY currency, transaction_type, status
      ORDER BY transactions DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, return_id)
               *
        FROM core.return_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, return_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, return_type, return_status, count(*)::int AS returns,
             min(source_created_at) AS first_return_at, max(source_created_at) AS last_return_at,
             sum(refund_amount_minor)::text AS refund_minor,
             sum(refund_subtotal_minor)::text AS refund_subtotal_minor,
             sum(refund_shipping_fee_minor)::text AS refund_shipping_minor,
             sum(refund_tax_minor)::text AS refund_tax_minor,
             sum(seller_paid_return_shipping_fee_minor)::text AS seller_return_shipping_minor
      FROM latest
      GROUP BY currency, return_type, return_status
      ORDER BY returns DESC
    `),
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (shop_id, order_id, line_item_id)
               *
        FROM core.order_line_item_snapshot
        WHERE shop_id = (SELECT shop_id FROM meta.authorized_shop WHERE selected AND authorized AND region = 'SG')
        ORDER BY shop_id, order_id, line_item_id, fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT currency, count(*)::int AS line_items,
             count(DISTINCT sku_id)::int AS skus,
             sum(sale_price_minor)::text AS sale_price_minor,
             sum(platform_discount_minor)::text AS platform_discount_minor,
             sum(seller_discount_minor)::text AS seller_discount_minor,
             sum(buyer_service_fee_minor)::text AS buyer_service_fee_minor
      FROM latest
      GROUP BY currency
    `),
  ]);

  console.log(JSON.stringify({
    orders,
    statements,
    statementTransactions,
    unsettled,
    financeTransactions,
    returns,
    lineItems,
  }, null, 2));
} finally {
  await closePool();
}
