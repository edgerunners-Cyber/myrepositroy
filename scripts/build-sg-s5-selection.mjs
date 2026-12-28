import fs from 'node:fs';
import path from 'node:path';
import { classifySkuIdentityIntegrity } from '../lib/ops-maintenance.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const startedAt = process.hrtime.bigint();
const queryTimeoutMs = 15_000;
const reportVersion = 'sg-s5-selection-v1';
const candidateLimit = 5;
const windowDays = 30;

const policy = {
  report_version: reportVersion,
  stage: 'S5',
  currency: 'SGD',
  amount_unit: 'minor_units; divide by 100 for SGD',
  sales_window_days: windowDays,
  sales_time_field: 'paid_at',
  completed_refund_time_field: 'source_updated_at',
  completed_status:
    'completed commercial orders/lines; completed refunds use RETURN_OR_REFUND_REQUEST_COMPLETE matching refund types',
  layers: {
    head: 'at least 5 completed commercial orders in the recent 30-day window',
    waist: '2 to 4 completed commercial orders in the recent 30-day window',
    new: 'fewer than 2 recent orders and product source_created_at is inside the recent 30-day window',
    tail: 'fewer than 2 recent orders and no evidence that the product listing is new',
  },
  shortlist: {
    candidate_limit: candidateLimit,
    allowed_layers: ['head', 'waist'],
    ranking: [
      'layer head before waist',
      'recent completed commercial orders desc',
      'recent buyer product subtotal minus recent completed refunds desc',
      'recent completed refund cases asc',
      'sku_id asc',
    ],
    status:
      'provisional S5 shortlist only; not approved for S6 or advertising',
  },
  formal_break_even: {
    formula: 'discounted revenue / pre-ad contribution profit',
    rule:
      'finite value only when numerator and denominator are complete and pre-ad contribution profit is positive',
    missing_cost_result: null,
    missing_cost_candidate_eligibility: false,
  },
  target_roas: {
    rule:
      'owner supplies and approves the safety margin; target cannot be below the effective formal break-even line',
    current_result: null,
    reason:
      'formal break-even is NULL and no owner-approved safety margin is recorded',
  },
  platform_only_reference: {
    numerator:
      'finance ORDER revenue for completed commercial single-line orders whose only paid finance transaction is matched',
    denominator:
      'matching finance ORDER settlement amount for the same orders',
    formula: 'finance revenue / finance settlement',
    status:
      'observed platform-only lower reference, not formal break-even ROAS and not a launch target',
    limitation:
      'excludes all unrecorded procurement, labor, warehousing, packaging, fulfillment and other operating costs; historical channel fees may not describe a future ad order',
  },
  forbidden_in_s5: [
    'Ads data',
    'landing-page review',
    'billing-method confirmation',
    'stop-delivery confirmation',
    'inventory or purchasable-state decision',
    'ad-eligibility decision',
    'authorized-video count decision',
  ],
};

function assert(assertions, name, passed, actual, expected) {
  assertions.push({ name, passed: Boolean(passed), actual, expected });
}

function ratio(numerator, denominator) {
  if (
    numerator === null ||
    denominator === null ||
    BigInt(denominator) === 0n
  ) {
    return null;
  }
  return Number(BigInt(numerator)) / Number(BigInt(denominator));
}

function decimal(value, digits = 4) {
  return value === null || !Number.isFinite(value)
    ? null
    : Number(value.toFixed(digits));
}

function formatAmount(minor) {
  const value = BigInt(minor);
  const sign = value < 0n ? '-' : '';
  const absolute = value < 0n ? -value : value;
  return `${sign}S$${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}

function formatRatio(value) {
  return value === null ? 'NULL' : `${value.toFixed(2)}x`;
}

function formatPercent(value) {
  return value === null ? 'NULL' : `${(value * 100).toFixed(2)}%`;
}

function csvCell(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ');
}

function identityKey(row) {
  return `${row.product_id ?? ''}\u0001${row.sku_id ?? ''}`;
}

async function timedQuery(label, query, parameters = []) {
  const client = await pool.connect();
  const started = process.hrtime.bigint();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${queryTimeoutMs}ms'`);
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
    throw error;
  } finally {
    client.release();
  }
}

