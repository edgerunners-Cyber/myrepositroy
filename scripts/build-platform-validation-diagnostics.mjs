import fs from 'node:fs';
import path from 'node:path';
import { cancellationCategory } from '../lib/platform-diagnostics.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();

async function rows(sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

function sumStrings(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

function absBigInt(value) {
  const number = BigInt(value || '0');
  return number < 0n ? number * -1n : number;
}

function ratio(numerator, denominator) {
  const denominatorValue = Number(denominator);
  if (!denominatorValue) {
    return null;
  }
  return Number((Number(numerator) / denominatorValue).toFixed(6));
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
    cancellationGroups,
    financeRefundImpactByOrder,
    exactSingleLineFinance,
    monthlyFinance,
    windowFinance,
    windowComponents,
    coverage,
    cancelledPaidFinanceCoverage,
  ] = await Promise.all([
    rows(`
      SELECT COALESCE(s.payload->>'cancel_reason', 'UNKNOWN') AS cancel_reason,
             COALESCE(
               s.payload->>'cancellation_initiator',
               'UNKNOWN'
             ) AS cancellation_initiator,
             o.paid_at IS NOT NULL AS had_paid_at,
             o.is_sample_order,
             count(*)::int AS orders,
             min(COALESCE(o.paid_at, o.source_created_at)) AS first_order_at,
             max(COALESCE(o.paid_at, o.source_created_at)) AS last_order_at
      FROM mart.order_latest AS o
      JOIN core.order_snapshot AS s
        ON s.shop_id = o.shop_id
       AND s.order_id = o.order_id
       AND s.record_hash = o.record_hash
      WHERE o.shop_id = $1
        AND o.status = 'CANCELLED'
      GROUP BY 1, 2, 3, 4
      ORDER BY orders DESC, cancel_reason, cancellation_initiator, had_paid_at
    `, [shop.shop_id]),
    rows(`
      WITH component_by_transaction AS MATERIALIZED (
        SELECT statement_id, transaction_id,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key =
                       'refund_subtotal_before_discount_amount'
               ), 0)::bigint AS refund_subtotal_deduction_minor,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key = 'seller_discount_refund_amount'
               ), 0)::bigint AS seller_discount_refund_component_minor,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key = 'seller_discount_amount'
               ), 0)::bigint AS seller_discount_component_minor
        FROM mart.finance_statement_component_latest
        WHERE shop_id = $1 AND payment_status = 'PAID'
        GROUP BY statement_id, transaction_id
      )
      SELECT COALESCE(o.status, 'MISSING_ORDER') AS order_status,
             COALESCE(o.is_sample_order, false) AS is_sample_order,
             o.paid_at IS NOT NULL AS had_paid_at,
             count(*)::int AS paid_order_transactions,
             count(DISTINCT t.order_id)::int AS paid_orders,
             coalesce(sum(t.revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(c.refund_subtotal_deduction_minor), 0)::text
               AS refund_subtotal_deduction_minor,
             count(*) FILTER (
               WHERE c.refund_subtotal_deduction_minor <> 0
             )::int AS transactions_with_refund_deduction,
             coalesce(sum(c.seller_discount_refund_component_minor), 0)::text
               AS seller_discount_refund_component_minor,
             coalesce(sum(t.fee_tax_amount_minor), 0)::text AS fee_tax_minor,
             coalesce(sum(t.shipping_cost_amount_minor), 0)::text
               AS shipping_minor,
             coalesce(sum(t.settlement_amount_minor), 0)::text
               AS settlement_minor
      FROM mart.finance_statement_transaction_latest AS t
      LEFT JOIN component_by_transaction AS c
        ON c.statement_id = t.statement_id
       AND c.transaction_id = t.transaction_id
      LEFT JOIN mart.order_latest AS o
        ON o.shop_id = t.shop_id
       AND o.order_id = t.order_id
      WHERE t.shop_id = $1
        AND t.payment_status = 'PAID'
        AND t.transaction_type = 'ORDER'
      GROUP BY 1, 2, 3
      ORDER BY abs(sum(c.refund_subtotal_deduction_minor)) DESC,
               order_status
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
      ), component_by_transaction AS MATERIALIZED (
        SELECT statement_id, transaction_id,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key = 'subtotal_before_discount_amount'
               ), 0)::bigint AS gross_subtotal_minor,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key =
                       'refund_subtotal_before_discount_amount'
               ), 0)::bigint AS refund_subtotal_deduction_minor,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key = 'seller_discount_amount'
               ), 0)::bigint AS seller_discount_component_minor,
               coalesce(sum(amount_minor) FILTER (
                 WHERE component_group = 'revenue'
                   AND component_key = 'seller_discount_refund_amount'
               ), 0)::bigint AS seller_discount_refund_component_minor
        FROM mart.finance_statement_component_latest
        WHERE shop_id = $1 AND payment_status = 'PAID'
        GROUP BY statement_id, transaction_id
      ), paid_order_transactions AS MATERIALIZED (
        SELECT t.statement_id, t.transaction_id, t.order_id,
               t.revenue_amount_minor, t.fee_tax_amount_minor,
               t.shipping_cost_amount_minor, t.adjustment_amount_minor,
               t.settlement_amount_minor,
               c.gross_subtotal_minor,
               c.refund_subtotal_deduction_minor,
               c.seller_discount_component_minor,
               c.seller_discount_refund_component_minor
        FROM mart.finance_statement_transaction_latest AS t
        JOIN component_by_transaction AS c
          ON c.statement_id = t.statement_id
         AND c.transaction_id = t.transaction_id
        WHERE t.shop_id = $1
          AND t.payment_status = 'PAID'
          AND t.transaction_type = 'ORDER'
      )
      SELECT s.sku_id,
             max(s.seller_sku) AS seller_sku,
             max(s.sku_name) AS sku_name,
             count(DISTINCT t.order_id)::int AS orders,
             count(*)::int AS paid_order_transactions,
             coalesce(sum(t.gross_subtotal_minor), 0)::text
               AS gross_subtotal_minor,
             coalesce(sum(t.revenue_amount_minor), 0)::text AS revenue_minor,
             coalesce(sum(t.refund_subtotal_deduction_minor), 0)::text
               AS refund_subtotal_deduction_minor,
             coalesce(sum(t.seller_discount_component_minor), 0)::text
               AS seller_discount_component_minor,
             coalesce(sum(t.seller_discount_refund_component_minor), 0)::text
               AS seller_discount_refund_component_minor,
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
      SELECT to_char(date_trunc('month', statement_at), 'YYYY-MM') AS month,
             count(*)::int AS transactions,
             count(DISTINCT statement_id)::int AS statements,
             sum(revenue_amount_minor)::text AS revenue_minor,
             sum(fee_tax_amount_minor)::text AS fee_tax_minor,
             sum(shipping_cost_amount_minor)::text AS shipping_minor,
             sum(adjustment_amount_minor)::text AS adjustment_minor,
             sum(settlement_amount_minor)::text AS settlement_minor
      FROM mart.finance_statement_transaction_latest
      WHERE shop_id = $1 AND payment_status = 'PAID'
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT 12
    `, [shop.shop_id]),
    rows(`
      WITH bounds AS (
        SELECT max(statement_at) AS anchor_at
        FROM mart.finance_statement_transaction_latest
        WHERE shop_id = $1 AND payment_status = 'PAID'
      ), periods(period_key, start_at, end_at) AS (
        SELECT 'current_90d',
               anchor_at - interval '90 days',
               anchor_at + interval '1 microsecond'
        FROM bounds
        UNION ALL
        SELECT 'prior_90d',
               anchor_at - interval '180 days',
               anchor_at - interval '90 days'
        FROM bounds
      )
      SELECT p.period_key,
             p.start_at,
             p.end_at - interval '1 microsecond' AS end_at,
             count(*)::int AS transactions,
             count(DISTINCT t.statement_id)::int AS statements,
             sum(t.revenue_amount_minor)::text AS revenue_minor,
             sum(t.fee_tax_amount_minor)::text AS fee_tax_minor,
             sum(t.shipping_cost_amount_minor)::text AS shipping_minor,
             sum(t.adjustment_amount_minor)::text AS adjustment_minor,
             sum(t.settlement_amount_minor)::text AS settlement_minor
      FROM periods AS p
      JOIN mart.finance_statement_transaction_latest AS t
        ON t.shop_id = $1
       AND t.payment_status = 'PAID'
       AND t.statement_at >= p.start_at
       AND t.statement_at < p.end_at
      GROUP BY p.period_key, p.start_at, p.end_at
      ORDER BY p.period_key
    `, [shop.shop_id]),
    rows(`
      WITH bounds AS (
        SELECT max(statement_at) AS anchor_at
        FROM mart.finance_statement_transaction_latest
        WHERE shop_id = $1 AND payment_status = 'PAID'
      ), periods(period_key, start_at, end_at) AS (
        SELECT 'current_90d',
               anchor_at - interval '90 days',
               anchor_at + interval '1 microsecond'
        FROM bounds
        UNION ALL
        SELECT 'prior_90d',
               anchor_at - interval '180 days',
               anchor_at - interval '90 days'
        FROM bounds
      )
      SELECT p.period_key, c.component_group, c.component_bucket,
             c.component_key, sum(c.amount_minor)::text AS amount_minor
      FROM periods AS p
      JOIN mart.finance_statement_transaction_latest AS t
        ON t.shop_id = $1
       AND t.payment_status = 'PAID'
       AND t.statement_at >= p.start_at
       AND t.statement_at < p.end_at
      JOIN mart.finance_statement_component_latest AS c
        ON c.shop_id = t.shop_id
       AND c.statement_id = t.statement_id
       AND c.transaction_id = t.transaction_id
      GROUP BY p.period_key, c.component_group, c.component_bucket,
               c.component_key
      HAVING sum(c.amount_minor) <> 0
      ORDER BY p.period_key, abs(sum(c.amount_minor)) DESC, c.component_key
    `, [shop.shop_id]),
    rows(`
      SELECT
        (SELECT max(statement_at) FROM mart.finance_statement_transaction_latest
          WHERE shop_id = $1 AND payment_status = 'PAID')
          AS finance_anchor_at,
        (SELECT max(COALESCE(paid_at, source_created_at))
           FROM mart.order_latest WHERE shop_id = $1) AS order_anchor_at
    `, [shop.shop_id]),
    rows(`
      WITH cancelled_paid AS MATERIALIZED (
        SELECT order_id, is_sample_order
        FROM mart.order_latest
        WHERE shop_id = $1
          AND status = 'CANCELLED'
          AND paid_at IS NOT NULL
      ), order_finance AS MATERIALIZED (
        SELECT o.order_id,
               o.is_sample_order,
               count(t.transaction_id)::int AS finance_transactions,
               count(*) FILTER (
                 WHERE t.payment_status = 'PAID'
                   AND t.transaction_type = 'ORDER'
               )::int AS paid_order_transactions,
               string_agg(
                 DISTINCT COALESCE(t.transaction_type, 'NONE')
                          || '/'
                          || COALESCE(t.payment_status, 'NONE'),
                 ','
               ) AS finance_signature
        FROM cancelled_paid AS o
        LEFT JOIN mart.finance_statement_transaction_latest AS t
          ON t.shop_id = $1
         AND t.order_id = o.order_id
        GROUP BY o.order_id, o.is_sample_order
      )
      SELECT is_sample_order,
             CASE
               WHEN paid_order_transactions > 0
                 THEN 'has_paid_order_transaction'
               WHEN finance_transactions > 0
                 THEN 'finance_rows_without_paid_order'
               ELSE 'no_finance_transaction'
             END AS finance_coverage,
             finance_signature,
             count(*)::int AS cancelled_orders_with_paid_at
      FROM order_finance
      GROUP BY 1, 2, 3
      ORDER BY 2, cancelled_orders_with_paid_at DESC, finance_signature
    `, [shop.shop_id]),
  ]);

  const normalizedCancellationMap = new Map();
  const cancellationRawReasons = cancellationGroups.map((group) => {
    const category = cancellationCategory(group.cancel_reason);
    const previous = normalizedCancellationMap.get(category) || {
      category,
      orders: 0,
      paid_orders: 0,
      unpaid_orders: 0,
      buyer_initiated_orders: 0,
      system_initiated_orders: 0,
      seller_initiated_orders: 0,
    };
    previous.orders += group.orders;
    if (group.had_paid_at) {
      previous.paid_orders += group.orders;
    } else {
      previous.unpaid_orders += group.orders;
    }
    if (group.cancellation_initiator === 'BUYER') {
      previous.buyer_initiated_orders += group.orders;
    } else if (group.cancellation_initiator === 'SYSTEM') {
      previous.system_initiated_orders += group.orders;
    } else if (group.cancellation_initiator === 'SELLER') {
      previous.seller_initiated_orders += group.orders;
    }
    normalizedCancellationMap.set(category, previous);
    return {
      ...group,
      normalized_category: category,
    };
  });
  const cancellationCategories = [...normalizedCancellationMap.values()]
    .sort((a, b) => b.orders - a.orders || a.category.localeCompare(b.category));

  const financeRefundTotal = sumStrings(
    financeRefundImpactByOrder.map(
      (group) => group.refund_subtotal_deduction_minor,
    ),
  );

  const exactSingleLineRows = exactSingleLineFinance.map((row) => ({
    ...row,
    refund_deduction_to_gross_subtotal_ratio: ratio(
      absBigInt(row.refund_subtotal_deduction_minor),
      row.gross_subtotal_minor,
    ),
    platform_contribution_ratio: ratio(
      row.settlement_minor,
      row.revenue_minor,
    ),
    fee_tax_to_revenue_ratio: ratio(
      BigInt(row.fee_tax_minor) < 0n
        ? (BigInt(row.fee_tax_minor) * -1n).toString()
        : row.fee_tax_minor,
      row.revenue_minor,
    ),
  }));
  const exactSingleLineRefundTotal = sumStrings(
    exactSingleLineRows.map((row) => row.refund_subtotal_deduction_minor),
  );
  const exactSingleLineSettlementTotal = sumStrings(
    exactSingleLineRows.map((row) => row.settlement_minor),
  );
  const exactSingleLineGrossSubtotalTotal = sumStrings(
    exactSingleLineRows.map((row) => row.gross_subtotal_minor),
  );
  const exactSingleLineRevenueTotal = sumStrings(
    exactSingleLineRows.map((row) => row.revenue_minor),
  );

  const topRefundSkuRows = [...exactSingleLineRows]
    .filter((row) => row.refund_subtotal_deduction_minor !== '0')
    .sort((a, b) => {
      const difference =
        BigInt(a.refund_subtotal_deduction_minor)
        - BigInt(b.refund_subtotal_deduction_minor);
      return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    })
    .slice(0, 12);

  const topRefundIntensitySkuRows = [...exactSingleLineRows]
    .filter(
      (row) =>
        row.orders >= 30 &&
        BigInt(row.gross_subtotal_minor) > 0n &&
        BigInt(row.refund_subtotal_deduction_minor) !== 0n,
    )
    .sort((a, b) => {
      const ratioDifference =
        b.refund_deduction_to_gross_subtotal_ratio -
        a.refund_deduction_to_gross_subtotal_ratio;
      if (ratioDifference !== 0) {
        return ratioDifference;
      }
      const amountDifference =
        absBigInt(b.refund_subtotal_deduction_minor) -
        absBigInt(a.refund_subtotal_deduction_minor);
      return amountDifference < 0n
        ? -1
        : amountDifference > 0n
          ? 1
          : a.sku_id.localeCompare(b.sku_id);
    })
    .slice(0, 12);

  const monthlyFinanceWithRatios = monthlyFinance.map((row) => ({
    ...row,
    platform_contribution_ratio: ratio(
      row.settlement_minor,
      row.revenue_minor,
    ),
  }));
  const windowFinanceWithRatios = windowFinance.map((row) => ({
    ...row,
    platform_contribution_ratio: ratio(
      row.settlement_minor,
      row.revenue_minor,
    ),
  }));
  const windowComponentsByPeriod = Object.fromEntries(
    windowFinance.map((row) => [row.period_key, []]),
  );
  for (const component of windowComponents) {
    windowComponentsByPeriod[component.period_key].push(component);
  }

  const rawCancellationOrderCount = sumStrings(
    cancellationGroups.map((group) => String(group.orders)),
  );
  const normalizedCancellationOrderCount = sumStrings(
    cancellationCategories.map((group) => String(group.orders)),
  );
  const normalizedPaidCancellationCount = sumStrings(
    cancellationCategories.map((group) => String(group.paid_orders)),
  );
  const normalizedUnpaidCancellationCount = sumStrings(
    cancellationCategories.map((group) => String(group.unpaid_orders)),
  );
  const commercialCancellationCount = sumStrings(
    cancellationGroups
      .filter((group) => !group.is_sample_order)
      .map((group) => String(group.orders)),
  );
  const sampleCancellationCount = sumStrings(
    cancellationGroups
      .filter((group) => group.is_sample_order)
      .map((group) => String(group.orders)),
  );
  const cancelledOrdersWithPaidAtCount = sumStrings(
    cancelledPaidFinanceCoverage.map((group) =>
      String(group.cancelled_orders_with_paid_at),
    ),
  );
  const closureAssertions = [
    {
      name: 'raw_cancellation_equals_normalized_cancellation',
      actual: rawCancellationOrderCount.toString(),
      expected: normalizedCancellationOrderCount.toString(),
      passed: rawCancellationOrderCount === normalizedCancellationOrderCount,
    },
    {
      name: 'paid_plus_unpaid_equals_all_cancellations',
      actual: (
        normalizedPaidCancellationCount + normalizedUnpaidCancellationCount
      ).toString(),
      expected: normalizedCancellationOrderCount.toString(),
      passed:
        normalizedPaidCancellationCount + normalizedUnpaidCancellationCount ===
        normalizedCancellationOrderCount,
    },
    {
      name: 'cancel_reason_baseline_snapshot',
      actual: normalizedCancellationOrderCount.toString(),
      expected: '5640',
      passed: normalizedCancellationOrderCount === 5640n,
    },
    {
      name: 'paid_at_cancellation_baseline_snapshot',
      actual: normalizedPaidCancellationCount.toString(),
      expected: '3869',
      passed: normalizedPaidCancellationCount === 3869n,
    },
    {
      name: 'unpaid_cancellation_baseline_snapshot',
      actual: normalizedUnpaidCancellationCount.toString(),
      expected: '1771',
      passed: normalizedUnpaidCancellationCount === 1771n,
    },
    {
      name: 'commercial_and_sample_cancellation_baseline_snapshot',
      actual: `${commercialCancellationCount}:${sampleCancellationCount}`,
      expected: '5635:5',
      passed:
        commercialCancellationCount === 5635n &&
        sampleCancellationCount === 5n,
    },
    {
      name: 'cancelled_paid_at_coverage_equals_paid_at_total',
      actual: cancelledOrdersWithPaidAtCount.toString(),
      expected: normalizedPaidCancellationCount.toString(),
      passed: cancelledOrdersWithPaidAtCount === normalizedPaidCancellationCount,
    },
    {
      name: 'paid_order_refund_subtotal_baseline_snapshot',
      actual: financeRefundTotal.toString(),
      expected: '-43071921',
      passed: financeRefundTotal === -43071921n,
    },
    {
      name: 'exact_single_line_settlement_baseline_snapshot',
      actual: exactSingleLineSettlementTotal.toString(),
      expected: '44008565',
      passed: exactSingleLineSettlementTotal === 44008565n,
    },
  ];

  const report = {
    report_version: 'p1a-validation-diagnostics-v2',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    coverage: coverage[0],
    cancellation: {
      normalized_categories: cancellationCategories,
      raw_reason_groups: cancellationRawReasons,
      mapping_note:
        'categories group platform-provided multilingual reason strings; raw strings remain visible',
    },
    platform_finance_refund_scope: {
      by_current_order_status: financeRefundImpactByOrder,
      paid_order_refund_subtotal_deduction_minor:
        financeRefundTotal.toString(),
      interpretation_limit:
        'refund_subtotal_before_discount_amount is a PAID finance revenue component, not completed after-sales cash refund',
    },
    exact_single_line_sku_finance: {
      attribution_rule:
        'PAID ORDER transactions whose latest order has exactly one line',
      sku_count: exactSingleLineRows.length,
      gross_subtotal_minor: exactSingleLineGrossSubtotalTotal.toString(),
      revenue_minor: exactSingleLineRevenueTotal.toString(),
      refund_subtotal_deduction_minor:
        exactSingleLineRefundTotal.toString(),
      settlement_minor: exactSingleLineSettlementTotal.toString(),
      platform_contribution_ratio: ratio(
        exactSingleLineSettlementTotal,
        exactSingleLineRevenueTotal,
      ),
      refund_deduction_not_attributed_to_single_line_skus_minor: (
        financeRefundTotal - exactSingleLineRefundTotal
      ).toString(),
      top_settlement_skus: exactSingleLineRows.slice(0, 12),
      top_refund_deduction_skus: topRefundSkuRows,
      top_refund_intensity_skus_with_at_least_30_orders:
        topRefundIntensitySkuRows,
      refund_intensity_definition:
        'abs(refund_subtotal_before_discount_amount) / subtotal_before_discount_amount; platform finance proxy, not cash refund rate or profit margin',
    },
    finance_trend: {
      latest_12_statement_months: monthlyFinanceWithRatios,
      trailing_90d_vs_prior_90d: windowFinanceWithRatios,
      trailing_90d_vs_prior_90d_components: windowComponentsByPeriod,
      time_basis:
        'finance statement_at; the latest calendar month is partial as of the finance anchor',
    },
    cancelled_paid_at_finance_coverage: {
      rows: cancelledPaidFinanceCoverage,
      interpretation_limit:
        'paid_at is an order timestamp; PAID ORDER finance coverage is a separate statement fact',
    },
    cost_evidence: {
      cogs_status: null,
      labor_cost_status: null,
      warehousing_cost_status: null,
      advertising_net_spend_status: null,
      bank_receipt_status: null,
      net_profit: null,
    },
    validation: {
      all_assertions_passed: closureAssertions.every(
        (assertion) => assertion.passed,
      ),
      assertions: closureAssertions,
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
  const failedAssertions = closureAssertions.filter(
    (assertion) => !assertion.passed,
  );
  if (failedAssertions.length > 0) {
    throw new Error(
      `diagnostic assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${assertion.actual} expected=${assertion.expected}`,
        )
        .join('; ')}`,
    );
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
