import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();

async function rows(sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

function sumStrings(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

try {
  const [shop] = await rows(`
    SELECT shop_id, region, shop_name
    FROM meta.authorized_shop
    WHERE selected AND authorized AND region = 'SG'
  `);
  if (!shop) {
    throw new Error('no selected authorized SG shop');
  }

  const [
    orderCounts,
    orderSalesSummary,
    financeGroups,
    financeByTransactionType,
    financeComponents,
    unsettledGroups,
    refundGroups,
    skuPerformance,
    exactSingleLineSkuFinance,
    orderRecent,
    financeRecent,
    refundRecent,
    unsettledRecent,
    coverage,
  ] = await Promise.all([
    rows(`
      SELECT status, is_sample_order,
             count(*)::int AS orders
      FROM mart.order_latest
      WHERE shop_id = $1
      GROUP BY status, is_sample_order
      ORDER BY status, is_sample_order
    `, [shop.shop_id]),
    rows(`
      SELECT count(DISTINCT order_id)::int AS completed_commercial_orders,
             count(*)::int AS completed_commercial_lines,
             count(DISTINCT sku_id)::int AS sold_skus,
             coalesce(sum(gross_catalog_value_minor), 0)::text
               AS gross_catalog_value_minor,
             coalesce(sum(platform_discount_minor), 0)::text
               AS platform_discount_minor,
             coalesce(sum(seller_discount_minor), 0)::text
               AS seller_discount_minor,
             coalesce(sum(buyer_product_subtotal_minor), 0)::text
               AS buyer_product_subtotal_minor
      FROM mart.completed_commercial_line_sales
      WHERE shop_id = $1
    `, [shop.shop_id]),
    rows(`
      SELECT payment_status,
             count(*)::int AS transactions,
             count(DISTINCT statement_id)::int AS statements,
             count(DISTINCT currency)::int AS currencies,
             coalesce(sum(revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(shipping_cost_amount_minor), 0)::text AS shipping_minor,
             coalesce(sum(adjustment_amount_minor), 0)::text AS adjustment_minor,
             coalesce(sum(settlement_amount_minor), 0)::text AS settlement_minor
      FROM mart.finance_statement_transaction_latest
      WHERE shop_id = $1
      GROUP BY payment_status
      ORDER BY payment_status
    `, [shop.shop_id]),
    rows(`
      SELECT transaction_type,
             count(*)::int AS transactions,
             count(DISTINCT order_id)::int AS orders,
             coalesce(sum(revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(shipping_cost_amount_minor), 0)::text AS shipping_minor,
             coalesce(sum(adjustment_amount_minor), 0)::text AS adjustment_minor,
             coalesce(sum(settlement_amount_minor), 0)::text AS settlement_minor
      FROM mart.finance_statement_transaction_latest
      WHERE shop_id = $1 AND payment_status = 'PAID'
      GROUP BY transaction_type
      ORDER BY abs(sum(settlement_amount_minor)) DESC, transaction_type
    `, [shop.shop_id]),
    rows(`
      SELECT component_group, component_bucket, component_key,
             sum(amount_minor)::text AS amount_minor
      FROM mart.finance_statement_component_latest
      WHERE shop_id = $1
        AND payment_status = 'PAID'
        AND component_group IN ('revenue', 'fee_tax', 'shipping')
      GROUP BY component_group, component_bucket, component_key
      HAVING sum(amount_minor) <> 0
      ORDER BY abs(sum(amount_minor)) DESC, component_key
    `, [shop.shop_id]),
    rows(`
      SELECT transaction_type, status,
             count(*)::int AS transactions,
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
      GROUP BY transaction_type, status
      ORDER BY transaction_type, status
    `, [shop.shop_id]),
    rows(`
      SELECT return_type,
             count(*)::int AS completed_refunds,
             coalesce(sum(refund_amount_minor), 0)::text AS refund_minor,
             coalesce(sum(refund_subtotal_minor), 0)::text
               AS refund_product_subtotal_minor
      FROM mart.completed_refund_latest
      WHERE shop_id = $1
      GROUP BY return_type
      ORDER BY return_type
    `, [shop.shop_id]),
    rows(`
      SELECT p.sku_id, p.seller_sku, p.sku_name, p.product_name,
             p.sold_orders, p.sold_lines,
             p.gross_catalog_value_minor::text,
             p.platform_discount_minor::text,
             p.seller_discount_minor::text,
             p.buyer_product_subtotal_minor::text,
             p.completed_refunds, p.refunded_lines,
             coalesce(p.refund_product_subtotal_minor, 0)::text,
             coalesce(p.refund_total_minor, 0)::text
      FROM mart.sku_product_performance AS p
      WHERE p.shop_id = $1
        AND (p.buyer_product_subtotal_minor <> 0
             OR p.refund_total_minor <> 0)
      ORDER BY p.buyer_product_subtotal_minor DESC NULLS LAST, p.sku_id
      LIMIT 12
    `, [shop.shop_id]),
    rows(`
      WITH latest_lines AS MATERIALIZED (
        SELECT order_id, sku_id, seller_sku, sku_name
        FROM mart.order_line_latest
        WHERE shop_id = $1
      ), line_counts AS MATERIALIZED (
        SELECT order_id, count(*)::int AS line_count
        FROM latest_lines
        GROUP BY order_id
      ), single_line AS MATERIALIZED (
        SELECT l.order_id, l.sku_id, l.seller_sku, l.sku_name
        FROM latest_lines AS l
        JOIN line_counts AS c
          ON c.order_id = l.order_id AND c.line_count = 1
      ), paid_order_transactions AS MATERIALIZED (
        SELECT order_id, revenue_amount_minor, fee_tax_amount_minor,
               shipping_cost_amount_minor, adjustment_amount_minor,
               settlement_amount_minor
        FROM mart.finance_statement_transaction_latest
        WHERE shop_id = $1
          AND payment_status = 'PAID'
          AND transaction_type = 'ORDER'
      )
      SELECT s.sku_id,
             max(s.seller_sku) AS seller_sku,
             max(s.sku_name) AS sku_name,
             count(DISTINCT t.order_id)::int AS orders,
             count(*)::int AS paid_order_transactions,
             coalesce(sum(t.revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(t.fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(t.shipping_cost_amount_minor), 0)::text
               AS shipping_minor,
             coalesce(sum(t.adjustment_amount_minor), 0)::text
               AS adjustment_minor,
             coalesce(sum(t.settlement_amount_minor), 0)::text
               AS settlement_minor
      FROM paid_order_transactions AS t
      JOIN single_line AS s
        ON s.order_id = t.order_id
      GROUP BY s.sku_id
      ORDER BY sum(t.settlement_amount_minor) DESC, s.sku_id
    `, [shop.shop_id]),
    rows(`
      WITH anchor AS (
        SELECT max(COALESCE(paid_at, source_created_at)) AS anchor_at
        FROM mart.order_latest
        WHERE shop_id = $1
      ), windows(days) AS (
        VALUES (30), (90)
      ), order_sales AS (
        SELECT shop_id, order_id,
               sum(buyer_product_subtotal_minor)::bigint AS product_subtotal_minor
        FROM mart.completed_commercial_line_sales
        WHERE shop_id = $1
        GROUP BY shop_id, order_id
      )
      SELECT w.days,
             a.anchor_at,
             count(*) FILTER (
               WHERE o.is_commercial_completed
                 AND COALESCE(o.paid_at, o.source_created_at)
                     >= a.anchor_at - make_interval(days => w.days)
             )::int AS completed_commercial_orders,
             count(*) FILTER (
               WHERE o.status = 'CANCELLED'
                 AND COALESCE(o.paid_at, o.source_created_at)
                     >= a.anchor_at - make_interval(days => w.days)
             )::int AS cancelled_orders,
             coalesce(sum(s.product_subtotal_minor) FILTER (
               WHERE o.is_commercial_completed
                 AND o.paid_at >= a.anchor_at - make_interval(days => w.days)
             ), 0)::text AS buyer_product_subtotal_minor
      FROM windows AS w
      CROSS JOIN anchor AS a
      JOIN mart.order_latest AS o
        ON o.shop_id = $1
      LEFT JOIN order_sales AS s
        ON s.shop_id = o.shop_id AND s.order_id = o.order_id
      GROUP BY w.days, a.anchor_at
      ORDER BY w.days
    `, [shop.shop_id]),
    rows(`
      WITH anchor AS (
        SELECT max(statement_at) AS anchor_at
        FROM mart.finance_statement_transaction_latest
        WHERE shop_id = $1 AND payment_status = 'PAID'
      ), windows(days) AS (
        VALUES (30), (90)
      )
      SELECT w.days, a.anchor_at, t.payment_status,
             count(*)::int AS transactions,
             count(DISTINCT t.statement_id)::int AS statements,
             coalesce(sum(t.revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(t.fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(t.shipping_cost_amount_minor), 0)::text
               AS shipping_minor,
             coalesce(sum(t.adjustment_amount_minor), 0)::text
               AS adjustment_minor,
             coalesce(sum(t.settlement_amount_minor), 0)::text
               AS settlement_minor
      FROM windows AS w
      CROSS JOIN anchor AS a
      JOIN mart.finance_statement_transaction_latest AS t
        ON t.shop_id = $1
       AND t.statement_at >= a.anchor_at - make_interval(days => w.days)
      GROUP BY w.days, a.anchor_at, t.payment_status
      ORDER BY w.days, t.payment_status
    `, [shop.shop_id]),
    rows(`
      WITH anchor AS (
        SELECT max(COALESCE(source_updated_at, source_created_at)) AS anchor_at
        FROM mart.completed_refund_latest
        WHERE shop_id = $1
      ), windows(days) AS (
        VALUES (30), (90)
      )
      SELECT w.days, a.anchor_at, r.return_type,
             count(*)::int AS completed_refunds,
             coalesce(sum(r.refund_amount_minor), 0)::text AS refund_minor,
             coalesce(sum(r.refund_subtotal_minor), 0)::text
               AS refund_product_subtotal_minor
      FROM windows AS w
      CROSS JOIN anchor AS a
      JOIN mart.completed_refund_latest AS r
        ON r.shop_id = $1
       AND COALESCE(r.source_updated_at, r.source_created_at)
           >= a.anchor_at - make_interval(days => w.days)
      GROUP BY w.days, a.anchor_at, r.return_type
      ORDER BY w.days, r.return_type
    `, [shop.shop_id]),
    rows(`
      WITH anchor AS (
        SELECT max(order_created_at) AS anchor_at
        FROM mart.unsettled_transaction_latest
        WHERE shop_id = $1
      ), windows(days) AS (
        VALUES (30), (90)
      )
      SELECT w.days, a.anchor_at, u.transaction_type, u.status,
             count(*)::int AS transactions,
             coalesce(sum(u.estimated_settlement_amount_minor), 0)::text
               AS estimated_settlement_minor
      FROM windows AS w
      CROSS JOIN anchor AS a
      JOIN mart.unsettled_transaction_latest AS u
        ON u.shop_id = $1
       AND u.order_created_at >= a.anchor_at - make_interval(days => w.days)
      GROUP BY w.days, a.anchor_at, u.transaction_type, u.status
      ORDER BY w.days, u.transaction_type, u.status
    `, [shop.shop_id]),
    rows(`
      SELECT
        (SELECT min(COALESCE(paid_at, source_created_at)) FROM mart.order_latest
          WHERE shop_id = $1) AS first_order_at,
        (SELECT max(COALESCE(paid_at, source_created_at)) FROM mart.order_latest
          WHERE shop_id = $1) AS last_order_at,
        (SELECT min(statement_at) FROM mart.finance_statement_latest
          WHERE shop_id = $1 AND payment_status = 'PAID') AS first_paid_statement_at,
        (SELECT max(statement_at) FROM mart.finance_statement_latest
          WHERE shop_id = $1 AND payment_status = 'PAID') AS last_paid_statement_at
    `, [shop.shop_id]),
  ]);

  const paidFinance = financeGroups.find(
    (group) => group.payment_status === 'PAID',
  );
  const platformContributionRatio = paidFinance
    && paidFinance.revenue_minor !== '0'
    ? Number(
      (Number(paidFinance.settlement_minor)
        / Number(paidFinance.revenue_minor)).toFixed(6),
    )
    : null;

  const revenueComponents = financeComponents.filter(
    (row) => row.component_group === 'revenue',
  );
  const feeTaxComponents = financeComponents.filter(
    (row) => row.component_group === 'fee_tax',
  );
  const shippingComponents = financeComponents.filter(
    (row) => row.component_group === 'shipping',
  );
  const topFeeCount = 12;
  const topFees = feeTaxComponents.slice(0, topFeeCount);
  const otherFeesMinor = sumStrings(
    feeTaxComponents.slice(topFeeCount).map((row) => row.amount_minor),
  );

  const totalRefundMinor = sumStrings(
    refundGroups.map((group) => group.refund_minor),
  );
  const allExactSingleLineSettlement = sumStrings(
    exactSingleLineSkuFinance.map((row) => row.settlement_minor),
  );
  const topExactSingleLineSkuFinance =
    exactSingleLineSkuFinance.slice(0, 12);

  const report = {
    report_version: 'p1a-platform-only-v1',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    scope: {
      includes: [
        'latest orders and order lines',
        'paid platform settlement and fee bridge',
        'processing statements kept separate',
        'unsettled estimate',
        'completed after-sales refunds',
        'SKU product sales and completed after-sales refunds',
        'exact order-level finance for single-line orders',
      ],
      excludes_or_limits: [
        'no quantity field: line counts are not unit sales',
        'no allocation of multi-line order finance to SKUs',
        'platform settlement is not net profit',
        'no advertising net spend or bank receipts in this report',
      ],
    },
    coverage,
    order_counts: orderCounts,
    completed_commercial_sales: orderSalesSummary[0],
    finance: {
      by_payment_status: financeGroups,
      paid_by_transaction_type: financeByTransactionType,
      paid_revenue_components: revenueComponents,
      paid_fee_tax_largest_components: topFees,
      paid_fee_tax_other_components_minor: otherFeesMinor.toString(),
      paid_shipping_components: shippingComponents,
      platform_contribution_ratio_not_net_profit:
        platformContributionRatio,
    },
    unsettled: unsettledGroups,
    completed_after_sales_refunds: {
      by_type: refundGroups,
      total_refund_minor: totalRefundMinor.toString(),
    },
    sku: {
      top_product_sales: skuPerformance,
      top_exact_single_line_order_finance: topExactSingleLineSkuFinance,
      exact_single_line_settlement_all_minor:
        allExactSingleLineSettlement.toString(),
      attribution_rule:
        'only PAID ORDER transactions whose order has exactly one latest line',
    },
    recent_windows: {
      orders_and_product_sales_by_order_date: orderRecent,
      paid_statements_by_statement_date: financeRecent,
      completed_refunds_by_return_update_date: refundRecent,
      unsettled_by_order_created_date: unsettledRecent,
    },
    cost_evidence: {
      cogs_status: null,
      labor_cost_status: null,
      warehousing_cost_status: null,
      advertising_net_spend_status: null,
      bank_receipt_status: null,
      net_profit: null,
      reason: 'external cost and cash evidence is not yet loaded',
    },
  };

  const serialized = JSON.stringify(report, null, 2);
  const outputArgument = process.argv.find(
    (argument) => argument.startsWith('--output='),
  );
  if (outputArgument) {
    const requestedPath = path.resolve(
      projectRoot,
      outputArgument.slice('--output='.length),
    );
    const relativePath = path.relative(projectRoot, requestedPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('report output must stay inside project root');
    }
    fs.mkdirSync(path.dirname(requestedPath), { recursive: true });
    fs.writeFileSync(requestedPath, `${serialized}\n`, 'utf8');
  }
  if (!process.argv.includes('--quiet')) {
    console.log(serialized);
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