function renderMarkdown(report) {
  const lines = [
    '# SG-S5 选品与保本线报告',
    '',
    `实验阶段：${report.policy.stage}；数据水位：${report.data_as_of.sales_window_end}`,
    '',
    '## 结论',
    '',
    `- 本次只执行 S5，未读取 Ads，未进入 S6、S7 或 S8。`,
    `- 当前目录共 ${report.summary.catalog_sku_count} 个 SKU：头部 ${report.summary.layer_counts.head}、腰部 ${report.summary.layer_counts.waist}、新品 ${report.summary.layer_counts.new}、尾部 ${report.summary.layer_counts.tail}。`,
    `- 官方订单身份覆盖：${report.identity_coverage.official_order_identity_sku_count} 个；其中仅订单历史可见 ${report.identity_coverage.historical_order_only_sku_count} 个。该 ${report.identity_coverage.historical_order_only_sku_count} 个不伪造为当前目录，也不参与分层或候选排名。`,
    `- SKU 身份硬冲突：${report.identity_coverage.identity_conflict_count} 个。`,
    `- 正式保本 ROAS 有限数值：${report.summary.formal_break_even_candidate_count} 个。采购、人工、仓储等广告前成本缺失，完整保本 ROAS 与目标 ROAS 均为 NULL。`,
    `- 暂列 ${report.summary.provisional_shortlist_count} 个头腰观察候选。它们不是已批准投放候选，也不能进入 S6。`,
    '',
    '## S5 输入覆盖',
    '',
    '- 商品、SKU、订单、退款和平台财务：已读取数据库中该 SG 店铺的结构化快照。',
    '- 素材授权：当前迁移未定义可复核的素材授权结构化表。本项未计为通过；不用于保本计算，仍须在 S6 核对每候选至少 5 条已授权带货视频。',
    '- SG 合规：当前迁移未定义可复核的合规资料结构化表。本项未计为通过；不用于保本计算，仍须在 S6 核对 Safety Mark、海外仓与限售。',
    '',
    '## 头腰观察候选',
    '',
    '| 顺位 | 层级 | Product ID | SKU | Seller SKU | 近 30 天完成订单 | 近 30 天商品小计 | 近 30 天完成退款 | 退款观察率 | 仅平台结算参考下界 | 正式保本 ROAS | 目标 ROAS |',
    '| ---: | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const row of report.provisional_shortlist) {
    lines.push(
      `| ${row.shortlist_rank} | ${row.performance_layer} | \`${row.product_id}\` | \`${row.sku_id}\` | ${csvCell(row.seller_sku)} | ${row.recent.completed_commercial_orders} | ${formatAmount(row.recent.buyer_product_subtotal_minor)} | ${formatAmount(row.recent.refund_product_subtotal_minor)} | ${formatPercent(row.recent.completed_refund_to_sales_ratio)} | ${formatRatio(row.economics.platform_only_reference_roas)} | ${formatRatio(row.economics.break_even_roas)} | ${formatRatio(row.economics.target_roas)} |`,
    );
  }
  lines.push(
    '',
    '“仅平台结算参考下界”只使用精确单行完成订单的财务收入与结算额。它忽略所有未入账成本，因此不是完整保本线，也不是投放目标。',
    '',
    '## 头腰未入暂列',
    '',
  );
  if (report.excluded_head_waist.length === 0) {
    lines.push('- 无。');
  } else {
    lines.push('| 层级 | Product ID | SKU | Seller SKU | 近 30 天订单 | 排除原因 |');
    lines.push('| --- | --- | --- | --- | ---: | --- |');
    for (const row of report.excluded_head_waist) {
      lines.push(
        `| ${row.performance_layer} | \`${row.product_id}\` | \`${row.sku_id}\` | ${csvCell(row.seller_sku)} | ${row.recent.completed_commercial_orders} | ${row.exclusion_reasons.join('；')} |`,
      );
    }
  }
  lines.push(
    '',
    '## 其他分层排除原因',
    '',
    `- 新品 ${report.summary.layer_counts.new} 个：近期不足 2 个完成订单，尚未形成足够销售证据，不进入头腰暂列。`,
    `- 尾部 ${report.summary.layer_counts.tail} 个：近期不足 2 个完成订单，不进入头腰暂列。`,
    `- 全部 ${report.summary.catalog_sku_count} 个 SKU 都因采购、人工、仓储等成本缺失而不具备有限正式保本 ROAS；完整逐 SKU 原因见同名 JSON。`,
    '',
    '## 暂列候选待补字段',
    '',
    '- 订单行的实际售出件数或计量单位：当前订单行没有 quantity，完成订单数不能当件数。',
    '- 采购货值、头程运费、币种、生效日期及凭证。',
    '- 入库、拣货、包装和履约人工的单件成本或分摊规则。',
    '- 仓储费与 SKU 分摊规则。',
    '- 退货运输、处理费、不可回收损失及退回库存可回收价值。',
    '- 其他可分配到 SKU 的可变经营成本。',
    '- 负责人批准的目标 ROAS 安全边际；不得低于有效正式保本线。',
    '',
    '## 停止点',
    '',
    '请确认是否接受这 5 个暂列观察候选，或调整分层阈值与排序。成本补齐前没有正式保本投放候选；本阶段不进入 S6。',
    '',
  );
  return `${lines.join('\n')}\n`;
}

