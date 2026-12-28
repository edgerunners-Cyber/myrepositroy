import fs from 'node:fs';
import path from 'node:path';
import { cancellationCategory } from '../lib/platform-diagnostics.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const configuredTimeoutMs = Number(
  process.env.TIKTOK_SHOP_CANDIDATE_QUERY_TIMEOUT_MS || 15_000,
);
if (
  !Number.isInteger(configuredTimeoutMs) ||
  configuredTimeoutMs < 1_000 ||
  configuredTimeoutMs > 60_000
) {
  throw new Error(
    'TIKTOK_SHOP_CANDIDATE_QUERY_TIMEOUT_MS must be an integer from 1000 to 60000',
  );
}

function sumStrings(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

function absBigInt(value) {
  const number = BigInt(value || '0');
  return number < 0n ? number * -1n : number;
}

function compareBigIntAbsDesc(left, right) {
  const difference = absBigInt(left) - absBigInt(right);
  return difference < 0n ? 1 : difference > 0n ? -1 : 0;
}

function decimalStringToMinor(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    return null;
  }
  const [, sign, whole, fraction = ''] = match;
  const paddedFraction = fraction.padEnd(3, '0');
  let minor = BigInt(whole) * 100n + BigInt(paddedFraction.slice(0, 2));
  if (Number(paddedFraction[2]) >= 5) {
    minor += 1n;
  }
  return (sign === '-' ? -minor : minor).toString();
}

function extractComponents(payload) {
  const components = [];
  const revenue = payload?.revenue_breakdown;
  if (revenue && typeof revenue === 'object' && !Array.isArray(revenue)) {
    for (const [componentKey, rawValue] of Object.entries(revenue)) {
      const amountMinor = decimalStringToMinor(rawValue);
      if (amountMinor !== null) {
        components.push({
          component_group: 'revenue',
          component_bucket: null,
          component_key: componentKey,
          amount_minor: amountMinor,
        });
      }
    }
  }
  const feeTax = payload?.fee_tax_breakdown;
  if (feeTax && typeof feeTax === 'object' && !Array.isArray(feeTax)) {
    for (const [componentBucket, bucketValue] of Object.entries(feeTax)) {
      if (
        !bucketValue ||
        typeof bucketValue !== 'object' ||
        Array.isArray(bucketValue)
      ) {
        continue;
      }
      for (const [componentKey, rawValue] of Object.entries(bucketValue)) {
        const amountMinor = decimalStringToMinor(rawValue);
        if (amountMinor !== null) {
          components.push({
            component_group: 'fee_tax',
            component_bucket: componentBucket,
            component_key: componentKey,
            amount_minor: amountMinor,
          });
        }
      }
    }
  }
  const shipping = payload?.shipping_cost_breakdown;
  if (shipping && typeof shipping === 'object' && !Array.isArray(shipping)) {
    for (const [componentKey, rawValue] of Object.entries(shipping)) {
      const amountMinor = decimalStringToMinor(rawValue);
      if (amountMinor !== null) {
        components.push({
          component_group: 'shipping',
          component_bucket: null,
          component_key: componentKey,
          amount_minor: amountMinor,
        });
      }
    }
  }
  return components;
}

async function timedQuery(label, query, parameters = []) {
  const client = await pool.connect();
  const started = process.hrtime.bigint();
  try {
    await client.query('BEGIN');
    await client.query(
      `SET LOCAL statement_timeout = '${configuredTimeoutMs}ms'`,
    );
    const result = await client.query(query, parameters);
    await client.query('COMMIT');
    return {
      label,
      rows: result.rows,
      elapsed_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original query error.
    }
    const elapsedMs = Number(
      (process.hrtime.bigint() - started) / 1_000_000n,
    );
    throw new Error(
      `${label} failed after ${elapsedMs}ms with statement_timeout=${configuredTimeoutMs}ms: ${error.message}`,
      { cause: error },
    );
  } finally {
    client.release();
  }
}

