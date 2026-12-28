import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const startedAt = process.hrtime.bigint();
const configuredTimeoutMs = Number(
  process.env.TIKTOK_SHOP_AD_PILOT_QUERY_TIMEOUT_MS || 15_000,
);
if (
  !Number.isInteger(configuredTimeoutMs) ||
  configuredTimeoutMs < 1_000 ||
  configuredTimeoutMs > 60_000
) {
  throw new Error(
    'TIKTOK_SHOP_AD_PILOT_QUERY_TIMEOUT_MS must be an integer from 1000 to 60000',
  );
}

const policy = {
  report_version: 'sg-ad-pilot-candidates-v1',
  window_days: 30,
  candidate_limit: 20,
  ranking: [
    'completed_commercial_orders desc',
    'buyer_product_subtotal_minor desc',
    'cancelled_commercial_orders desc',
    'sku_id asc',
  ],
  sales_time_field: 'paid_at',
  cancellation_time_field: 'source_created_at',
  completed_refund_time_field: 'source_updated_at',
  pending_manual_verification: [
    'current product purchasable state',
    'available inventory',
    'ads manager ad eligibility',
    'product anchor availability',
    'creative use authorization',
  ],
};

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

function toNumber(row, key) {
  return Number(row[key]);
}

function compareCandidates(left, right) {
  return (
    right.completed_commercial_orders - left.completed_commercial_orders ||
    Number(
      BigInt(right.buyer_product_subtotal_minor) -
        BigInt(left.buyer_product_subtotal_minor),
    ) ||
    right.cancelled_commercial_orders -
      left.cancelled_commercial_orders ||
    String(left.sku_id).localeCompare(String(right.sku_id))
  );
}

function assert(assertions, name, passed, actual, expected) {
  assertions.push({ name, passed: Boolean(passed), actual, expected });
}