try {
  const shopResult = await timedQuery(
    'selected_sg_shop',
    `
      SELECT shop_id, shop_name, region
      FROM meta.authorized_shop
      WHERE selected
        AND authorized
        AND region = $1
    `,
    ['SG'],
  );
  const [shop] = shopResult.rows;
  if (!shop) {
    throw new Error('no selected authorized SG shop');
  }

  const anchorResult = await timedQuery(
    's5_data_anchors',
    `
      SELECT
        (SELECT MAX(source_updated_at)
         FROM mart.order_latest
         WHERE shop_id = $1) AS orders_as_of,
        (SELECT MAX(fetched_at)
         FROM core.product_sku_snapshot
         WHERE shop_id = $1) AS products_fetched_at,
        (SELECT MAX(source_updated_at)
         FROM mart.completed_refund_latest
         WHERE shop_id = $1) AS refunds_as_of,
        (SELECT MAX(statement_at)
         FROM mart.finance_statement_latest
         WHERE shop_id = $1) AS finance_as_of
    `,
    [shop.shop_id],
  );
  const anchors = anchorResult.rows[0];
  if (
    !anchors.orders_as_of ||
    !anchors.products_fetched_at ||
    !anchors.finance_as_of
  ) {
    throw new Error('one or more S5 data anchors are missing');
  }
  const windowEnd = new Date(anchors.orders_as_of);
  const windowStart = new Date(
    windowEnd.getTime() - windowDays * 86_400_000,
  );

  const identityResult = await timedQuery(
    's5_sku_identity_coverage',
    `
      WITH current_product AS (
        SELECT DISTINCT ON (shop_id, product_id)
               shop_id, product_id, payload
        FROM core.product_snapshot
        WHERE shop_id = $1
        ORDER BY shop_id, product_id, fetched_at DESC,
                 created_at DESC, record_hash DESC
      ), raw_catalog AS (
        SELECT p.shop_id,
               p.product_id,
               e.sku->>'id' AS sku_id
        FROM current_product AS p
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(p.payload->'skus') = 'array'
              THEN p.payload->'skus'
            ELSE '[]'::jsonb
          END
        ) AS e(sku)
      ), order_line_latest AS (
        SELECT DISTINCT ON (shop_id, order_id, line_item_id)
               shop_id, product_id, sku_id
        FROM core.order_line_item_snapshot
        WHERE shop_id = $1
        ORDER BY shop_id, order_id, line_item_id,
                 fetched_at DESC, created_at DESC, record_hash DESC
      )
      SELECT 'identity'::text AS row_kind,
             shop_id, product_id, sku_id,
             in_current_catalog, in_official_order_history
      FROM mart.shop_sku_identity
      WHERE shop_id = $1
      UNION ALL
      SELECT 'raw'::text AS row_kind,
             shop_id, product_id, sku_id,
             NULL::boolean AS in_current_catalog,
             NULL::boolean AS in_official_order_history
      FROM raw_catalog
      UNION ALL
      SELECT 'raw'::text AS row_kind,
             shop_id, product_id, sku_id,
             NULL::boolean AS in_current_catalog,
             NULL::boolean AS in_official_order_history
      FROM order_line_latest
    `,
    [shop.shop_id],
  );
  const identityRows = identityResult.rows.filter(
    (row) => row.row_kind === 'identity',
  );
  const identityInputRows = identityResult.rows.filter(
    (row) => row.row_kind === 'raw',
  );
  const identityIntegrity = classifySkuIdentityIntegrity({
    identityRows,
    orderRows: identityInputRows,
  });

  const skuResult = await timedQuery(
    's5_sku_economics',
    `
      WITH sku_current AS MATERIALIZED (
        SELECT i.shop_id, i.product_id, i.sku_id, s.seller_sku,
               s.sale_price_minor, s.currency, s.fetched_at
        FROM mart.shop_sku_identity AS i
        LEFT JOIN LATERAL (
          SELECT latest.seller_sku,
                 latest.sale_price_minor,
                 latest.currency,
                 latest.fetched_at
          FROM core.product_sku_snapshot AS latest
          WHERE latest.shop_id = i.shop_id
            AND latest.product_id = i.product_id
            AND latest.sku_id = i.sku_id
          ORDER BY latest.fetched_at DESC,
                   latest.created_at DESC, latest.record_hash DESC
          LIMIT 1
        ) AS s ON true
        WHERE i.shop_id = $1
          AND i.in_current_catalog
      ), product_current AS MATERIALIZED (
        SELECT DISTINCT ON (p.shop_id, p.product_id)
               p.shop_id, p.product_id, p.title, p.source_created_at,
               p.source_updated_at, p.fetched_at
        FROM core.product_snapshot AS p
        WHERE p.shop_id = $1
        ORDER BY p.shop_id, p.product_id, p.fetched_at DESC,
                 p.created_at DESC, p.record_hash DESC
      ), sales_recent AS (
        SELECT s.product_id,
               s.sku_id,
               COUNT(DISTINCT s.order_id)::integer AS completed_orders,
               COUNT(*)::integer AS completed_lines,
               COALESCE(SUM(s.gross_catalog_value_minor), 0)::bigint
                 AS gross_catalog_value_minor,
               COALESCE(SUM(s.platform_discount_minor), 0)::bigint
                 AS platform_discount_minor,
               COALESCE(SUM(s.seller_discount_minor), 0)::bigint
                 AS seller_discount_minor,
               COALESCE(SUM(s.buyer_product_subtotal_minor), 0)::bigint
                 AS buyer_product_subtotal_minor
        FROM mart.completed_commercial_line_sales AS s
        WHERE s.shop_id = $1
          AND s.sku_id IS NOT NULL
          AND s.product_id IS NOT NULL
          AND s.paid_at >= $2::timestamptz
          AND s.paid_at <= $3::timestamptz
        GROUP BY s.product_id, s.sku_id
      ), sales_all AS (
        SELECT s.product_id,
               s.sku_id,
               COUNT(DISTINCT s.order_id)::integer AS completed_orders_all,
               COUNT(*)::integer AS completed_lines_all,
               COALESCE(SUM(s.buyer_product_subtotal_minor), 0)::bigint
                 AS buyer_product_subtotal_all_minor
        FROM mart.completed_commercial_line_sales AS s
        WHERE s.shop_id = $1
          AND s.sku_id IS NOT NULL
          AND s.product_id IS NOT NULL
        GROUP BY s.product_id, s.sku_id
      ), refunds_all AS (
        SELECT ol.product_id,
               l.sku_id,
               COUNT(DISTINCT r.return_id)::integer AS completed_refunds,
               COUNT(*)::integer AS refund_lines,
               COALESCE(SUM(l.refund_subtotal_minor), 0)::bigint
                 AS refund_product_subtotal_minor,
               COALESCE(SUM(l.refund_amount_minor), 0)::bigint
                 AS refund_amount_minor
        FROM mart.refund_line_item_latest AS l
        JOIN mart.completed_refund_latest AS r
          ON r.shop_id = l.shop_id
         AND r.return_id = l.return_id
        JOIN mart.order_line_latest AS ol
          ON ol.shop_id = l.shop_id
         AND ol.order_id = r.order_id
         AND ol.line_item_id = l.order_line_item_id
        WHERE r.shop_id = $1
          AND l.sku_id IS NOT NULL
          AND ol.product_id IS NOT NULL
        GROUP BY ol.product_id, l.sku_id
      ), refunds_recent AS (
        SELECT ol.product_id,
               l.sku_id,
               COUNT(DISTINCT r.return_id)::integer AS completed_refunds,
               COUNT(*)::integer AS refund_lines,
               COALESCE(SUM(l.refund_subtotal_minor), 0)::bigint
                 AS refund_product_subtotal_minor,
               COALESCE(SUM(l.refund_amount_minor), 0)::bigint
                 AS refund_amount_minor
        FROM mart.refund_line_item_latest AS l
        JOIN mart.completed_refund_latest AS r
          ON r.shop_id = l.shop_id
         AND r.return_id = l.return_id
        JOIN mart.order_line_latest AS ol
          ON ol.shop_id = l.shop_id
         AND ol.order_id = r.order_id
         AND ol.line_item_id = l.order_line_item_id
        WHERE r.shop_id = $1
          AND l.sku_id IS NOT NULL
          AND ol.product_id IS NOT NULL
          AND r.source_updated_at >= $2::timestamptz
          AND r.source_updated_at <= $3::timestamptz
        GROUP BY ol.product_id, l.sku_id
      ), cancellations_recent AS (
        SELECT l.product_id,
               l.sku_id,
               COUNT(DISTINCT o.order_id)::integer AS cancelled_orders,
               COUNT(*)::integer AS cancelled_lines
        FROM mart.order_latest AS o
        JOIN mart.order_line_latest AS l
          ON l.shop_id = o.shop_id
         AND l.order_id = o.order_id
        WHERE o.shop_id = $1
          AND o.is_cancelled
          AND NOT o.is_sample_order
          AND NOT COALESCE(l.is_gift, false)
          AND l.sku_id IS NOT NULL
          AND l.product_id IS NOT NULL
          AND o.source_created_at >= $2::timestamptz
          AND o.source_created_at <= $3::timestamptz
        GROUP BY l.product_id, l.sku_id
      ), completed_line_counts AS (
        SELECT l.order_id, COUNT(*)::integer AS order_line_count
        FROM mart.order_line_latest AS l
        JOIN mart.order_latest AS o
          ON o.shop_id = l.shop_id
         AND o.order_id = l.order_id
        WHERE o.shop_id = $1
          AND o.is_commercial_completed
        GROUP BY l.order_id
      ), completed_exact AS (
        SELECT l.product_id, l.sku_id, l.order_id
        FROM mart.order_line_latest AS l
        JOIN mart.order_latest AS o
          ON o.shop_id = l.shop_id
         AND o.order_id = l.order_id
        JOIN completed_line_counts AS c
          ON c.order_id = l.order_id
        WHERE o.shop_id = $1
          AND o.is_commercial_completed
          AND NOT COALESCE(l.is_gift, false)
          AND l.sku_id IS NOT NULL
          AND l.product_id IS NOT NULL
          AND c.order_line_count = 1
      ), exact_counts AS (
        SELECT product_id, sku_id,
               COUNT(*)::integer AS exact_completed_orders
        FROM completed_exact
        GROUP BY product_id, sku_id
      ), finance_by_sku AS (
        SELECT e.product_id,
               e.sku_id,
               COUNT(DISTINCT t.order_id)::integer AS funded_orders,
               COUNT(*)::integer AS paid_order_transactions,
               COALESCE(SUM(t.revenue_amount_minor), 0)::bigint
                 AS finance_revenue_minor,
               COALESCE(SUM(t.fee_tax_amount_minor), 0)::bigint
                 AS finance_fee_tax_minor,
               COALESCE(SUM(t.shipping_cost_amount_minor), 0)::bigint
                 AS finance_shipping_minor,
               COALESCE(SUM(t.adjustment_amount_minor), 0)::bigint
                 AS finance_adjustment_minor,
               COALESCE(SUM(t.settlement_amount_minor), 0)::bigint
                 AS finance_settlement_minor
        FROM completed_exact AS e
        JOIN mart.finance_statement_transaction_latest AS t
          ON t.shop_id = $1
         AND t.order_id = e.order_id
         AND t.transaction_type = $4
         AND t.payment_status = $5
        GROUP BY e.product_id, e.sku_id
      )
      SELECT s.sku_id,
             s.product_id,
             s.seller_sku,
             s.sale_price_minor::text AS current_sale_price_minor,
             s.currency,
             p.title AS product_name,
             p.source_created_at AS product_source_created_at,
             p.source_updated_at AS product_source_updated_at,
             p.fetched_at AS product_fetched_at,
             COALESCE(sr.completed_orders, 0)::integer
               AS recent_completed_orders,
             COALESCE(sr.completed_lines, 0)::integer
               AS recent_completed_lines,
             COALESCE(sr.gross_catalog_value_minor, 0)::text
               AS recent_gross_catalog_value_minor,
             COALESCE(sr.platform_discount_minor, 0)::text
               AS recent_platform_discount_minor,
             COALESCE(sr.seller_discount_minor, 0)::text
               AS recent_seller_discount_minor,
             COALESCE(sr.buyer_product_subtotal_minor, 0)::text
               AS recent_buyer_product_subtotal_minor,
             COALESCE(sa.completed_orders_all, 0)::integer
               AS all_completed_orders,
             COALESCE(sa.completed_lines_all, 0)::integer
               AS all_completed_lines,
             COALESCE(sa.buyer_product_subtotal_all_minor, 0)::text
               AS all_buyer_product_subtotal_minor,
             COALESCE(ra.completed_refunds, 0)::integer
               AS all_completed_refunds,
             COALESCE(ra.refund_lines, 0)::integer AS all_refund_lines,
             COALESCE(ra.refund_product_subtotal_minor, 0)::text
               AS all_refund_product_subtotal_minor,
             COALESCE(ra.refund_amount_minor, 0)::text
               AS all_refund_amount_minor,
             COALESCE(rr.completed_refunds, 0)::integer
               AS recent_completed_refunds,
             COALESCE(rr.refund_lines, 0)::integer
               AS recent_refund_lines,
             COALESCE(rr.refund_product_subtotal_minor, 0)::text
               AS recent_refund_product_subtotal_minor,
             COALESCE(rr.refund_amount_minor, 0)::text
               AS recent_refund_amount_minor,
             COALESCE(cr.cancelled_orders, 0)::integer
               AS recent_cancelled_orders,
             COALESCE(cr.cancelled_lines, 0)::integer
               AS recent_cancelled_lines,
             COALESCE(ec.exact_completed_orders, 0)::integer
               AS exact_completed_orders,
             COALESCE(f.funded_orders, 0)::integer AS funded_orders,
             COALESCE(f.paid_order_transactions, 0)::integer
               AS paid_order_transactions,
             COALESCE(f.finance_revenue_minor, 0)::text
               AS finance_revenue_minor,
             COALESCE(f.finance_fee_tax_minor, 0)::text
               AS finance_fee_tax_minor,
             COALESCE(f.finance_shipping_minor, 0)::text
               AS finance_shipping_minor,
             COALESCE(f.finance_adjustment_minor, 0)::text
               AS finance_adjustment_minor,
             COALESCE(f.finance_settlement_minor, 0)::text
               AS finance_settlement_minor
      FROM sku_current AS s
      LEFT JOIN product_current AS p
        ON p.shop_id = s.shop_id
       AND p.product_id = s.product_id
      LEFT JOIN sales_recent AS sr
        ON sr.product_id = s.product_id
       AND sr.sku_id = s.sku_id
      LEFT JOIN sales_all AS sa
        ON sa.product_id = s.product_id
       AND sa.sku_id = s.sku_id
      LEFT JOIN refunds_all AS ra
        ON ra.product_id = s.product_id
       AND ra.sku_id = s.sku_id
      LEFT JOIN refunds_recent AS rr
        ON rr.product_id = s.product_id
       AND rr.sku_id = s.sku_id
      LEFT JOIN cancellations_recent AS cr
        ON cr.product_id = s.product_id
       AND cr.sku_id = s.sku_id
      LEFT JOIN exact_counts AS ec
        ON ec.product_id = s.product_id
       AND ec.sku_id = s.sku_id
      LEFT JOIN finance_by_sku AS f
        ON f.product_id = s.product_id
       AND f.sku_id = s.sku_id
      ORDER BY s.product_id, s.sku_id
    `,
    [
      shop.shop_id,
      windowStart.toISOString(),
      windowEnd.toISOString(),
      'ORDER',
      'PAID',
    ],
  );

  const rows = skuResult.rows.map((raw, skuIndex) => {
    const recentOrders = Number(raw.recent_completed_orders);
    const productCreatedAt = raw.product_source_created_at
      ? new Date(raw.product_source_created_at)
      : null;
    const isNewListing =
      productCreatedAt !== null && productCreatedAt >= windowStart;
    let performanceLayer;
    let layerBasis;
    if (recentOrders >= 5) {
      performanceLayer = 'head';
      layerBasis = 'at least 5 recent completed commercial orders';
    } else if (recentOrders >= 2) {
      performanceLayer = 'waist';
      layerBasis = '2 to 4 recent completed commercial orders';
    } else if (isNewListing) {
      performanceLayer = 'new';
      layerBasis =
        'fewer than 2 recent orders and listing creation falls inside the recent window';
    } else {
      performanceLayer = 'tail';
      layerBasis =
        productCreatedAt === null
          ? 'fewer than 2 recent orders and listing age has no evidence'
          : 'fewer than 2 recent orders and listing predates the recent window';
    }

    const recentSubtotal = BigInt(raw.recent_buyer_product_subtotal_minor);
    const recentRefund = BigInt(
      raw.recent_refund_product_subtotal_minor,
    );
    const recentNetSales = recentSubtotal - recentRefund;
    const recentRefundRatio = ratio(recentRefund, recentSubtotal);

    const allSubtotal = BigInt(raw.all_buyer_product_subtotal_minor);
    const allRefund = BigInt(raw.all_refund_product_subtotal_minor);
    const allNetSales = allSubtotal - allRefund;
    const allRefundRatio = ratio(allRefund, allSubtotal);

    const exactOrders = Number(raw.exact_completed_orders);
    const fundedOrders = Number(raw.funded_orders);
    const financeRevenue = BigInt(raw.finance_revenue_minor);
    const financeSettlement = BigInt(raw.finance_settlement_minor);
    const platformReferenceAvailable =
      exactOrders > 0 &&
      fundedOrders === exactOrders &&
      financeRevenue > 0n &&
      financeSettlement > 0n;
    const platformOnlyReference = platformReferenceAvailable
      ? decimal(ratio(financeRevenue, financeSettlement), 4)
      : null;
    const platformSettlementRatio = platformReferenceAvailable
      ? decimal(ratio(financeSettlement, financeRevenue), 6)
      : null;

    return {
      sku_id: String(raw.sku_id),
      product_id:
        raw.product_id === null ? null : String(raw.product_id),
      sku_identity_source: 'current_catalog',
      seller_sku: raw.seller_sku,
      product_name: raw.product_name,
      currency: raw.currency?.trim() || null,
      current_sale_price_minor:
        raw.current_sale_price_minor === null
          ? null
          : String(raw.current_sale_price_minor),
      product_source_created_at: raw.product_source_created_at
        ? new Date(raw.product_source_created_at).toISOString()
        : null,
      product_fetched_at: raw.product_fetched_at
        ? new Date(raw.product_fetched_at).toISOString()
        : null,
      performance_layer: performanceLayer,
      layer_basis: layerBasis,
      recent: {
        completed_commercial_orders: recentOrders,
        completed_commercial_lines: Number(raw.recent_completed_lines),
        gross_catalog_value_minor: String(
          raw.recent_gross_catalog_value_minor,
        ),
        platform_discount_minor: String(
          raw.recent_platform_discount_minor,
        ),
        seller_discount_minor: String(raw.recent_seller_discount_minor),
        buyer_product_subtotal_minor: recentSubtotal.toString(),
        completed_refunds: Number(raw.recent_completed_refunds),
        refund_lines: Number(raw.recent_refund_lines),
        refund_product_subtotal_minor: recentRefund.toString(),
        refund_amount_minor: String(raw.recent_refund_amount_minor),
        buyer_product_subtotal_after_completed_refunds_minor:
          recentNetSales.toString(),
        completed_refund_to_sales_ratio: decimal(recentRefundRatio, 6),
        cancelled_commercial_orders: Number(raw.recent_cancelled_orders),
        cancelled_commercial_lines: Number(raw.recent_cancelled_lines),
      },
      all_history: {
        completed_commercial_orders: Number(raw.all_completed_orders),
        completed_commercial_lines: Number(raw.all_completed_lines),
        buyer_product_subtotal_minor: allSubtotal.toString(),
        completed_refunds: Number(raw.all_completed_refunds),
        refund_lines: Number(raw.all_refund_lines),
        refund_product_subtotal_minor: allRefund.toString(),
        refund_amount_minor: String(raw.all_refund_amount_minor),
        buyer_product_subtotal_after_completed_refunds_minor:
          allNetSales.toString(),
        completed_refund_to_sales_ratio: decimal(allRefundRatio, 6),
      },
      platform_finance_evidence: {
        exact_completed_single_line_orders: exactOrders,
        funded_orders: fundedOrders,
        paid_order_transactions: Number(raw.paid_order_transactions),
        finance_revenue_minor: financeRevenue.toString(),
        finance_fee_tax_minor: String(raw.finance_fee_tax_minor),
        finance_shipping_minor: String(raw.finance_shipping_minor),
        finance_adjustment_minor: String(raw.finance_adjustment_minor),
        finance_settlement_minor: financeSettlement.toString(),
        platform_settlement_to_finance_revenue_ratio:
          platformSettlementRatio,
      },
      economics: {
        discounted_revenue_basis:
          'recent and all-history buyer product subtotals are reported separately; no unrecorded cost is zero-filled',
        pre_ad_contribution_profit_minor: null,
        break_even_roas: null,
        break_even_roas_status: 'NULL_missing_ad_pre_variable_costs',
        target_roas: null,
        target_roas_status:
          'NULL_no_finite_break_even_and_no_owner_approved_safety_margin',
        platform_only_reference_roas: platformOnlyReference,
        platform_only_reference_status: platformReferenceAvailable
          ? 'observed_lower_reference_not_formal_break_even'
          : 'NULL_insufficient_complete_finance_evidence',
        missing_fields: [
          'sold_units_per_order_line',
          'procurement_landed_cost_with_effective_period',
          'inbound_freight_cost',
          'packaging_and_fulfillment_labor_cost',
          'warehousing_cost_and_sku_allocation',
          'return_handling_and_nonrecoverable_loss',
          'other_sku_allocable_variable_cost',
          'owner_approved_target_roas_safety_margin',
        ],
      },
      internal_rank_inputs: {
        sku_index: skuIndex,
        recent_net_sales_minor: recentNetSales.toString(),
        recent_refund_ratio: recentRefundRatio,
      },
    };
  });

  const provisionalPool = rows
    .filter(
      (row) =>
        row.performance_layer === 'head' ||
        row.performance_layer === 'waist',
    )
    .sort((left, right) => {
      const layerOrder = { head: 0, waist: 1 };
      const leftRecentNetSales =
        BigInt(left.recent.buyer_product_subtotal_minor) -
        BigInt(left.recent.refund_product_subtotal_minor);
      const rightRecentNetSales =
        BigInt(right.recent.buyer_product_subtotal_minor) -
        BigInt(right.recent.refund_product_subtotal_minor);
      return (
        layerOrder[left.performance_layer] -
          layerOrder[right.performance_layer] ||
        right.recent.completed_commercial_orders -
          left.recent.completed_commercial_orders ||
        (leftRecentNetSales === rightRecentNetSales
          ? 0
          : rightRecentNetSales > leftRecentNetSales
            ? 1
            : -1) ||
        left.recent.completed_refunds - right.recent.completed_refunds ||
        left.product_id.localeCompare(right.product_id) ||
        left.sku_id.localeCompare(right.sku_id)
      );
    });
  const provisionalShortlist = provisionalPool
    .slice(0, candidateLimit)
    .map((row, index) => ({
      shortlist_rank: index + 1,
      ...row,
      shortlist_status:
        'provisional_observation_candidate_pending_user_confirmation_and_cost_evidence',
    }));
  const shortlistIds = new Set(
    provisionalShortlist.map(identityKey),
  );
  const rankedIds = new Map(
    provisionalPool.map((row, index) => [identityKey(row), index + 1]),
  );

  for (const row of rows) {
    const key = identityKey(row);
    const exclusionReasons = [];
    if (!shortlistIds.has(key)) {
      if (rankedIds.has(key)) {
        exclusionReasons.push(
          `outside ${candidateLimit}-candidate provisional cutoff; head/waist rank ${rankedIds.get(key)}`,
        );
      } else if (row.performance_layer === 'new') {
        exclusionReasons.push(
          'new listing with fewer than 2 recent completed orders',
        );
      } else {
        exclusionReasons.push(
          'tail with fewer than 2 recent completed orders',
        );
      }
    }
    exclusionReasons.push(
      'formal break-even candidate excluded: ad-pre variable costs are missing, so break-even ROAS is NULL',
    );
    row.exclusion_reasons = exclusionReasons;
    row.shortlist_rank = rankedIds.has(key)
      ? rankedIds.get(key)
      : null;
    row.in_provisional_shortlist = shortlistIds.has(key);
  }

  const layerCounts = {
    head: rows.filter((row) => row.performance_layer === 'head').length,
    waist: rows.filter((row) => row.performance_layer === 'waist').length,
    new: rows.filter((row) => row.performance_layer === 'new').length,
    tail: rows.filter((row) => row.performance_layer === 'tail').length,
  };
  const excludedHeadWaist = provisionalPool
    .filter((row) => !shortlistIds.has(identityKey(row)))
    .map((row) => {
      const full = rows.find(
        (candidate) => identityKey(candidate) === identityKey(row),
      );
      return {
        product_id: row.product_id,
        sku_id: row.sku_id,
        seller_sku: row.seller_sku,
        performance_layer: row.performance_layer,
        recent: row.recent,
        exclusion_reasons: full.exclusion_reasons,
      };
    });

  const currentCatalogIdentityKeys = new Set(
    identityRows
      .filter((row) => row.in_current_catalog === true)
      .map(identityKey),
  );
  const historicalOnlyIdentityKeys = new Set(
    identityRows
      .filter(
        (row) =>
          row.in_current_catalog !== true &&
          row.in_official_order_history === true,
      )
      .map(identityKey),
  );
  const outputIdentityKeys = rows.map(identityKey);
  const historicalOnlyOutputCount = outputIdentityKeys.filter((key) =>
    historicalOnlyIdentityKeys.has(key),
  ).length;

  const assertions = [];
  assert(assertions, 'one_selected_sg_shop', shopResult.rows.length === 1, shopResult.rows.length, 1);
  assert(
    assertions,
    'no_sku_identity_hard_conflicts',
    identityIntegrity.ok,
    identityIntegrity.findings,
    {
      sku_identity_missing_product_id: 0,
      sku_identity_missing_sku_id: 0,
      sku_identity_multiple_product_ids: 0,
    },
  );
  assert(
    assertions,
    'current_catalog_identity_coverage_matches',
    rows.length === currentCatalogIdentityKeys.size &&
      rows.every((row) => currentCatalogIdentityKeys.has(identityKey(row))),
    {
      output_sku_count: rows.length,
      identity_view_current_catalog_sku_count:
        currentCatalogIdentityKeys.size,
    },
    'equal and every output identity is in current catalog',
  );
  assert(
    assertions,
    'output_rows_use_current_catalog_identity_only',
    rows.every(
      (row) =>
        row.sku_identity_source === 'current_catalog' &&
        !historicalOnlyIdentityKeys.has(identityKey(row)),
    ),
    rows.reduce((counts, row) => {
      const source = row.sku_identity_source ?? 'missing';
      counts[source] = (counts[source] ?? 0) + 1;
      return counts;
    }, {}),
    { current_catalog: rows.length },
  );
  assert(
    assertions,
    'historical_only_identities_excluded_from_output',
    historicalOnlyOutputCount === 0,
    historicalOnlyOutputCount,
    0,
  );
  assert(
    assertions,
    'catalog_output_identity_is_unique',
    new Set(outputIdentityKeys).size === outputIdentityKeys.length,
    new Set(outputIdentityKeys).size,
    outputIdentityKeys.length,
  );
  assert(
    assertions,
    'sales_window_is_30_days',
    windowEnd.getTime() - windowStart.getTime() ===
      windowDays * 86_400_000,
    windowEnd.getTime() - windowStart.getTime(),
    windowDays * 86_400_000,
  );
  assert(
    assertions,
    'all_catalog_skus_assigned_one_layer',
    rows.every((row) =>
      ['head', 'waist', 'new', 'tail'].includes(row.performance_layer),
    ),
    rows.length,
    rows.length,
  );
  assert(
    assertions,
    'provisional_shortlist_has_3_to_5_rows',
    provisionalShortlist.length >= 3 &&
      provisionalShortlist.length <= 5,
    provisionalShortlist.length,
    '3..5',
  );
  assert(
    assertions,
    'shortlist_only_uses_head_or_waist',
    provisionalShortlist.every((row) =>
      ['head', 'waist'].includes(row.performance_layer),
    ),
    provisionalShortlist.map((row) => row.performance_layer),
    'head|waist',
  );
  assert(
    assertions,
    'formal_break_even_is_null_when_costs_missing',
    rows.every(
      (row) =>
        row.economics.break_even_roas === null &&
        row.economics.pre_ad_contribution_profit_minor === null,
    ),
    true,
    true,
  );
  assert(
    assertions,
    'target_roas_is_null_without_formal_break_even_and_approved_margin',
    rows.every((row) => row.economics.target_roas === null),
    true,
    true,
  );
  assert(
    assertions,
    'no_formal_break_even_candidates_claim',
    rows.every((row) =>
      row.exclusion_reasons.some((reason) =>
        reason.includes('formal break-even candidate excluded'),
      ),
    ),
    true,
    true,
  );
  assert(
    assertions,
    'no_ads_or_s6_evidence_queried',
    !skuResult.rows.some((row) =>
      Object.keys(row).some((key) => key.startsWith('ad_')),
    ),
    true,
    true,
  );

  const queryTimings = [
    shopResult,
    anchorResult,
    identityResult,
    skuResult,
  ].map(
    (result) => ({
      label: result.label,
      elapsed_ms: result.elapsed_ms,
      row_count: result.rows.length,
    }),
  );
  const report = {
    report_version: reportVersion,
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: String(shop.shop_id),
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: policy.amount_unit,
    },
    data_as_of: {
      orders: new Date(anchors.orders_as_of).toISOString(),
      products_fetched_at: new Date(
        anchors.products_fetched_at,
      ).toISOString(),
      refunds: anchors.refunds_as_of
        ? new Date(anchors.refunds_as_of).toISOString()
        : null,
      finance: new Date(anchors.finance_as_of).toISOString(),
      sales_window_start: windowStart.toISOString(),
      sales_window_end: windowEnd.toISOString(),
      completed_refund_window_start: windowStart.toISOString(),
      completed_refund_window_end: windowEnd.toISOString(),
    },
    policy,
    identity_coverage: {
      ...identityIntegrity.metrics,
      historical_only_policy:
        'excluded from current catalog layers and ranking',
      hard_conflict_samples: identityIntegrity.samples,
    },
    input_coverage: {
      products_skus_orders_refunds_finance: {
        status: 'available_in_structured_snapshots',
        used_by_s5_economics: true,
      },
      material_authorization: {
        status: 'no_reviewable_structured_dataset_in_current_migrations',
        used_by_s5_economics: false,
        counted_as_passed: false,
        required_gate_stage: 'S6',
      },
      sg_compliance: {
        status: 'no_reviewable_structured_dataset_in_current_migrations',
        used_by_s5_economics: false,
        counted_as_passed: false,
        required_gate_stage: 'S6',
      },
    },
    summary: {
      catalog_sku_count: rows.length,
      layer_counts: layerCounts,
      head_waist_pool_count: provisionalPool.length,
      provisional_shortlist_count: provisionalShortlist.length,
      formal_break_even_candidate_count: 0,
      formal_break_even_candidate_count_reason:
        'all SKU ad-pre variable costs are missing and break-even ROAS is NULL',
      target_roas_count: 0,
      next_stage_entered: false,
    },
    provisional_shortlist: provisionalShortlist,
    excluded_head_waist: excludedHeadWaist,
    skus: rows,
    validation: {
      all_assertions_passed: assertions.every(
        (assertion) => assertion.passed,
      ),
      assertions,
    },
    performance: {
      statement_timeout_ms: queryTimeoutMs,
      queries: queryTimings,
      total_elapsed_ms: Number(
        (process.hrtime.bigint() - startedAt) / 1_000_000n,
      ),
    },
    interpretation_limits: [
      'S5 only; no Ads, S6 eligibility, S7 configuration, or S8 review is evaluated',
      'official order-history-only SKU identities are not current catalog facts and are excluded from current catalog layers and ranking',
      'completed order counts are not unit counts because quantity is unavailable',
      'recent refunds and recent sales are separate date-window facts and are not a matched cohort',
      'an observed refund rate of zero is not evidence of low future return risk',
      'the platform-only reference ignores missing costs and can only be a lower observed reference',
      'formal break-even ROAS and target ROAS remain NULL',
    ],
  };

  const failedAssertions = assertions.filter(
    (assertion) => !assertion.passed,
  );
  if (failedAssertions.length > 0) {
    throw new Error(
      `S5 assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${JSON.stringify(assertion.actual)} expected=${JSON.stringify(assertion.expected)}`,
        )
        .join('; ')}`,
    );
  }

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
    fs.writeFileSync(requestedPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const markdownPath = requestedPath.replace(/\.json$/u, '.md');
    fs.writeFileSync(markdownPath, renderMarkdown(report), 'utf8');
  }

  const compact = {
    ok: true,
    report_version: reportVersion,
    data_as_of: report.data_as_of,
    layer_counts: layerCounts,
    provisional_shortlist: provisionalShortlist.map((row) => ({
      rank: row.shortlist_rank,
      layer: row.performance_layer,
      product_id: row.product_id,
      sku_id: row.sku_id,
      seller_sku: row.seller_sku,
      recent_orders: row.recent.completed_commercial_orders,
      recent_sales_minor:
        row.recent.buyer_product_subtotal_minor,
      recent_refunds_minor:
        row.recent.refund_product_subtotal_minor,
      platform_only_reference_roas:
        row.economics.platform_only_reference_roas,
      break_even_roas: row.economics.break_even_roas,
      target_roas: row.economics.target_roas,
    })),
    assertions: assertions.length,
    total_elapsed_ms: report.performance.total_elapsed_ms,
  };
  if (!process.argv.includes('--quiet')) {
    console.log(JSON.stringify(compact, null, 2));
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
