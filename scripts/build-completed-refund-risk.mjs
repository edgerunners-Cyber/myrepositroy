import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const startedAt = process.hrtime.bigint();
const configuredTimeoutMs = Number(
  process.env.TIKTOK_SHOP_REFUND_QUERY_TIMEOUT_MS || 15_000,
);
if (
  !Number.isInteger(configuredTimeoutMs) ||
  configuredTimeoutMs < 1_000 ||
  configuredTimeoutMs > 60_000
) {
  throw new Error(
    'TIKTOK_SHOP_REFUND_QUERY_TIMEOUT_MS must be an integer from 1000 to 60000',
  );
}

const selectionPolicy = {
  minimum_completed_commercial_sold_orders: 30,
  minimum_completed_refund_cases: 3,
  required_refund_line_match_to_completed_commercial_sales: true,
  amount_ranking: {
    metric: 'refund_product_subtotal_minor',
    direction: 'descending',
    limit: 5,
  },
  intensity_ranking: {
    metric:
      'refund_product_subtotal_minor / buyer_product_subtotal_minor',
    direction: 'descending',
    limit: 5,
  },
};

function sumBigInts(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

function maxIso(left, right) {
  if (!left) {
    return right || null;
  }
  if (!right) {
    return left;
  }
  return left >= right ? left : right;
}

function minIso(left, right) {
  if (!left) {
    return right || null;
  }
  if (!right) {
    return left;
  }
  return left <= right ? left : right;
}

function ratio(numerator, denominator) {
  const denominatorValue = BigInt(denominator || '0');
  if (denominatorValue <= 0n) {
    return null;
  }
  const value = Number(BigInt(numerator || '0')) / Number(denominatorValue);
  return Number(value.toFixed(8));
}

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function loadJsonReport(relativePath, label) {
  const absolutePath = path.resolve(projectRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`${label} missing: ${relativePath}`);
  }
  return {
    relativePath,
    absolutePath,
    sha256: sha256File(absolutePath),
    report: JSON.parse(fs.readFileSync(absolutePath, 'utf8')),
  };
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

function emptyTotals() {
  return {
    completed_refund_cases: 0,
    refunded_orders: 0,
    refunded_lines: 0,
    matched_completed_sales_lines: 0,
    refund_product_subtotal_minor: 0n,
    refund_amount_minor: 0n,
  };
}

function addRefundAggregate(target, row) {
  target.completed_refund_cases += row.completed_refund_cases;
  target.refunded_lines += row.refunded_lines;
  target.matched_completed_sales_lines +=
    row.matched_completed_sales_lines;
  target.refund_product_subtotal_minor += BigInt(
    row.refund_product_subtotal_minor,
  );
  target.refund_amount_minor += BigInt(row.refund_amount_minor);
}

function toRefundTotals(target) {
  return {
    completed_refund_cases: target.completed_refund_cases,
    refunded_orders: target.refunded_orders,
    refunded_lines: target.refunded_lines,
    matched_completed_sales_lines:
      target.matched_completed_sales_lines,
    unmatched_refund_lines:
      target.refunded_lines - target.matched_completed_sales_lines,
    refund_product_subtotal_minor:
      target.refund_product_subtotal_minor.toString(),
    refund_amount_minor: target.refund_amount_minor.toString(),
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

  const sourceMain = loadJsonReport(
    'reports/SG-p1a-platform-minimal-report.json',
    'source main report',
  );
  const sourceCancellation = loadJsonReport(
    'reports/SG-p1a-candidate-sku-baseline.json',
    'source cancellation candidate report',
  );
  if (sourceMain.report.shop?.shop_id !== shop.shop_id) {
    throw new Error('source main report belongs to another shop');
  }
  if (sourceCancellation.report.shop?.shop_id !== shop.shop_id) {
    throw new Error('source cancellation report belongs to another shop');
  }

  const [headerResult, refundBySkuResult, salesResult] =
    await Promise.all([
      timedQuery(
        'completed_refund_header_and_line_totals',
        `
          WITH headers AS (
            SELECT return_type,
                   count(*)::int AS completed_refund_cases,
                   coalesce(sum(refund_amount_minor), 0)::text
                     AS refund_amount_minor,
                   coalesce(sum(refund_subtotal_minor), 0)::text
                     AS refund_product_subtotal_minor,
                   min(source_created_at)::text AS first_source_created_at,
                   max(source_updated_at)::text
                     AS latest_source_updated_at
            FROM mart.completed_refund_latest
            WHERE shop_id = $1
            GROUP BY return_type
          ), lines AS (
            SELECT return_type,
                   count(*)::int AS refunded_lines,
                   coalesce(sum(refund_amount_minor), 0)::text
                     AS line_refund_amount_minor,
                   coalesce(sum(refund_subtotal_minor), 0)::text
                     AS line_refund_product_subtotal_minor
            FROM mart.refund_line_item_latest
            WHERE shop_id = $1
            GROUP BY return_type
          )
          SELECT h.return_type,
                 h.completed_refund_cases,
                 h.refund_amount_minor,
                 h.refund_product_subtotal_minor,
                 h.first_source_created_at,
                 h.latest_source_updated_at,
                 coalesce(l.refunded_lines, 0)::int AS refunded_lines,
                 coalesce(l.line_refund_amount_minor, '0')
                   AS line_refund_amount_minor,
                 coalesce(l.line_refund_product_subtotal_minor, '0')
                   AS line_refund_product_subtotal_minor
          FROM headers AS h
          FULL OUTER JOIN lines AS l
            ON l.return_type = h.return_type
          ORDER BY coalesce(h.return_type, l.return_type)
        `,
        [shop.shop_id],
      ),
      timedQuery(
        'completed_refund_by_sku_and_type',
        `
          SELECT rli.sku_id,
                 max(rli.seller_sku) AS seller_sku,
                 max(rli.sku_name) AS sku_name,
                 max(rli.product_name) AS product_name,
                 r.return_type,
                 count(DISTINCT r.return_id)::int
                   AS completed_refund_cases,
                 count(DISTINCT r.order_id)::int AS refunded_orders,
                 count(*)::int AS refunded_lines,
                 count(s.line_item_id)::int
                   AS matched_completed_sales_lines,
                 coalesce(sum(rli.refund_subtotal_minor), 0)::text
                   AS refund_product_subtotal_minor,
                 coalesce(sum(rli.refund_amount_minor), 0)::text
                   AS refund_amount_minor
                 FROM mart.refund_line_item_latest AS rli
          JOIN mart.completed_refund_latest AS r
            ON r.shop_id = rli.shop_id
           AND r.return_id = rli.return_id
          LEFT JOIN mart.completed_commercial_line_sales AS s
            ON s.shop_id = rli.shop_id
           AND s.order_id = r.order_id
           AND s.line_item_id = rli.order_line_item_id
          WHERE rli.shop_id = $1
          GROUP BY GROUPING SETS (
            (rli.sku_id, r.return_type),
            (rli.sku_id)
          )
          ORDER BY rli.sku_id, r.return_type NULLS LAST
        `,
        [shop.shop_id],
      ),
      timedQuery(
        'completed_commercial_sales_by_sku',
        `
          SELECT sku_id,
                 max(seller_sku) AS seller_sku,
                 max(sku_name) AS sku_name,
                 max(product_name) AS product_name,
                 count(DISTINCT order_id)::int
                   AS completed_commercial_sold_orders,
                 count(*)::int AS completed_commercial_sold_lines,
                 coalesce(sum(gross_catalog_value_minor), 0)::text
                   AS gross_catalog_value_minor,
                 coalesce(sum(platform_discount_minor), 0)::text
                   AS platform_discount_minor,
                 coalesce(sum(seller_discount_minor), 0)::text
                   AS seller_discount_minor,
                 coalesce(sum(buyer_product_subtotal_minor), 0)::text
                   AS buyer_product_subtotal_minor,
                 max(paid_at)::text AS latest_paid_at
          FROM mart.completed_commercial_line_sales
          WHERE shop_id = $1
          GROUP BY sku_id
          ORDER BY sku_id
        `,
        [shop.shop_id],
      ),
    ]);

  const salesBySku = new Map(
    salesResult.rows.map((row) => [row.sku_id, row]),
  );
  const refundSkuMap = new Map();
  for (const row of refundBySkuResult.rows) {
    let aggregate = refundSkuMap.get(row.sku_id);
    if (!aggregate) {
      aggregate = {
        sku_id: row.sku_id,
        seller_sku: row.seller_sku,
        sku_name: row.sku_name,
        product_name: row.product_name,
        overall: emptyTotals(),
        by_return_type: [],
      };
      refundSkuMap.set(row.sku_id, aggregate);
    }
    aggregate.seller_sku =
      aggregate.seller_sku || row.seller_sku || null;
    aggregate.sku_name = aggregate.sku_name || row.sku_name || null;
    aggregate.product_name =
      aggregate.product_name || row.product_name || null;
    if (row.return_type === null) {
      aggregate.overall.completed_refund_cases =
        row.completed_refund_cases;
      aggregate.overall.refunded_lines = row.refunded_lines;
      aggregate.overall.matched_completed_sales_lines =
        row.matched_completed_sales_lines;
      aggregate.overall.refund_product_subtotal_minor = BigInt(
        row.refund_product_subtotal_minor,
      );
      aggregate.overall.refund_amount_minor = BigInt(
        row.refund_amount_minor,
      );
      aggregate.overall.refunded_orders = row.refunded_orders;
    } else {
      aggregate.by_return_type.push({
        return_type: row.return_type,
        completed_refund_cases: row.completed_refund_cases,
        refunded_orders: row.refunded_orders,
        refunded_lines: row.refunded_lines,
        matched_completed_sales_lines:
          row.matched_completed_sales_lines,
        unmatched_refund_lines:
          row.refunded_lines - row.matched_completed_sales_lines,
        refund_product_subtotal_minor:
          row.refund_product_subtotal_minor,
        refund_amount_minor: row.refund_amount_minor,
      });
    }
  }

  const riskSkus = [...refundSkuMap.values()].map((aggregate) => {
    const sales = salesBySku.get(aggregate.sku_id);
    const overall = toRefundTotals(aggregate.overall);
    const refundedOrders = aggregate.overall.refunded_orders;
    const soldOrders = sales?.completed_commercial_sold_orders || 0;
    const soldLines = sales?.completed_commercial_sold_lines || 0;
    const buyerSubtotal =
      sales?.buyer_product_subtotal_minor || '0';
    return {
      sku_id: aggregate.sku_id,
      seller_sku: aggregate.seller_sku || sales?.seller_sku || null,
      sku_name: aggregate.sku_name || sales?.sku_name || null,
      product_name:
        aggregate.product_name || sales?.product_name || null,
      completed_refund_metrics: {
        ...overall,
        refunded_orders: refundedOrders,
      },
      completed_commercial_sales: {
        completed_commercial_sold_orders: soldOrders,
        completed_commercial_sold_lines: soldLines,
        gross_catalog_value_minor:
          sales?.gross_catalog_value_minor || '0',
        platform_discount_minor: sales?.platform_discount_minor || '0',
        seller_discount_minor: sales?.seller_discount_minor || '0',
        buyer_product_subtotal_minor: buyerSubtotal,
      },
      ratios_not_cohort_rates: {
        refunded_order_share:
          ratio(refundedOrders, soldOrders),
        refunded_line_share:
          ratio(overall.refunded_lines, soldLines),
        refund_product_value_intensity:
          ratio(
            overall.refund_product_subtotal_minor,
            buyerSubtotal,
          ),
      },
      by_return_type: aggregate.by_return_type.sort((left, right) =>
        left.return_type.localeCompare(right.return_type),
      ),
      eligible_for_candidate_ranking:
        overall.unmatched_refund_lines === 0 &&
        soldOrders >=
          selectionPolicy.minimum_completed_commercial_sold_orders &&
        overall.completed_refund_cases >=
          selectionPolicy.minimum_completed_refund_cases,
    };
  });
  riskSkus.sort(
    (left, right) =>
      Number(
        BigInt(
          right.completed_refund_metrics.refund_product_subtotal_minor,
        ) -
          BigInt(
            left.completed_refund_metrics
              .refund_product_subtotal_minor,
          ),
      ) || left.sku_id.localeCompare(right.sku_id),
  );
  const riskBySku = new Map(riskSkus.map((row) => [row.sku_id, row]));
  const eligible = riskSkus.filter(
    (row) => row.eligible_for_candidate_ranking,
  );
  const amountCandidates = [...eligible]
    .sort(
      (left, right) =>
        Number(
          BigInt(
            right.completed_refund_metrics
              .refund_product_subtotal_minor,
          ) -
            BigInt(
              left.completed_refund_metrics
                .refund_product_subtotal_minor,
            ),
        ) ||
        right.completed_refund_metrics.completed_refund_cases -
          left.completed_refund_metrics.completed_refund_cases ||
        left.sku_id.localeCompare(right.sku_id),
    )
    .slice(0, selectionPolicy.amount_ranking.limit)
    .map((row, index) => ({
      candidate_rank: index + 1,
      ...row,
    }));
  const intensityCandidates = [...eligible]
    .sort(
      (left, right) =>
        (right.ratios_not_cohort_rates
          .refund_product_value_intensity || -1) -
          (left.ratios_not_cohort_rates
            .refund_product_value_intensity || -1) ||
        Number(
          BigInt(
            right.completed_refund_metrics
              .refund_product_subtotal_minor,
          ) -
            BigInt(
              left.completed_refund_metrics
                .refund_product_subtotal_minor,
            ),
        ) ||
        left.sku_id.localeCompare(right.sku_id),
    )
    .slice(0, selectionPolicy.intensity_ranking.limit)
    .map((row, index) => ({
      candidate_rank: index + 1,
      ...row,
    }));

  const assertions = [];
  function assertEqual(name, actual, expected) {
    assertions.push({
      name,
      actual: String(actual),
      expected: String(expected),
      passed: String(actual) === String(expected),
    });
  }

  const sourceTypes =
    sourceMain.report.completed_after_sales_refunds.by_type;
  const sourceTypeMap = new Map(
    sourceTypes.map((row) => [row.return_type, row]),
  );
  const headerByType = new Map(
    headerResult.rows.map((row) => [row.return_type, row]),
  );
  assertEqual(
    'header_return_type_count',
    headerResult.rows.length,
    sourceTypes.length,
  );
  for (const expected of sourceTypes) {
    const actual = headerByType.get(expected.return_type);
    assertEqual(
      `${expected.return_type}:completed_refund_cases_source_bridge`,
      actual?.completed_refund_cases,
      expected.completed_refunds,
    );
    assertEqual(
      `${expected.return_type}:refund_amount_source_bridge`,
      actual?.refund_amount_minor,
      expected.refund_minor,
    );
    assertEqual(
      `${expected.return_type}:refund_product_subtotal_source_bridge`,
      actual?.refund_product_subtotal_minor,
      expected.refund_product_subtotal_minor,
    );
    assertEqual(
      `${expected.return_type}:line_to_header_refund_amount_bridge`,
      actual?.line_refund_amount_minor,
      actual?.refund_amount_minor,
    );
    assertEqual(
      `${expected.return_type}:line_to_header_product_subtotal_bridge`,
      actual?.line_refund_product_subtotal_minor,
      actual?.refund_product_subtotal_minor,
    );
  }

  const headerCompletedRefunds = headerResult.rows.reduce(
    (sum, row) => sum + row.completed_refund_cases,
    0,
  );
  const headerRefundAmount = sumBigInts(
    headerResult.rows.map((row) => row.refund_amount_minor),
  );
  const headerRefundProductSubtotal = sumBigInts(
    headerResult.rows.map(
      (row) => row.refund_product_subtotal_minor,
    ),
  );
  const headerRefundedLines = headerResult.rows.reduce(
    (sum, row) => sum + row.refunded_lines,
    0,
  );
  assertEqual(
    'total_completed_refund_cases_source_bridge',
    headerCompletedRefunds,
    sourceTypes.reduce(
      (sum, row) => sum + row.completed_refunds,
      0,
    ),
  );
  assertEqual(
    'total_refund_amount_source_bridge',
    headerRefundAmount,
    sourceMain.report.completed_after_sales_refunds
      .total_refund_minor,
  );
  const skuRefundAmount = sumBigInts(
    riskSkus.map(
      (row) =>
        row.completed_refund_metrics.refund_amount_minor,
    ),
  );
  const skuRefundProductSubtotal = sumBigInts(
    riskSkus.map(
      (row) =>
        row.completed_refund_metrics
          .refund_product_subtotal_minor,
    ),
  );
  const skuRefundedLines = riskSkus.reduce(
    (sum, row) =>
      sum + row.completed_refund_metrics.refunded_lines,
    0,
  );
  assertEqual(
    'sku_to_header_refund_amount_bridge',
    skuRefundAmount,
    headerRefundAmount,
  );
  assertEqual(
    'sku_to_header_refund_product_subtotal_bridge',
    skuRefundProductSubtotal,
    headerRefundProductSubtotal,
  );
  assertEqual(
    'sku_to_header_refunded_line_bridge',
    skuRefundedLines,
    headerRefundedLines,
  );
  const unmatchedRefundLines = riskSkus.reduce(
    (sum, row) =>
      sum +
      row.completed_refund_metrics.unmatched_refund_lines,
    0,
  );
  const matchedRefundLines = riskSkus.reduce(
    (sum, row) =>
      sum +
      row.completed_refund_metrics
        .matched_completed_sales_lines,
    0,
  );
  assertEqual(
    'matched_plus_unmatched_refund_lines',
    matchedRefundLines + unmatchedRefundLines,
    headerRefundedLines,
  );

  for (const row of riskSkus) {
    const typeCases = row.by_return_type.reduce(
      (sum, item) => sum + item.completed_refund_cases,
      0,
    );
    const typeLines = row.by_return_type.reduce(
      (sum, item) => sum + item.refunded_lines,
      0,
    );
    const typeAmount = sumBigInts(
      row.by_return_type.map(
        (item) => item.refund_product_subtotal_minor,
      ),
    );
    assertEqual(
      `${row.sku_id}:return_type_cases_bridge`,
      typeCases,
      row.completed_refund_metrics.completed_refund_cases,
    );
    assertEqual(
      `${row.sku_id}:return_type_lines_bridge`,
      typeLines,
      row.completed_refund_metrics.refunded_lines,
    );
    assertEqual(
      `${row.sku_id}:return_type_product_subtotal_bridge`,
      typeAmount,
      row.completed_refund_metrics
        .refund_product_subtotal_minor,
    );
  }

  const cancellationCandidates =
    sourceCancellation.report.candidates || [];
  const cancellationComparison = cancellationCandidates.map(
    (candidate) => {
      const current = riskBySku.get(candidate.sku_id);
      const expectedPerformance =
        candidate.sku_product_performance_all_completed_commercial_orders;
      const observedCases =
        current?.completed_refund_metrics.completed_refund_cases ||
        0;
      const observedProductSubtotal =
        current?.completed_refund_metrics
          .refund_product_subtotal_minor || '0';
      assertEqual(
        `${candidate.seller_sku}:completed_refund_cases_source_bridge`,
        observedCases,
        expectedPerformance?.completed_refunds || 0,
      );
      assertEqual(
        `${candidate.seller_sku}:refund_product_subtotal_source_bridge`,
        observedProductSubtotal,
        expectedPerformance?.refund_product_subtotal_minor || '0',
      );
      return {
        sku_id: candidate.sku_id,
        seller_sku: candidate.seller_sku,
        sku_name: candidate.sku_name,
        financial_cancel_proxy_candidate_rank:
          candidate.candidate_rank,
        completed_refund_metrics:
          current?.completed_refund_metrics || {
            completed_refund_cases: 0,
            refunded_orders: 0,
            refunded_lines: 0,
            matched_completed_sales_lines: 0,
            unmatched_refund_lines: 0,
            refund_product_subtotal_minor: '0',
            refund_amount_minor: '0',
          },
        ratios_not_cohort_rates:
          current?.ratios_not_cohort_rates || null,
        in_amount_candidate_group: amountCandidates.some(
          (row) => row.sku_id === candidate.sku_id,
        ),
        in_intensity_candidate_group: intensityCandidates.some(
          (row) => row.sku_id === candidate.sku_id,
        ),
      };
    },
  );

  assertEqual(
    'sku_refund_case_allocations_at_least_unique_returns',
    riskSkus.reduce(
      (sum, row) =>
        sum +
        row.completed_refund_metrics.completed_refund_cases,
      0,
    ) >= headerCompletedRefunds,
    true,
  );
  assertEqual(
    'amount_candidate_count',
    amountCandidates.length,
    Math.min(selectionPolicy.amount_ranking.limit, eligible.length),
  );
  assertEqual(
    'intensity_candidate_count',
    intensityCandidates.length,
    Math.min(selectionPolicy.intensity_ranking.limit, eligible.length),
  );

  const queryTimings = [
    shopResult,
    headerResult,
    refundBySkuResult,
    salesResult,
  ].map((result) => ({
    label: result.label,
    elapsed_ms: result.elapsed_ms,
  }));
  const latestCompletedRefundUpdatedAt =
    headerResult.rows.reduce(
      (latest, row) =>
        maxIso(latest, row.latest_source_updated_at),
      null,
    );
  const latestCompletedCommercialPaidAt = salesResult.rows.reduce(
    (latest, row) => maxIso(latest, row.latest_paid_at),
    null,
  );
  const sourceCoverage = Array.isArray(sourceMain.report.coverage)
    ? sourceMain.report.coverage[0] || {}
    : sourceMain.report.coverage || {};
  const sourceCompletedCommercial =
    sourceMain.report.completed_commercial_sales || {};
  const skuCompletedCommercialSoldOrderAllocations =
    salesResult.rows.reduce(
      (sum, row) => sum + row.completed_commercial_sold_orders,
      0,
    );
  const skuCompletedCommercialSoldLines = salesResult.rows.reduce(
    (sum, row) => sum + row.completed_commercial_sold_lines,
    0,
  );
  const skuCompletedCommercialBuyerSubtotal = sumBigInts(
    salesResult.rows.map(
      (row) => row.buyer_product_subtotal_minor,
    ),
  );
  assertEqual(
    'sku_to_source_completed_commercial_sold_lines_bridge',
    skuCompletedCommercialSoldLines,
    sourceCompletedCommercial.completed_commercial_lines,
  );
  assertEqual(
    'sku_to_source_completed_commercial_buyer_subtotal_bridge',
    skuCompletedCommercialBuyerSubtotal,
    sourceCompletedCommercial.buyer_product_subtotal_minor,
  );
  assertEqual(
    'sku_sold_order_allocations_at_least_unique_orders',
    skuCompletedCommercialSoldOrderAllocations >=
      sourceCompletedCommercial.completed_commercial_orders,
    true,
  );
  const report = {
    report_version: 'p1a-completed-refund-risk-v1',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    data_as_of: {
      orders: sourceCoverage.last_order_at || null,
      finance: sourceCoverage.last_paid_statement_at || null,
      latest_completed_commercial_paid_at:
        latestCompletedCommercialPaidAt,
      latest_completed_refund_source_updated_at:
        latestCompletedRefundUpdatedAt,
    },
    source_reports: {
      main: {
        path: sourceMain.relativePath,
        sha256: sourceMain.sha256,
      },
      financial_cancellation_candidates: {
        path: sourceCancellation.relativePath,
        sha256: sourceCancellation.sha256,
      },
    },
    definitions: {
      completed_refund_case:
        'distinct return_id in mart.completed_refund_latest; status is RETURN_OR_REFUND_REQUEST_COMPLETE',
      refunded_lines:
        'return line rows in mart.refund_line_item_latest; not product units',
      refund_product_subtotal_minor:
        'sum of return line refund_subtotal_minor; product value only',
      refund_amount_minor:
        'sum of return line refund_amount_minor; may include shipping or tax',
      completed_commercial_sales:
        'non-sample completed commercial order lines excluding gift lines',
      ratios:
        'cross-period numerator and denominator; descriptive shares, not cohort refund rates or unit return rates',
      selection:
        'applies the fixed minimum sample and completed-sales-line match rules in this report',
    },
    selection_policy: selectionPolicy,
    completed_after_sales_summary: {
      by_return_type: headerResult.rows,
      unique_completed_refund_cases: headerCompletedRefunds,
      refunded_lines: headerRefundedLines,
      refund_product_subtotal_minor:
        headerRefundProductSubtotal.toString(),
      refund_amount_minor: headerRefundAmount.toString(),
      sku_completed_refund_case_allocations: riskSkus.reduce(
        (sum, row) =>
          sum +
          row.completed_refund_metrics.completed_refund_cases,
        0,
      ),
      multi_sku_return_allocation_overcount:
        riskSkus.reduce(
          (sum, row) =>
            sum +
            row.completed_refund_metrics.completed_refund_cases,
          0,
        ) - headerCompletedRefunds,
      matched_to_completed_commercial_sales_lines:
        matchedRefundLines,
      unmatched_refund_lines: unmatchedRefundLines,
      completed_commercial_reference: {
        source_main_completed_commercial_sold_orders:
          sourceCompletedCommercial.completed_commercial_orders,
        source_main_completed_commercial_sold_lines:
          sourceCompletedCommercial.completed_commercial_lines,
        source_main_buyer_product_subtotal_minor:
          sourceCompletedCommercial.buyer_product_subtotal_minor,
        sku_completed_commercial_sold_order_allocations:
          skuCompletedCommercialSoldOrderAllocations,
        multi_sku_order_allocation_overcount:
          skuCompletedCommercialSoldOrderAllocations -
          sourceCompletedCommercial.completed_commercial_orders,
      },
    },
    eligible_sku_count: eligible.length,
    candidate_rankings: {
      by_completed_refund_product_subtotal: amountCandidates,
      by_refund_product_value_intensity: intensityCandidates,
      warning:
        'the two rankings use the same fixed eligibility rules but answer different questions; do not merge with financial cancellation candidates',
    },
    comparison_with_financial_cancellation_candidates:
      cancellationComparison,
    sku_completed_refund_risk: riskSkus,
    interpretation_limits: [
      'only current TikTok platform data is used',
      'completed after-sales records are separate from finance refund deductions and current order cancellation status',
      'line counts are not product units because source quantity is unavailable',
      'ratios use all completed commercial history and completed after-sales history; periods are not cohort-matched',
      'refund amount and refund product subtotal are different fields',
      'multi-SKU returns can create more SKU case allocations than unique return cases',
      'cost, advertising net spend, bank receipt, and net profit remain null',
    ],
    cost_evidence: {
      cogs_status: null,
      labor_cost_status: null,
      warehousing_cost_status: null,
      advertising_net_spend_status: null,
      bank_receipt_status: null,
      net_profit: null,
    },
    performance: {
      statement_timeout_ms: configuredTimeoutMs,
      queries: queryTimings,
      total_elapsed_ms: Number(
        (process.hrtime.bigint() - startedAt) / 1_000_000n,
      ),
    },
    validation: {
      all_assertions_passed: assertions.every(
        (assertion) => assertion.passed,
      ),
      assertions,
    },
  };

  const failedAssertions = assertions.filter(
    (assertion) => !assertion.passed,
  );
  if (failedAssertions.length > 0) {
    throw new Error(
      `completed refund risk assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${assertion.actual} expected=${assertion.expected}`,
        )
        .join('; ')}`,
    );
  }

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
  if (process.argv.includes('--quiet')) {
    console.log(
      JSON.stringify({
        ok: true,
        report_version: report.report_version,
        risk_skus: riskSkus.length,
        eligible_skus: eligible.length,
        completed_refund_cases: headerCompletedRefunds,
        refunded_lines: headerRefundedLines,
        refund_product_subtotal_minor:
          headerRefundProductSubtotal.toString(),
        refund_amount_minor: headerRefundAmount.toString(),
        amount_candidates: amountCandidates.map((row) => ({
          rank: row.candidate_rank,
          sku_id: row.sku_id,
          seller_sku: row.seller_sku,
          refund_product_subtotal_minor:
            row.completed_refund_metrics
              .refund_product_subtotal_minor,
        })),
        intensity_candidates: intensityCandidates.map((row) => ({
          rank: row.candidate_rank,
          sku_id: row.sku_id,
          seller_sku: row.seller_sku,
          refund_product_value_intensity:
            row.ratios_not_cohort_rates
              .refund_product_value_intensity,
        })),
        assertions: assertions.length,
        query_timings: queryTimings,
        total_elapsed_ms: report.performance.total_elapsed_ms,
      }),
    );
  } else {
    console.log(serialized);
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