function loadDiagnosticsCandidates(shopId) {
  const relativePath = 'reports/SG-p1a-validation-diagnostics.json';
  const absolutePath = path.resolve(projectRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`candidate source report missing: ${relativePath}`);
  }
  const report = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
  if (report.shop?.shop_id !== shopId) {
    throw new Error('candidate source report belongs to another shop');
  }
  const ranking =
    report.exact_single_line_sku_finance
      ?.top_refund_intensity_skus_with_at_least_30_orders;
  if (!Array.isArray(ranking) || ranking.length < 5) {
    throw new Error('candidate source report has fewer than 5 candidates');
  }
  return {
    relativePath,
    report,
    candidates: ranking.slice(0, 5).map((row, index) => ({
      candidate_rank: index + 1,
      ...row,
    })),
  };
}

try {
  const shopResult = await timedQuery(
    'shop',
    `
      SELECT shop_id, region, shop_name
      FROM meta.authorized_shop
      WHERE selected AND authorized AND region = 'SG'
    `,
  );
  const [shop] = shopResult.rows;
  if (!shop) {
    throw new Error('no selected authorized SG shop');
  }

  const selectionSource = loadDiagnosticsCandidates(shop.shop_id);
  const candidates = selectionSource.candidates;
  const skuIds = candidates.map((candidate) => candidate.sku_id);

  const candidateOrderResult = await timedQuery(
    'candidate_order_membership',
    `
      WITH candidate_lines AS MATERIALIZED (
        SELECT order_id, sku_id, seller_sku, sku_name
        FROM mart.order_line_latest
        WHERE shop_id = $1
          AND sku_id = ANY($2::text[])
      ), candidate_order_ids AS MATERIALIZED (
        SELECT DISTINCT order_id
        FROM candidate_lines
      ), order_line_counts AS MATERIALIZED (
        SELECT l.order_id, count(*)::int AS line_count
        FROM mart.order_line_latest AS l
        JOIN candidate_order_ids AS c
          ON c.order_id = l.order_id
        WHERE l.shop_id = $1
        GROUP BY l.order_id
      )
      SELECT cl.order_id, cl.sku_id, cl.seller_sku, cl.sku_name,
             lc.line_count
      FROM candidate_lines AS cl
      JOIN order_line_counts AS lc
        ON lc.order_id = cl.order_id
      WHERE lc.line_count = 1
      ORDER BY cl.sku_id, cl.order_id
    `,
    [shop.shop_id, skuIds],
  );
  const candidateOrders = candidateOrderResult.rows;
  const orderToSku = new Map(
    candidateOrders.map((row) => [row.order_id, row.sku_id]),
  );
  const orderIds = [...orderToSku.keys()];
  if (orderIds.length === 0) {
    throw new Error('no exact single-line candidate orders found');
  }

  const [orderOutcomeResult, financeResult, afterSalesResult, salesResult] =
    await Promise.all([
      timedQuery(
        'candidate_order_outcomes',
        `
          SELECT o.order_id,
                 o.status,
                 o.is_sample_order,
                 o.paid_at IS NOT NULL AS had_paid_at,
                 o.source_created_at::text AS source_created_at,
                 COALESCE(os.payload->>'cancel_reason', '')
                   AS cancel_reason,
                 COALESCE(os.payload->>'cancellation_initiator', '')
                   AS cancellation_initiator
          FROM mart.order_latest AS o
          LEFT JOIN core.order_snapshot AS os
            ON os.shop_id = o.shop_id
           AND os.order_id = o.order_id
           AND os.record_hash = o.record_hash
          WHERE o.shop_id = $1
            AND o.order_id = ANY($2::text[])
          ORDER BY o.order_id
        `,
        [shop.shop_id, orderIds],
      ),
      timedQuery(
        'candidate_finance_transactions',
        `
          SELECT order_id, statement_id, transaction_id,
                 transaction_type, payment_status,
                 revenue_amount_minor::text AS revenue_amount_minor,
                 fee_tax_amount_minor::text AS fee_tax_amount_minor,
                 shipping_cost_amount_minor::text
                   AS shipping_cost_amount_minor,
                 adjustment_amount_minor::text AS adjustment_amount_minor,
                 settlement_amount_minor::text AS settlement_amount_minor,
                 payload
          FROM mart.finance_statement_transaction_latest
          WHERE shop_id = $1
            AND order_id = ANY($2::text[])
          ORDER BY order_id, statement_id, transaction_id
        `,
        [shop.shop_id, orderIds],
      ),
      timedQuery(
        'candidate_completed_after_sales',
        `
          SELECT rli.sku_id,
                 max(rli.seller_sku) AS seller_sku,
                 max(rli.sku_name) AS sku_name,
                 r.return_type,
                 COALESCE(rs.return_reason, 'UNKNOWN') AS return_reason,
                 COALESCE(rs.return_reason_text, '')
                   AS return_reason_text,
                 count(DISTINCT r.return_id)::int AS completed_returns,
                 count(*)::int AS refund_line_rows,
                 coalesce(sum(rli.refund_amount_minor), 0)::text
                   AS line_refund_amount_minor,
                 coalesce(sum(rli.refund_subtotal_minor), 0)::text
                   AS line_refund_subtotal_minor,
                 min(r.source_created_at)::text AS first_return_at,
                 max(r.source_updated_at)::text
                   AS last_completed_return_at
          FROM mart.refund_line_item_latest AS rli
          JOIN mart.completed_refund_latest AS r
            ON r.shop_id = rli.shop_id
           AND r.return_id = rli.return_id
          JOIN core.return_snapshot AS rs
            ON rs.shop_id = r.shop_id
           AND rs.return_id = r.return_id
           AND rs.record_hash = r.record_hash
          WHERE rli.shop_id = $1
            AND rli.sku_id = ANY($2::text[])
          GROUP BY 1, 4, 5, 6
          ORDER BY rli.sku_id, completed_returns DESC,
                   return_type, return_reason
        `,
        [shop.shop_id, skuIds],
      ),
      timedQuery(
        'candidate_completed_commercial_sales',
        `
          SELECT sku_id,
                 max(seller_sku) AS seller_sku,
                 max(sku_name) AS sku_name,
                 max(product_name) AS product_name,
                 count(DISTINCT order_id)::int AS sold_orders,
                 count(*)::int AS sold_lines,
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
            AND sku_id = ANY($2::text[])
          GROUP BY sku_id
          ORDER BY sku_id
        `,
        [shop.shop_id, skuIds],
      ),
    ]);

  const outcomeByOrder = new Map(
    orderOutcomeResult.rows.map((row) => [row.order_id, row]),
  );
  if (outcomeByOrder.size !== orderIds.length) {
    throw new Error(
      `candidate order outcome coverage mismatch: ${outcomeByOrder.size}/${orderIds.length}`,
    );
  }

  const financeByOrder = new Map();
  for (const transaction of financeResult.rows) {
    const current = financeByOrder.get(transaction.order_id) || [];
    current.push(transaction);
    financeByOrder.set(transaction.order_id, current);
  }

  const outcomeGroups = new Map();
  const paidTransactionsBySkuStatus = new Map();
  const financeComponentsBySku = new Map();

  for (const orderId of orderIds) {
    const skuId = orderToSku.get(orderId);
    const outcome = outcomeByOrder.get(orderId);
    const transactions = financeByOrder.get(orderId) || [];
    const hasPaidOrder = transactions.some(
      (transaction) =>
        transaction.transaction_type === 'ORDER' &&
        transaction.payment_status === 'PAID',
    );
    const hasProcessingOrder = transactions.some(
      (transaction) =>
        transaction.transaction_type === 'ORDER' &&
        transaction.payment_status === 'PROCESSING',
    );
    const financeCoverage = hasPaidOrder
      ? 'paid_order_transaction'
      : hasProcessingOrder
        ? 'processing_order_only'
        : transactions.length > 0
          ? 'other_finance_rows_only'
          : 'no_finance_transaction';

    const outcomeKey = JSON.stringify([
      skuId,
      outcome.status,
      outcome.is_sample_order,
      outcome.had_paid_at,
      outcome.cancel_reason,
      outcome.cancellation_initiator,
      financeCoverage,
    ]);
    const outcomeGroup = outcomeGroups.get(outcomeKey) || {
      sku_id: skuId,
      status: outcome.status,
      is_sample_order: outcome.is_sample_order,
      had_paid_at: outcome.had_paid_at,
      cancel_reason: outcome.cancel_reason,
      cancellation_initiator: outcome.cancellation_initiator,
      finance_coverage: financeCoverage,
      orders: 0,
      first_order_at: outcome.source_created_at,
      last_order_at: outcome.source_created_at,
    };
    outcomeGroup.orders += 1;
    if (
      outcomeGroup.first_order_at === null ||
      outcome.source_created_at < outcomeGroup.first_order_at
    ) {
      outcomeGroup.first_order_at = outcome.source_created_at;
    }
    if (
      outcomeGroup.last_order_at === null ||
      outcome.source_created_at > outcomeGroup.last_order_at
    ) {
      outcomeGroup.last_order_at = outcome.source_created_at;
    }
    outcomeGroups.set(outcomeKey, outcomeGroup);

    for (const transaction of transactions) {
      if (
        transaction.transaction_type !== 'ORDER' ||
        transaction.payment_status !== 'PAID'
      ) {
        continue;
      }
      const transactionKey = `${transaction.statement_id}\u0000${transaction.transaction_id}`;
      const componentRows = extractComponents(transaction.payload);
      const groupMapKey = `${skuId}\u0000${outcome.status}`;
      const group = paidTransactionsBySkuStatus.get(groupMapKey) || {
        sku_id: skuId,
        order_status: outcome.status,
        orderIds: new Set(),
        transactionKeys: new Set(),
        gross_subtotal_minor: 0n,
        refund_subtotal_deduction_minor: 0n,
        revenue_minor: 0n,
        fee_tax_minor: 0n,
        shipping_minor: 0n,
        adjustment_minor: 0n,
        settlement_minor: 0n,
      };
      group.orderIds.add(orderId);
      group.transactionKeys.add(transactionKey);
      const revenueComponents = new Map(
        componentRows
          .filter((component) => component.component_group === 'revenue')
          .map((component) => [
            component.component_key,
            component.amount_minor,
          ]),
      );
      group.gross_subtotal_minor += BigInt(
        revenueComponents.get('subtotal_before_discount_amount') || '0',
      );
      group.refund_subtotal_deduction_minor += BigInt(
        revenueComponents.get(
          'refund_subtotal_before_discount_amount',
        ) || '0',
      );
      group.revenue_minor += BigInt(
        transaction.revenue_amount_minor || '0',
      );
      group.fee_tax_minor += BigInt(
        transaction.fee_tax_amount_minor || '0',
      );
      group.shipping_minor += BigInt(
        transaction.shipping_cost_amount_minor || '0',
      );
      group.adjustment_minor += BigInt(
        transaction.adjustment_amount_minor || '0',
      );
      group.settlement_minor += BigInt(
        transaction.settlement_amount_minor || '0',
      );
      paidTransactionsBySkuStatus.set(groupMapKey, group);

      for (const component of componentRows) {
        if (BigInt(component.amount_minor) === 0n) {
          continue;
        }
        const componentMapKey = JSON.stringify([
          skuId,
          component.component_group,
          component.component_bucket,
          component.component_key,
        ]);
        const aggregate = financeComponentsBySku.get(componentMapKey) || {
          sku_id: skuId,
          component_group: component.component_group,
          component_bucket: component.component_bucket,
          component_key: component.component_key,
          amount_minor: 0n,
        };
        aggregate.amount_minor += BigInt(component.amount_minor);
        financeComponentsBySku.set(componentMapKey, aggregate);
      }
    }
  }

  const outcomeRows = [...outcomeGroups.values()].sort(
    (left, right) =>
      left.sku_id.localeCompare(right.sku_id) ||
      right.orders - left.orders ||
      left.status.localeCompare(right.status),
  );
  const financeStatusRows = [...paidTransactionsBySkuStatus.values()]
    .map((group) => ({
      sku_id: group.sku_id,
      order_status: group.order_status,
      paid_orders: group.orderIds.size,
      paid_order_transactions: group.transactionKeys.size,
      gross_subtotal_minor: group.gross_subtotal_minor.toString(),
      refund_subtotal_deduction_minor:
        group.refund_subtotal_deduction_minor.toString(),
      revenue_minor: group.revenue_minor.toString(),
      fee_tax_minor: group.fee_tax_minor.toString(),
      shipping_minor: group.shipping_minor.toString(),
      adjustment_minor: group.adjustment_minor.toString(),
      settlement_minor: group.settlement_minor.toString(),
    }))
    .sort(
      (left, right) =>
        left.sku_id.localeCompare(right.sku_id) ||
        compareBigIntAbsDesc(
          left.settlement_minor,
          right.settlement_minor,
        ),
    );
  const financeComponentRows = [...financeComponentsBySku.values()]
    .filter((component) => component.amount_minor !== 0n)
    .map((component) => ({
      ...component,
      amount_minor: component.amount_minor.toString(),
    }))
    .sort(
      (left, right) =>
        left.sku_id.localeCompare(right.sku_id) ||
        compareBigIntAbsDesc(left.amount_minor, right.amount_minor) ||
        left.component_key.localeCompare(right.component_key),
    );

  const salesBySku = new Map(
    salesResult.rows.map((row) => [row.sku_id, row]),
  );
  const afterSalesBySku = new Map();
  for (const row of afterSalesResult.rows) {
    const current = afterSalesBySku.get(row.sku_id) || [];
    current.push(row);
    afterSalesBySku.set(row.sku_id, current);
  }
  const performanceBySku = new Map();
  for (const skuId of skuIds) {
    const sales = salesBySku.get(skuId);
    const afterSales = afterSalesBySku.get(skuId) || [];
    const completedRefunds = afterSales.reduce(
      (sum, row) => sum + row.completed_returns,
      0,
    );
    const refundedLines = afterSales.reduce(
      (sum, row) => sum + row.refund_line_rows,
      0,
    );
    const refundProductSubtotal = sumStrings(
      afterSales.map((row) => row.line_refund_subtotal_minor),
    );
    const refundTotal = sumStrings(
      afterSales.map((row) => row.line_refund_amount_minor),
    );
    performanceBySku.set(skuId, {
      sku_id: skuId,
      seller_sku:
        sales?.seller_sku ||
        candidates.find((candidate) => candidate.sku_id === skuId)
          ?.seller_sku,
      sku_name:
        sales?.sku_name ||
        candidates.find((candidate) => candidate.sku_id === skuId)
          ?.sku_name,
      product_name: sales?.product_name || null,
      sold_orders: sales?.sold_orders || 0,
      sold_lines: sales?.sold_lines || 0,
      gross_catalog_value_minor:
        sales?.gross_catalog_value_minor || '0',
      platform_discount_minor:
        sales?.platform_discount_minor || '0',
      seller_discount_minor: sales?.seller_discount_minor || '0',
      buyer_product_subtotal_minor:
        sales?.buyer_product_subtotal_minor || '0',
      completed_refunds: completedRefunds,
      refunded_lines: refundedLines,
      refund_product_subtotal_minor:
        refundProductSubtotal.toString(),
      refund_total_minor: refundTotal.toString(),
    });
  }

  const candidateReports = candidates.map((candidate) => {
    const candidateOutcomes = outcomeRows.filter(
      (row) => row.sku_id === candidate.sku_id,
    );
    const financeStatusRowsForSku = financeStatusRows.filter(
      (row) => row.sku_id === candidate.sku_id,
    );
    const componentRowsForSku = financeComponentRows.filter(
      (row) => row.sku_id === candidate.sku_id,
    );
    const afterSalesRows = afterSalesBySku.get(candidate.sku_id) || [];

    const normalizedCancellationMap = new Map();
    const rawCancellationReasons = candidateOutcomes
      .filter((row) => row.status === 'CANCELLED')
      .map((row) => {
        const category = cancellationCategory(row.cancel_reason);
        const current = normalizedCancellationMap.get(category) || {
          category,
          orders: 0,
          paid_at_orders: 0,
          unpaid_at_orders: 0,
        };
        current.orders += row.orders;
        current.paid_at_orders += row.had_paid_at ? row.orders : 0;
        current.unpaid_at_orders += row.had_paid_at ? 0 : row.orders;
        normalizedCancellationMap.set(category, current);
        return { ...row, normalized_category: category };
      });
    const cancellationCategories = [...normalizedCancellationMap.values()]
      .sort(
        (left, right) =>
          right.orders - left.orders ||
          left.category.localeCompare(right.category),
      );
    const financeCoverageMap = new Map();
    for (const row of candidateOutcomes) {
      financeCoverageMap.set(
        row.finance_coverage,
        (financeCoverageMap.get(row.finance_coverage) || 0) + row.orders,
      );
    }
    const financeCoverage = [...financeCoverageMap.entries()]
      .map(([finance_coverage, orders]) => ({ finance_coverage, orders }))
      .sort((left, right) => right.orders - left.orders);

    return {
      ...candidate,
      order_outcomes: {
        by_status_payment_and_reason: candidateOutcomes,
        normalized_cancellation_categories: cancellationCategories,
        raw_cancellation_reason_groups: rawCancellationReasons,
        finance_coverage: financeCoverage,
      },
      finance_by_order_status: financeStatusRowsForSku,
      finance_components: componentRowsForSku,
      completed_after_sales: afterSalesRows,
      sku_product_performance_all_completed_commercial_orders:
        performanceBySku.get(candidate.sku_id),
      cost_evidence: {
        cogs_status: null,
        labor_cost_status: null,
        warehousing_cost_status: null,
        advertising_net_spend_status: null,
        bank_receipt_status: null,
        net_profit: null,
      },
    };
  });

  const assertions = [];
  for (const candidate of candidateReports) {
    const observedOrders = candidate.order_outcomes.by_status_payment_and_reason.reduce(
      (sum, row) => sum + row.orders,
      0,
    );
    const observedPaidOrders = candidate.finance_by_order_status.reduce(
      (sum, row) => sum + row.paid_orders,
      0,
    );
    assertions.push({
      name: `${candidate.seller_sku}:candidate_order_baseline`,
      actual: String(observedPaidOrders),
      expected: String(candidate.orders),
      passed: observedPaidOrders === candidate.orders,
    });
    const paidTransactions = candidate.finance_by_order_status.reduce(
      (sum, row) => sum + row.paid_order_transactions,
      0,
    );
    assertions.push({
      name: `${candidate.seller_sku}:finance_status_transaction_count`,
      actual: String(paidTransactions),
      expected: String(candidate.paid_order_transactions),
      passed: paidTransactions === candidate.paid_order_transactions,
    });
    const financeCoverageOrders = candidate.order_outcomes.finance_coverage.reduce(
      (sum, row) => sum + row.orders,
      0,
    );
    assertions.push({
      name: `${candidate.seller_sku}:finance_coverage_order_count`,
      actual: String(financeCoverageOrders),
      expected: String(observedOrders),
      passed: financeCoverageOrders === observedOrders,
    });

    const componentTotals = new Map();
    for (const component of candidate.finance_components) {
      componentTotals.set(
        component.component_group,
        (componentTotals.get(component.component_group) || 0n) +
          BigInt(component.amount_minor),
      );
    }
    for (const [group, field] of [
      ['revenue', 'revenue_minor'],
      ['fee_tax', 'fee_tax_minor'],
      ['shipping', 'shipping_minor'],
    ]) {
      const actual = componentTotals.get(group) || 0n;
      const expected = sumStrings(
        candidate.finance_by_order_status.map((row) => row[field]),
      );
      assertions.push({
        name: `${candidate.seller_sku}:${group}_component_bridge`,
        actual: actual.toString(),
        expected: expected.toString(),
        passed: actual === expected,
      });
    }
    for (const [field, componentKey] of [
      ['gross_subtotal_minor', 'subtotal_before_discount_amount'],
      ['refund_subtotal_deduction_minor',
        'refund_subtotal_before_discount_amount'],
    ]) {
      const actual = sumStrings(
        candidate.finance_components
          .filter(
            (component) =>
              component.component_group === 'revenue' &&
              component.component_key === componentKey,
          )
          .map((component) => component.amount_minor),
      );
      assertions.push({
        name: `${candidate.seller_sku}:${field}_source_report_bridge`,
        actual: actual.toString(),
        expected: String(candidate[field]),
        passed: actual === BigInt(candidate[field]),
      });
    }
    const settlement = sumStrings(
      candidate.finance_by_order_status.map(
        (row) => row.settlement_minor,
      ),
    );
    assertions.push({
      name: `${candidate.seller_sku}:settlement_source_report_bridge`,
      actual: settlement.toString(),
      expected: String(candidate.settlement_minor),
      passed: settlement === BigInt(candidate.settlement_minor),
    });
    const performance =
      candidate.sku_product_performance_all_completed_commercial_orders;
    const completedReturns = candidate.completed_after_sales.reduce(
      (sum, row) => sum + row.completed_returns,
      0,
    );
    assertions.push({
      name: `${candidate.seller_sku}:completed_return_count`,
      actual: String(completedReturns),
      expected: String(performance.completed_refunds),
      passed: completedReturns === performance.completed_refunds,
    });
  }

  const queryTimings = [
    shopResult,
    candidateOrderResult,
    orderOutcomeResult,
    financeResult,
    afterSalesResult,
    salesResult,
  ].map((result) => ({
    label: result.label,
    elapsed_ms: result.elapsed_ms,
  }));
  const report = {
    report_version: 'p1a-candidate-sku-baseline-v2',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    candidate_selection: {
      rule:
        selectionSource.report.exact_single_line_sku_finance
          .refund_intensity_definition,
      source_report: selectionSource.relativePath,
      source_sku_count:
        selectionSource.report.exact_single_line_sku_finance.sku_count,
      candidate_count: candidates.length,
      reuse_policy:
        'reuse the top five rows already selected by the verified diagnostics report; do not recompute the full SKU ranking',
      interpretation_limit:
        'selection metric is a platform finance proxy, not a completed cash refund rate or profit margin',
    },
    performance: {
      statement_timeout_ms: configuredTimeoutMs,
      queries: queryTimings,
      concurrent_phase_elapsed_ms: Math.max(
        orderOutcomeResult.elapsed_ms,
        financeResult.elapsed_ms,
        afterSalesResult.elapsed_ms,
        salesResult.elapsed_ms,
      ),
    },
    candidates: candidateReports,
    interpretation_limits: [
      'only current TikTok platform data is used',
      'order cancellation, finance statement components, and completed after-sales records are separate facts',
      'single-line finance attribution applies only where the latest order has exactly one line',
      'completed after-sales totals cover completed commercial orders and are not forced into single-line finance attribution',
      'target transaction payload breakdowns are parsed only for the five candidate orders and are not copied to the report',
      'cost, advertising net spend, bank receipt, and net profit remain null',
    ],
    validation: {
      all_assertions_passed: assertions.every(
        (assertion) => assertion.passed,
      ),
      assertions,
    },
  };

  const serialized = JSON.stringify(report, null, 2);
  const outputArgument = process.argv.find((argument) =>
    argument.startsWith('--output='),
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
  const failedAssertions = assertions.filter(
    (assertion) => !assertion.passed,
  );
  if (failedAssertions.length > 0) {
    throw new Error(
      `candidate baseline assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${assertion.actual} expected=${assertion.expected}`,
        )
        .join('; ')}`,
    );
  }
  if (!process.argv.includes('--quiet')) {
    console.log(serialized);
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        report_version: report.report_version,
        candidates: report.candidates.length,
        assertions: assertions.length,
        query_timings: queryTimings,
      }),
    );
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