try {
  const shopResult = await timedQuery(
    'selected_sg_shop',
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

  const anchorResult = await timedQuery(
    'order_data_anchor',
    `
      SELECT MAX(source_updated_at) AS orders_as_of
      FROM mart.order_latest
      WHERE shop_id = $1
    `,
    [shop.shop_id],
  );
  const ordersAsOf = anchorResult.rows[0]?.orders_as_of;
  if (!ordersAsOf || Number.isNaN(Date.parse(ordersAsOf))) {
    throw new Error('order data anchor missing or invalid');
  }
  const windowEnd = new Date(ordersAsOf);
  const windowStart = new Date(
    windowEnd.getTime() - policy.window_days * 86_400_000,
  );

  const salesResult = await timedQuery(
    'completed_commercial_sales_by_sku',
    `
      SELECT sku_id,
             MAX(seller_sku) AS seller_sku,
             MAX(sku_name) AS sku_name,
             MAX(product_id) AS product_id,
             MAX(product_name) AS product_name,
             COUNT(DISTINCT order_id)::text AS completed_commercial_orders,
             COUNT(*)::text AS completed_commercial_lines,
             COALESCE(SUM(gross_catalog_value_minor), 0)::text
               AS gross_catalog_value_minor,
             COALESCE(SUM(platform_discount_minor), 0)::text
               AS platform_discount_minor,
             COALESCE(SUM(seller_discount_minor), 0)::text
               AS seller_discount_minor,
             COALESCE(SUM(buyer_product_subtotal_minor), 0)::text
               AS buyer_product_subtotal_minor
      FROM mart.completed_commercial_line_sales
      WHERE shop_id = $1
        AND sku_id IS NOT NULL
        AND paid_at >= $2::timestamptz
        AND paid_at <= $3::timestamptz
      GROUP BY sku_id
    `,
    [shop.shop_id, windowStart.toISOString(), windowEnd.toISOString()],
  );

  const cancellationResult = await timedQuery(
    'cancelled_commercial_orders_by_sku',
    `
      SELECT l.sku_id,
             COUNT(DISTINCT o.order_id)::text AS cancelled_commercial_orders,
             COUNT(*)::text AS cancelled_commercial_lines
      FROM mart.order_latest AS o
      JOIN mart.order_line_latest AS l
        ON l.shop_id = o.shop_id
       AND l.order_id = o.order_id
      WHERE o.shop_id = $1
        AND o.is_cancelled
        AND NOT o.is_sample_order
        AND NOT COALESCE(l.is_gift, false)
        AND l.sku_id IS NOT NULL
        AND o.source_created_at >= $2::timestamptz
        AND o.source_created_at <= $3::timestamptz
      GROUP BY l.sku_id
    `,
    [shop.shop_id, windowStart.toISOString(), windowEnd.toISOString()],
  );

  const refundResult = await timedQuery(
    'completed_refunds_by_sku',
    `
      SELECT l.sku_id,
             COUNT(DISTINCT r.return_id)::text AS completed_refund_cases,
             COUNT(DISTINCT r.order_id)::text AS refunded_orders,
             COUNT(*)::text AS refunded_lines,
             COALESCE(SUM(l.refund_subtotal_minor), 0)::text
               AS refund_product_subtotal_minor,
             COALESCE(SUM(l.refund_amount_minor), 0)::text
               AS refund_amount_minor
      FROM mart.refund_line_item_latest AS l
      JOIN mart.completed_refund_latest AS r
        ON r.shop_id = l.shop_id
       AND r.return_id = l.return_id
      WHERE r.shop_id = $1
        AND l.sku_id IS NOT NULL
        AND r.source_updated_at >= $2::timestamptz
        AND r.source_updated_at <= $3::timestamptz
      GROUP BY l.sku_id
    `,
    [shop.shop_id, windowStart.toISOString(), windowEnd.toISOString()],
  );

  const cancellationsBySku = new Map(
    cancellationResult.rows.map((row) => [String(row.sku_id), row]),
  );
  const refundsBySku = new Map(
    refundResult.rows.map((row) => [String(row.sku_id), row]),
  );
  const candidates = salesResult.rows
    .map((row) => {
      const cancellation = cancellationsBySku.get(String(row.sku_id));
      const refund = refundsBySku.get(String(row.sku_id));
      return {
        sku_id: String(row.sku_id),
        seller_sku: row.seller_sku,
        sku_name: row.sku_name,
        product_id: row.product_id === null ? null : String(row.product_id),
        product_name: row.product_name,
        completed_commercial_orders: toNumber(
          row,
          'completed_commercial_orders',
        ),
        completed_commercial_lines: toNumber(
          row,
          'completed_commercial_lines',
        ),
        gross_catalog_value_minor: String(row.gross_catalog_value_minor),
        platform_discount_minor: String(row.platform_discount_minor),
        seller_discount_minor: String(row.seller_discount_minor),
        buyer_product_subtotal_minor: String(
          row.buyer_product_subtotal_minor,
        ),
        cancelled_commercial_orders: cancellation
          ? toNumber(cancellation, 'cancelled_commercial_orders')
          : 0,
        cancelled_commercial_lines: cancellation
          ? toNumber(cancellation, 'cancelled_commercial_lines')
          : 0,
        completed_refund_cases: refund
          ? toNumber(refund, 'completed_refund_cases')
          : 0,
        refunded_orders: refund ? toNumber(refund, 'refunded_orders') : 0,
        refunded_lines: refund ? toNumber(refund, 'refunded_lines') : 0,
        refund_product_subtotal_minor: refund
          ? String(refund.refund_product_subtotal_minor)
          : '0',
        refund_amount_minor: refund
          ? String(refund.refund_amount_minor)
          : '0',
        manual_verification_status: 'pending_manual_verification',
      };
    })
    .filter((row) => row.completed_commercial_orders > 0)
    .sort(compareCandidates)
    .slice(0, policy.candidate_limit)
    .map((row, index) => ({ candidate_rank: index + 1, ...row }));

  const assertions = [];
  assert(
    assertions,
    'one_selected_authorized_sg_shop',
    shopResult.rows.length === 1,
    shopResult.rows.length,
    1,
  );
  assert(
    assertions,
    'window_is_30_days',
    windowEnd.getTime() - windowStart.getTime() === 30 * 86_400_000,
    windowEnd.getTime() - windowStart.getTime(),
    30 * 86_400_000,
  );
  assert(
    assertions,
    'candidates_have_completed_orders',
    candidates.every((row) => row.completed_commercial_orders > 0),
    candidates.map((row) => row.completed_commercial_orders),
    'all greater than zero',
  );
  assert(
    assertions,
    'candidate_limit_not_exceeded',
    candidates.length <= policy.candidate_limit,
    candidates.length,
    `<= ${policy.candidate_limit}`,
  );
  assert(
    assertions,
    'ranking_is_deterministic',
    candidates.every(
      (row, index) =>
        index === 0 || compareCandidates(candidates[index - 1], row) <= 0,
    ),
    true,
    true,
  );
  assert(
    assertions,
    'manual_purchase_and_ad_eligibility_not_claimed',
    candidates.every(
      (row) =>
        row.manual_verification_status ===
        'pending_manual_verification',
    ),
    true,
    true,
  );

  const queryTimings = [
    shopResult,
    anchorResult,
    salesResult,
    cancellationResult,
    refundResult,
  ].map((result) => ({
    label: result.label,
    elapsed_ms: result.elapsed_ms,
    row_count: result.rows.length,
  }));
  const report = {
    report_version: policy.report_version,
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: String(shop.shop_id),
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    data_as_of: {
      orders: new Date(ordersAsOf).toISOString(),
      sales_window_start: windowStart.toISOString(),
      sales_window_end: windowEnd.toISOString(),
      cancellation_window_start: windowStart.toISOString(),
      cancellation_window_end: windowEnd.toISOString(),
      completed_refund_window_start: windowStart.toISOString(),
      completed_refund_window_end: windowEnd.toISOString(),
    },
    policy,
    performance: {
      statement_timeout_ms: configuredTimeoutMs,
      queries: queryTimings,
      total_elapsed_ms: Number(
        (process.hrtime.bigint() - startedAt) / 1_000_000n,
      ),
    },
    candidates,
    interpretation_limits: [
      'only existing TikTok Shop platform data is used',
      'a completed order count is not a unit count',
      'cancelled records, completed refunds, and completed commercial sales are separate fact sets',
      'absence of refunds in this window is not evidence of low risk',
      'inventory, purchasable state, product anchor, ad eligibility, and creative authorization require manual evidence',
      'cost, true contribution profit, ad spend, bank receipt, and net profit remain null',
    ],
    validation: {
      all_assertions_passed: assertions.every(
        (assertion) => assertion.passed,
      ),
      assertions,
    },
  };

  const outputArgument = process.argv.find((argument) =>
    argument.startsWith('--output='),
  );
  const serialized = JSON.stringify(report, null, 2);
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
      `AD pilot candidate assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${assertion.actual} expected=${assertion.expected}`,
        )
        .join('; ')}`,
    );
  }
  if (process.argv.includes('--quiet')) {
    console.log(
      JSON.stringify({
        ok: true,
        report_version: report.report_version,
        candidate_count: candidates.length,
        top_candidates: candidates.slice(0, 5).map((row) => ({
          candidate_rank: row.candidate_rank,
          sku_id: row.sku_id,
          seller_sku: row.seller_sku,
          completed_commercial_orders: row.completed_commercial_orders,
          buyer_product_subtotal_minor:
            row.buyer_product_subtotal_minor,
        })),
        assertions: assertions.length,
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
