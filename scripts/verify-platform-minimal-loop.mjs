import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
const checks = [];

function text(value) {
  return value === null || value === undefined ? null : String(value);
}

function equal(label, actual, expected) {
  const normalizedActual = text(actual);
  const normalizedExpected = text(expected);
  const passed = normalizedActual === normalizedExpected;
  checks.push({
    label,
    passed,
    actual: normalizedActual,
    expected: normalizedExpected,
  });
}

async function one(sql, params = []) {
  const result = await pool.query(sql, params);
  if (result.rowCount !== 1) {
    throw new Error(`expected one row, received ${result.rowCount}`);
  }
  return result.rows[0];
}

try {
  const shop = await one(`
    SELECT shop_id, region, shop_name
    FROM meta.authorized_shop
    WHERE selected AND authorized AND region = 'SG'
  `);

  const orderCounts = await one(
    `
      SELECT
        count(*)::int AS latest_orders,
        count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_orders,
        count(*) FILTER (
          WHERE is_commercial_completed
        )::int AS completed_commercial_orders,
        count(*) FILTER (
          WHERE status = 'COMPLETED' AND is_sample_order
        )::int AS completed_sample_orders,
        count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_orders,
        count(*) FILTER (
          WHERE status = 'CANCELLED' AND NOT is_sample_order
        )::int AS cancelled_commercial_orders,
        count(*) FILTER (
          WHERE status = 'CANCELLED' AND is_sample_order
        )::int AS cancelled_sample_orders
      FROM mart.order_latest
      WHERE shop_id = $1
    `,
    [shop.shop_id],
  );
  equal('latest_orders', orderCounts.latest_orders, 24553);
  equal('completed_orders', orderCounts.completed_orders, 18872);
  equal(
    'completed_commercial_orders',
    orderCounts.completed_commercial_orders,
    18746,
  );
  equal(
    'completed_sample_orders',
    orderCounts.completed_sample_orders,
    126,
  );
  equal('cancelled_orders', orderCounts.cancelled_orders, 5640);
  equal(
    'cancelled_commercial_orders',
    orderCounts.cancelled_commercial_orders,
    5635,
  );
  equal(
    'cancelled_sample_orders',
    orderCounts.cancelled_sample_orders,
    5,
  );

  const orderLineReconciliation = await one(
    `
      WITH orders AS (
        SELECT shop_id, order_id, currency, payment_sub_total_minor
        FROM mart.order_latest
        WHERE shop_id = $1 AND status = 'COMPLETED'
      ), lines AS (
        SELECT shop_id, order_id, currency,
               sum(sale_price_minor)::bigint AS line_subtotal_minor,
               count(*)::int AS line_count
        FROM mart.order_line_latest
        WHERE shop_id = $1
        GROUP BY shop_id, order_id, currency
      )
      SELECT count(*)::int AS compared_orders,
             coalesce(sum(o.payment_sub_total_minor), 0)::text
               AS order_subtotal_minor,
             coalesce(sum(l.line_subtotal_minor), 0)::text
               AS line_subtotal_minor,
             count(*) FILTER (
               WHERE l.order_id IS NULL
                  OR l.line_subtotal_minor IS DISTINCT FROM
                     o.payment_sub_total_minor
             )::int AS mismatched_orders,
             count(*) FILTER (
               WHERE o.currency IS DISTINCT FROM l.currency
             )::int AS currency_mismatch_orders
      FROM orders AS o
      LEFT JOIN lines AS l
        ON l.shop_id = o.shop_id
       AND l.order_id = o.order_id
    `,
    [shop.shop_id],
  );
  equal(
    'completed_order_line_mismatched_orders',
    orderLineReconciliation.mismatched_orders,
    0,
  );
  equal(
    'completed_order_line_currency_mismatch_orders',
    orderLineReconciliation.currency_mismatch_orders,
    0,
  );
  equal(
    'completed_order_subtotal_equals_line_subtotal',
    BigInt(orderLineReconciliation.order_subtotal_minor)
      - BigInt(orderLineReconciliation.line_subtotal_minor),
    0,
  );

  const financeTotals = await pool.query(
    `
      SELECT payment_status,
             count(*)::int AS transactions,
             count(DISTINCT statement_id)::int AS statements,
             count(DISTINCT currency)::int AS currencies,
             coalesce(sum(revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(shipping_cost_amount_minor), 0)::text
               AS shipping_minor,
             coalesce(sum(adjustment_amount_minor), 0)::text
               AS adjustment_minor,
             coalesce(sum(settlement_amount_minor), 0)::text
               AS settlement_minor,
             coalesce(sum(
               revenue_amount_minor + fee_tax_amount_minor
               + shipping_cost_amount_minor + adjustment_amount_minor
               - settlement_amount_minor
             ), 0)::text AS bridge_delta_minor
      FROM mart.finance_statement_transaction_latest
      WHERE shop_id = $1
      GROUP BY payment_status
      ORDER BY payment_status
    `,
    [shop.shop_id],
  );
  const paid = financeTotals.rows.find(
    (row) => row.payment_status === 'PAID',
  );
  const processing = financeTotals.rows.find(
    (row) => row.payment_status === 'PROCESSING',
  );
  if (!paid || !processing || financeTotals.rowCount !== 2) {
    throw new Error('finance payment statuses are not exactly PAID and PROCESSING');
  }
  equal('paid_finance_transactions', paid.transactions, 11587);
  equal('paid_finance_statements', paid.statements, 527);
  equal('paid_finance_currencies', paid.currencies, 1);
  equal('paid_revenue_minor', paid.revenue_minor, 86546736);
  equal('paid_fee_tax_minor', paid.fee_tax_minor, -29663024);
  equal('paid_shipping_minor', paid.shipping_minor, -2367826);
  equal('paid_adjustment_minor', paid.adjustment_minor, 146720);
  equal('paid_settlement_minor', paid.settlement_minor, 54662606);
  equal('paid_amount_bridge_delta_minor', paid.bridge_delta_minor, 0);
  equal(
    'processing_finance_transactions',
    processing.transactions,
    413,
  );
  equal('processing_finance_statements', processing.statements, 47);
  equal('processing_settlement_excluded_minor', processing.settlement_minor, 0);
  equal(
    'processing_amount_bridge_delta_minor',
    processing.bridge_delta_minor,
    0,
  );

  const componentReconciliation = await pool.query(
    `
      SELECT component_group,
             coalesce(sum(amount_minor), 0)::text AS component_minor
      FROM mart.finance_statement_component_latest
      WHERE shop_id = $1 AND payment_status = 'PAID'
      GROUP BY component_group
      ORDER BY component_group
    `,
    [shop.shop_id],
  );
  const componentByGroup = Object.fromEntries(
    componentReconciliation.rows.map((row) => [
      row.component_group,
      row.component_minor,
    ]),
  );
  equal(
    'paid_revenue_component_delta_minor',
    BigInt(componentByGroup.revenue || '0') - BigInt(paid.revenue_minor),
    0,
  );
  equal(
    'paid_fee_tax_component_delta_minor',
    BigInt(componentByGroup.fee_tax || '0') - BigInt(paid.fee_tax_minor),
    0,
  );
  equal(
    'paid_shipping_component_delta_minor',
    BigInt(componentByGroup.shipping || '0') - BigInt(paid.shipping_minor),
    0,
  );

  const unsettled = await one(
    `
      SELECT count(*)::int AS transactions,
             count(DISTINCT transaction_type)::int AS transaction_types,
             coalesce(sum(estimated_settlement_amount_minor), 0)::text
               AS estimated_settlement_minor,
             coalesce(sum(estimated_revenue_amount_minor), 0)::text
               AS estimated_revenue_minor,
             coalesce(sum(estimated_fee_tax_amount_minor), 0)::text
               AS estimated_fee_tax_minor,
             coalesce(sum(estimated_shipping_cost_amount_minor), 0)::text
               AS estimated_shipping_minor
      FROM mart.unsettled_transaction_latest
      WHERE shop_id = $1
        AND transaction_type = 'ORDER'
        AND status = 'UNSETTLED'
    `,
    [shop.shop_id],
  );
  equal('unsettled_order_transactions', unsettled.transactions, 31);
  equal('unsettled_transaction_types', unsettled.transaction_types, 1);
  equal(
    'unsettled_estimated_settlement_minor',
    unsettled.estimated_settlement_minor,
    236188,
  );
  equal(
    'unsettled_estimated_revenue_minor',
    unsettled.estimated_revenue_minor,
    413200,
  );
  equal(
    'unsettled_estimated_fee_tax_minor',
    unsettled.estimated_fee_tax_minor,
    -176438,
  );
  equal(
    'unsettled_estimated_shipping_minor',
    unsettled.estimated_shipping_minor,
    -574,
  );

  const refunds = await pool.query(
    `
      SELECT return_type,
             count(*)::int AS completed_refunds,
             coalesce(sum(refund_amount_minor), 0)::text AS refund_minor
      FROM mart.completed_refund_latest
      WHERE shop_id = $1
      GROUP BY return_type
      ORDER BY return_type
    `,
    [shop.shop_id],
  );
  const refundByType = Object.fromEntries(
    refunds.rows.map((row) => [row.return_type, row]),
  );
  equal(
    'completed_return_and_refunds',
    refundByType.RETURN_AND_REFUND?.completed_refunds,
    102,
  );
  equal(
    'completed_return_and_refund_minor',
    refundByType.RETURN_AND_REFUND?.refund_minor,
    900195,
  );
  equal('completed_refunds', refundByType.REFUND?.completed_refunds, 65);
  equal(
    'completed_refund_minor',
    refundByType.REFUND?.refund_minor,
    331143,
  );
  equal('completed_refund_total_minor', refunds.rows.reduce(
    (sum, row) => sum + BigInt(row.refund_minor),
    0n,
  ), 1231338);

  const refundScopeViolations = await one(
    `
      SELECT count(*)::int AS violations
      FROM mart.completed_refund_latest
      WHERE shop_id = $1
        AND (
          return_status <> 'RETURN_OR_REFUND_REQUEST_COMPLETE'
          OR return_type NOT IN ('RETURN_AND_REFUND', 'REFUND')
        )
    `,
    [shop.shop_id],
  );
  equal(
    'completed_refund_scope_violations',
    refundScopeViolations.violations,
    0,
  );

  const skuScope = await one(
    `
      SELECT count(*)::int AS sales_rows,
             count(*) FILTER (
               WHERE currency IS DISTINCT FROM 'SGD'
                  OR sku_id IS NULL
                  OR buyer_product_subtotal_minor IS NULL
             )::int AS invalid_rows
      FROM mart.completed_commercial_line_sales
      WHERE shop_id = $1
    `,
    [shop.shop_id],
  );
  equal('commercial_sales_scope_violations', skuScope.invalid_rows, 0);

  const minorUnitTypes = await one(`
    SELECT count(*) FILTER (
             WHERE data_type <> 'bigint'
           )::int AS non_bigint_columns
    FROM information_schema.columns
    WHERE table_schema = 'mart'
      AND table_name IN (
        'order_latest',
        'order_line_latest',
        'finance_statement_latest',
        'finance_statement_transaction_latest',
        'finance_statement_component_latest',
        'unsettled_transaction_latest',
        'completed_refund_latest',
        'refund_line_item_latest',
        'completed_commercial_line_sales',
        'sku_product_performance'
      )
      AND (
        column_name LIKE '%minor'
        OR column_name LIKE '%amount%'
        OR column_name LIKE '%subtotal%'
        OR column_name LIKE '%value%'
      )
  `);
  equal(
    'minor_amount_columns_must_be_bigint',
    minorUnitTypes.non_bigint_columns,
    0,
  );

  const failed = checks.filter((check) => !check.passed);
  console.log(JSON.stringify({
    ok: failed.length === 0,
    shop: {
      shop_id: shop.shop_id,
      region: shop.region,
      shop_name: shop.shop_name,
    },
    checks: checks.length,
    failed,
  }, null, 2));
  if (failed.length > 0) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
