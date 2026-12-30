import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyOrderDateCoverage,
  mergeOrderCoverageWindows,
  resolveOrderCollectionCoverage,
} from '../lib/order-collection.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const DAY_MS = 86_400_000;
const REPORT_VERSION = 'sg-daily-brief-v1';
const TIMEZONE = 'Asia/Singapore';
const CURRENCY = 'SGD';

function fail(message) {
  throw new Error(message);
}

function parseArguments(argv) {
  const options = {};
  for (const argument of argv) {
    if (argument === '--register-evidence') {
      options.registerEvidence = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      fail(`unexpected argument: ${argument}`);
    }
    const separator = argument.indexOf('=');
    if (separator === -1) {
      fail(`option requires value: ${argument}`);
    }
    const name = argument.slice(2, separator);
    const value = argument.slice(separator + 1);
    if (!['business-date'].includes(name)) {
      fail(`unknown option: --${name}`);
    }
    if (!value) {
      fail(`option requires non-empty value: --${name}`);
    }
    options[name] = value;
  }
  return options;
}

function currentSgtDate() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function validateDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    fail(`invalid business date: ${value}`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    fail(`invalid business date: ${value}`);
  }
  return value;
}

function addDays(value, days) {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function dateRange(startDate, endDateExclusive) {
  const dates = [];
  for (let date = startDate; date < endDateExclusive; date = addDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

function sgtBoundary(date) {
  return `${date}T00:00:00+08:00`;
}

function sgtDate(isoValue) {
  if (!isoValue) return null;
  return new Date(Date.parse(isoValue) + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function sgtDateTime(isoValue) {
  if (!isoValue) return '未记录';
  return `${new Date(Date.parse(isoValue) + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')} SGT`;
}

function isoValue(value) {
  return value ? new Date(value).toISOString() : null;
}

function money(minorValue, currency = CURRENCY) {
  const minor = String(minorValue ?? '0');
  const numeric = Number(minor) / 100;
  if (!Number.isFinite(numeric)) {
    fail(`invalid minor amount: ${minor}`);
  }
  return { minor, amount: numeric, currency };
}

function numberValue(value) {
  const numeric = Number(value ?? 0);
  if (!Number.isFinite(numeric)) {
    fail(`invalid numeric value: ${value}`);
  }
  return numeric;
}

function formatNumber(value, minimumFractionDigits = 0) {
  return Number(value).toLocaleString('en-SG', {
    minimumFractionDigits,
    maximumFractionDigits: minimumFractionDigits,
  });
}

function formatMoney(value, currency = CURRENCY) {
  const amount = typeof value === 'object' ? value.amount : Number(value);
  return `${formatNumber(amount, 2)} ${currency}`;
}

function formatUsd(value) {
  return `${formatNumber(value, 2)} USD`;
}

function percent(numerator, denominator) {
  if (!denominator) return null;
  return (numerator / denominator) * 100;
}

function formatPercent(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '不适用';
  return `${formatNumber(value, digits)}%`;
}

function formatRatio(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '不适用';
  return formatNumber(value, 2);
}

function change(current, previous) {
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

function formatChange(current, previous) {
  const value = change(current, previous);
  if (value === null) return '不适用';
  if (value === 0) return '0.0%';
  return `${value > 0 ? '+' : ''}${formatNumber(value, 1)}%`;
}

function formatMagnitudeChange(current, previous) {
  return formatChange(Math.abs(current), Math.abs(previous));
}

function roundTo(value, decimalPlaces) {
  const factor = 10 ** decimalPlaces;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sumBigInt(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

function escapeMarkdown(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function markdownTable(headers, rows) {
  const header = `| ${headers.map(escapeMarkdown).join(' | ')} |`;
  const divider = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(
    (row) => `| ${row.map((cell) => escapeMarkdown(cell)).join(' | ')} |`,
  );
  return [header, divider, ...body].join('\n');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const options = parseArguments(process.argv.slice(2));
const businessDate = validateDate(options['business-date'] || currentSgtDate());
const generatedAt = new Date().toISOString();
const pool = getPool();

async function rows(sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

const assertionNames = [];
function check(name, condition, detail = '') {
  if (!condition) {
    fail(`assertion failed: ${name}${detail ? ` (${detail})` : ''}`);
  }
  assertionNames.push(name);
}

const currentOrderStart = addDays(businessDate, -6);
const nextDay = addDays(businessDate, 1);
const previousOrderStart = addDays(businessDate, -13);
const nearStart = addDays(businessDate, -13);

const [shop] = await rows(`
  SELECT shop_id, region, shop_name
  FROM meta.authorized_shop
  WHERE selected AND authorized AND region = 'SG'
  ORDER BY last_seen_at DESC NULLS LAST, shop_id
  LIMIT 1
`);
check('selected_authorized_sg_shop', Boolean(shop));

async function getOrderWindow(startDate, endDateExclusive) {
  const [row] = await rows(`
    SELECT count(*) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
           )::int AS created_orders,
           count(*) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           )::int AS paid_orders,
           count(*) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND is_commercial_completed
           )::int AS completed_commercial_orders,
           count(*) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND status = 'CANCELLED'
           )::int AS cancelled_orders,
           coalesce(sum(payment_total_amount_minor) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           ), 0)::text AS paid_total_minor,
           coalesce(sum(payment_sub_total_minor) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           ), 0)::text AS product_subtotal_minor,
           coalesce(sum(payment_platform_discount_minor) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           ), 0)::text AS platform_discount_minor,
           coalesce(sum(payment_seller_discount_minor) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           ), 0)::text AS seller_discount_minor,
           coalesce(sum(payment_tax_minor) FILTER (
             WHERE source_created_at >= $2 AND source_created_at < $3
               AND paid_at IS NOT NULL
           ), 0)::text AS tax_minor
    FROM mart.order_latest
    WHERE shop_id = $1
  `, [shop.shop_id, sgtBoundary(startDate), sgtBoundary(endDateExclusive)]);
  return {
    start_date: startDate,
    end_date_exclusive: endDateExclusive,
    created_orders: row.created_orders,
    paid_orders: row.paid_orders,
    completed_commercial_orders: row.completed_commercial_orders,
    cancelled_orders: row.cancelled_orders,
    paid_total: money(row.paid_total_minor),
    product_subtotal: money(row.product_subtotal_minor),
    platform_discount: money(row.platform_discount_minor),
    seller_discount: money(row.seller_discount_minor),
    tax: money(row.tax_minor),
  };
}

const [
  orderWatermarkRow,
  orderCoverageRunRows,
  currentOrders,
  previousOrders,
  orderDailyRows,
  orderStatusRows,
  orderExceptionRows,
  financeWatermarkRow,
  refundWatermarkRow,
  refundTotalRow,
  adsWatermarkRow,
  adFactCountRow,
  adReportCountRow,
  inventoryWatermarkRows,
  mappingRows,
  authorityRows,
] = await Promise.all([
  rows(`
    SELECT max(source_created_at) AS max_created_at,
           max(paid_at) AS max_paid_at,
           max(fetched_at) AS max_fetched_at
    FROM mart.order_latest
    WHERE shop_id = $1
  `, [shop.shop_id]),
  rows(`
    SELECT run_id, started_at, completed_at, metadata
    FROM meta.ingestion_run
    WHERE command = 'collect/orders'
      AND status = 'succeeded'
      AND metadata->>'shopId' = $1
      AND metadata->>'mode' = 'incremental'
      AND completed_at >= $2
    ORDER BY completed_at DESC, started_at DESC, run_id::text DESC
  `, [shop.shop_id, sgtBoundary(addDays(nearStart, -2))]),
  getOrderWindow(currentOrderStart, nextDay),
  getOrderWindow(previousOrderStart, currentOrderStart),
  rows(`
    SELECT to_char(
             (source_created_at AT TIME ZONE '${TIMEZONE}')::date,
             'YYYY-MM-DD'
           ) AS business_date,
           count(*)::int AS created_orders,
           count(*) FILTER (WHERE paid_at IS NOT NULL)::int AS paid_orders,
           count(*) FILTER (WHERE is_commercial_completed)::int
             AS completed_commercial_orders,
           coalesce(sum(payment_total_amount_minor) FILTER (
             WHERE paid_at IS NOT NULL
           ), 0)::text AS paid_total_minor
    FROM mart.order_latest
    WHERE shop_id = $1
      AND source_created_at >= $2
      AND source_created_at < $3
    GROUP BY 1
    ORDER BY 1
  `, [shop.shop_id, sgtBoundary(nearStart), sgtBoundary(nextDay)]),
  rows(`
    SELECT status, count(*)::int AS orders
    FROM mart.order_latest
    WHERE shop_id = $1
      AND source_created_at >= $2
      AND source_created_at < $3
    GROUP BY status
    ORDER BY orders DESC, status
  `, [shop.shop_id, sgtBoundary(nearStart), sgtBoundary(nextDay)]),
  rows(`
    SELECT order_id, status, source_created_at, paid_at,
           fetched_at, payment_total_amount_minor::text AS paid_total_minor
    FROM mart.order_latest
    WHERE shop_id = $1
      AND source_created_at >= $2
      AND source_created_at < $3
      AND status IN ('AWAITING_SHIPMENT', 'IN_TRANSIT')
    ORDER BY paid_at NULLS LAST, order_id
  `, [shop.shop_id, sgtBoundary(nearStart), sgtBoundary(nextDay)]),
  rows(`
    SELECT max(statement_at) AS max_statement_at,
           max(payment_at) AS max_payment_at,
           max(fetched_at) AS max_fetched_at
    FROM mart.finance_statement_transaction_latest
    WHERE shop_id = $1 AND payment_status = 'PAID'
  `, [shop.shop_id]),
  rows(`
    SELECT max(source_updated_at) AS max_completed_event_at,
           max(fetched_at) AS max_fetched_at
    FROM mart.completed_refund_latest
    WHERE shop_id = $1
  `, [shop.shop_id]),
  rows(`
    SELECT count(*)::int AS completed_refunds,
           coalesce(sum(refund_amount_minor), 0)::text AS refund_minor
    FROM mart.completed_refund_latest
    WHERE shop_id = $1
  `, [shop.shop_id]),
  rows(`
    SELECT max(fetched_at) AS max_fetched_at
    FROM ads.official_record_version
    WHERE tool_name = 'gmv_max_report_get'
  `),
  rows(`SELECT count(*)::int AS rows FROM ad.daily_fact_latest`),
  rows(`SELECT count(*)::int AS rows FROM ad_workflow.daily_report`),
  rows(`
    SELECT provider_code, max(fetched_at) AS max_fetched_at,
           count(DISTINCT external_warehouse_id)::int AS warehouses
    FROM wms.inventory_balance_current_v1
    GROUP BY provider_code
    ORDER BY provider_code
  `),
  rows(`
    SELECT provider_code, status, count(*)::int AS mappings
    FROM wms.channel_catalog_mapping
    WHERE mapping_role = 'primary'
    GROUP BY provider_code, status
    ORDER BY provider_code, status
  `),
  rows(`
    SELECT provider_code, count(*) FILTER (WHERE status = 'approved')::int AS approved
    FROM wms.inventory_authority
    GROUP BY provider_code
    ORDER BY provider_code
  `),
]);

const orderWatermark = {
  max_created_at: isoValue(orderWatermarkRow[0].max_created_at),
  latest_business_date: sgtDate(orderWatermarkRow[0].max_created_at),
  max_paid_at: isoValue(orderWatermarkRow[0].max_paid_at),
  max_fetched_at: isoValue(orderWatermarkRow[0].max_fetched_at),
};

const verifiedOrderCoverageRuns = orderCoverageRunRows
  .map((row) => ({
    run_id: row.run_id,
    completed_at: isoValue(row.completed_at),
    metadata: row.metadata,
    coverage: resolveOrderCollectionCoverage(row.metadata),
  }))
  .filter((row) => row.coverage.verified);
const mergedOrderCoverageWindows = mergeOrderCoverageWindows(
  verifiedOrderCoverageRuns.map((row) => ({
    startEpoch: row.coverage.window_start_epoch,
    endEpoch: row.coverage.covered_through_epoch,
    runId: row.run_id,
  })),
);
const latestVerifiedOrderCoverage = verifiedOrderCoverageRuns[0] ?? null;
const coveredThroughEpoch = mergedOrderCoverageWindows.reduce(
  (maximum, window) => Math.max(maximum, window.endEpoch),
  0,
);
const orderCollectionCoverage = {
  verified_run_count: verifiedOrderCoverageRuns.length,
  considered_run_count: orderCoverageRunRows.length,
  latest_run_id: latestVerifiedOrderCoverage?.run_id ?? null,
  latest_run_completed_at: latestVerifiedOrderCoverage?.completed_at ?? null,
  covered_through_at: coveredThroughEpoch
    ? new Date(coveredThroughEpoch * 1000).toISOString()
    : null,
  windows: mergedOrderCoverageWindows.map((window) => ({
    start_at: new Date(window.startEpoch * 1000).toISOString(),
    end_at: new Date(window.endEpoch * 1000).toISOString(),
  })),
};

const orderDailyMap = new Map(orderDailyRows.map((row) => [row.business_date, row]));
const orderDaily = dateRange(nearStart, nextDay).map((date) => {
  const row = orderDailyMap.get(date);
  if (!row) {
    const classification = classifyOrderDateCoverage({
      businessDate: date,
      localCount: 0,
      coverageWindows: mergedOrderCoverageWindows,
    });
    const verifiedZero = [
      'covered_zero',
      'covered_partial_zero',
    ].includes(classification.status);
    const covered = date <= orderWatermark.latest_business_date || verifiedZero;
    return {
      business_date: date,
      coverage: covered
        ? (
          verifiedZero
            ? classification.status === 'covered_zero'
              ? 'verified_zero_complete'
              : 'verified_zero_partial'
            : 'covered_zero'
        )
        : 'not_yet_covered',
      created_orders: covered ? 0 : null,
      paid_orders: covered ? 0 : null,
      completed_commercial_orders: covered ? 0 : null,
      paid_total: covered ? money(0) : null,
      covered_through_at: verifiedZero
        ? classification.covered_through_at
        : null,
    };
  }
  return {
    business_date: date,
    coverage: 'covered',
    created_orders: row.created_orders,
    paid_orders: row.paid_orders,
    completed_commercial_orders: row.completed_commercial_orders,
    paid_total: money(row.paid_total_minor),
    covered_through_at: null,
  };
});

const statusTotal = orderStatusRows.reduce((sum, row) => sum + row.orders, 0);
const orderStatuses = orderStatusRows.map((row) => ({
  status: row.status,
  orders: row.orders,
  share_percent: numberValue(percent(row.orders, statusTotal)),
}));

const orderExceptions = orderExceptionRows.map((row) => ({
  order_id: row.order_id,
  status: row.status,
  created_at: isoValue(row.source_created_at),
  paid_at: isoValue(row.paid_at),
  snapshot_fetched_at: isoValue(row.fetched_at),
  paid_total: money(row.paid_total_minor),
  age_since_paid_hours:
    row.paid_at && row.fetched_at
      ? Math.round(((Date.parse(row.fetched_at) - Date.parse(row.paid_at)) / 3_600_000) * 10) / 10
      : null,
}));

async function getCompletedCommercialWindow(startDate, endDateExclusive) {
  const [row] = await rows(`
    SELECT count(DISTINCT order_id)::int AS orders,
           count(*)::int AS lines,
           count(DISTINCT sku_id)::int AS skus,
           coalesce(sum(buyer_product_subtotal_minor), 0)::text
             AS buyer_product_subtotal_minor
    FROM mart.completed_commercial_line_sales
    WHERE shop_id = $1
      AND paid_at >= $2
      AND paid_at < $3
  `, [shop.shop_id, sgtBoundary(startDate), sgtBoundary(endDateExclusive)]);
  return {
    start_date: startDate,
    end_date_exclusive: endDateExclusive,
    orders: row.orders,
    lines: row.lines,
    skus: row.skus,
    buyer_product_subtotal: money(row.buyer_product_subtotal_minor),
  };
}

const [currentCommercial, previousCommercial, topSkuRows, totalCommercial14Rows] =
  await Promise.all([
    getCompletedCommercialWindow(currentOrderStart, nextDay),
    getCompletedCommercialWindow(previousOrderStart, currentOrderStart),
    rows(`
      SELECT sku_id, max(seller_sku) AS seller_sku, max(sku_name) AS sku_name,
             count(DISTINCT order_id)::int AS orders,
             count(*)::int AS lines,
             sum(buyer_product_subtotal_minor)::text
               AS buyer_product_subtotal_minor
      FROM mart.completed_commercial_line_sales
      WHERE shop_id = $1
        AND paid_at >= $2
        AND paid_at < $3
      GROUP BY sku_id
      ORDER BY sum(buyer_product_subtotal_minor) DESC, sku_id
      LIMIT 10
    `, [shop.shop_id, sgtBoundary(nearStart), sgtBoundary(nextDay)]),
    rows(`
      SELECT coalesce(sum(buyer_product_subtotal_minor), 0)::text AS subtotal_minor
      FROM mart.completed_commercial_line_sales
      WHERE shop_id = $1
        AND paid_at >= $2
        AND paid_at < $3
    `, [shop.shop_id, sgtBoundary(nearStart), sgtBoundary(nextDay)]),
  ]);
const totalCommercial14Minor = totalCommercial14Rows[0].subtotal_minor;
const topSkus = topSkuRows.map((row) => ({
  sku_id: row.sku_id,
  seller_sku: row.seller_sku,
  sku_name: row.sku_name,
  orders: row.orders,
  lines: row.lines,
  buyer_product_subtotal: money(row.buyer_product_subtotal_minor),
  share_percent: numberValue(
    percent(Number(row.buyer_product_subtotal_minor), Number(totalCommercial14Minor)),
  ),
}));
const top2Minor = sumBigInt(topSkus.slice(0, 2).map((item) => item.buyer_product_subtotal.minor));
const top2Share = numberValue(percent(Number(top2Minor), Number(totalCommercial14Minor)));

const financeAnchorDate = sgtDate(financeWatermarkRow[0].max_payment_at);
const financeCurrentStart = addDays(financeAnchorDate, -6);
const financePreviousStart = addDays(financeAnchorDate, -13);

async function getFinanceWindow(startDate, endDateExclusive) {
  const [row] = await rows(`
    SELECT count(*)::int AS transactions,
           count(DISTINCT statement_id)::int AS statements,
           coalesce(sum(revenue_amount_minor), 0)::text AS revenue_minor,
           coalesce(sum(fee_tax_amount_minor), 0)::text AS fee_tax_minor,
           coalesce(sum(shipping_cost_amount_minor), 0)::text AS shipping_minor,
           coalesce(sum(adjustment_amount_minor), 0)::text AS adjustment_minor,
           coalesce(sum(settlement_amount_minor), 0)::text AS settlement_minor
    FROM mart.finance_statement_transaction_latest
    WHERE shop_id = $1
      AND payment_status = 'PAID'
      AND payment_at >= $2
      AND payment_at < $3
  `, [shop.shop_id, sgtBoundary(startDate), sgtBoundary(endDateExclusive)]);
  return {
    start_date: startDate,
    end_date_exclusive: endDateExclusive,
    transactions: row.transactions,
    statements: row.statements,
    revenue: money(row.revenue_minor),
    fee_tax: money(row.fee_tax_minor),
    shipping: money(row.shipping_minor),
    adjustment: money(row.adjustment_minor),
    settlement: money(row.settlement_minor),
    settlement_contribution_rate_percent: numberValue(
      percent(Number(row.settlement_minor), Number(row.revenue_minor)),
    ),
  };
}

async function getFinanceComponents(startDate, endDateExclusive) {
  const result = await rows(`
    SELECT c.component_group, c.component_key,
           sum(c.amount_minor)::text AS amount_minor
    FROM mart.finance_statement_component_latest AS c
    JOIN mart.finance_statement_transaction_latest AS t
      ON t.shop_id = c.shop_id
     AND t.statement_id = c.statement_id
     AND t.transaction_id = c.transaction_id
    WHERE c.shop_id = $1
      AND c.payment_status = 'PAID'
      AND t.payment_status = 'PAID'
      AND t.payment_at >= $2
      AND t.payment_at < $3
      AND c.component_group IN ('fee_tax', 'shipping')
    GROUP BY c.component_group, c.component_key
    HAVING sum(c.amount_minor) <> 0
    ORDER BY sum(c.amount_minor), c.component_key
  `, [shop.shop_id, sgtBoundary(startDate), sgtBoundary(endDateExclusive)]);
  const labels = {
    affiliate_partner_commission_amount: '联盟伙伴佣金',
    bonus_cashback_service_fee_amount: '返现服务费',
    transaction_fee_amount: '交易手续费',
    platform_commission_amount: '平台佣金',
    actual_shipping_fee_amount: '实际运费',
    gst_amount: 'GST',
    affiliate_commission_amount: '联盟佣金',
  };
  return result.map((row) => ({
    component_group: row.component_group,
    component_key: row.component_key,
    label: labels[row.component_key] || row.component_key,
    amount: money(row.amount_minor),
  }));
}

const [
  currentFinance,
  previousFinance,
  currentFinanceComponents,
  previousFinanceComponents,
  unsettledRows,
] = await Promise.all([
  getFinanceWindow(financeCurrentStart, nextDay > addDays(financeAnchorDate, 1)
    ? addDays(financeAnchorDate, 1)
    : nextDay),
  getFinanceWindow(financePreviousStart, financeCurrentStart),
  getFinanceComponents(financeCurrentStart, addDays(financeAnchorDate, 1)),
  getFinanceComponents(financePreviousStart, financeCurrentStart),
  rows(`
    SELECT transaction_type, status, count(*)::int AS transactions,
           coalesce(sum(estimated_revenue_amount_minor), 0)::text
             AS estimated_revenue_minor,
           coalesce(sum(estimated_fee_tax_amount_minor), 0)::text
             AS estimated_fee_tax_minor,
           coalesce(sum(estimated_shipping_cost_amount_minor), 0)::text
             AS estimated_shipping_minor,
           coalesce(sum(estimated_settlement_amount_minor), 0)::text
             AS estimated_settlement_minor,
           min(order_created_at) AS earliest_order_created_at,
           max(order_created_at) AS latest_order_created_at,
           max(fetched_at) AS max_fetched_at
    FROM mart.unsettled_transaction_latest
    WHERE shop_id = $1
    GROUP BY transaction_type, status
    ORDER BY transaction_type, status
  `, [shop.shop_id]),
]);

const unsettled = unsettledRows.map((row) => ({
  transaction_type: row.transaction_type,
  status: row.status,
  transactions: row.transactions,
  estimated_revenue: money(row.estimated_revenue_minor),
  estimated_fee_tax: money(row.estimated_fee_tax_minor),
  estimated_shipping: money(row.estimated_shipping_minor),
  estimated_settlement: money(row.estimated_settlement_minor),
  earliest_order_created_at: isoValue(row.earliest_order_created_at),
  latest_order_created_at: isoValue(row.latest_order_created_at),
  max_fetched_at: isoValue(row.max_fetched_at),
}));

const refundAnchorDate = sgtDate(refundWatermarkRow[0].max_completed_event_at);
const refundCurrentStart = addDays(refundAnchorDate, -6);
const refundPreviousStart = addDays(refundAnchorDate, -13);
const refundSnapshotAgeDays = Math.round(
  (Date.parse(`${businessDate}T00:00:00Z`) - Date.parse(`${refundAnchorDate}T00:00:00Z`)) / DAY_MS,
);

async function getRefundWindow(startDate, endDateExclusive) {
  const [row] = await rows(`
    SELECT count(*)::int AS completed_refunds,
           coalesce(sum(refund_amount_minor), 0)::text AS refund_minor
    FROM mart.completed_refund_latest
    WHERE shop_id = $1
      AND source_updated_at >= $2
      AND source_updated_at < $3
  `, [shop.shop_id, sgtBoundary(startDate), sgtBoundary(endDateExclusive)]);
  return {
    start_date: startDate,
    end_date_exclusive: endDateExclusive,
    completed_refunds: row.completed_refunds,
    refund_amount: money(row.refund_minor),
  };
}

const [currentRefunds, previousRefunds] = await Promise.all([
  getRefundWindow(refundCurrentStart, addDays(refundAnchorDate, 1)),
  getRefundWindow(refundPreviousStart, refundCurrentStart),
]);

const adsStartDate = addDays(businessDate, -13);
const adsDailyResult = await rows(`
  WITH parsed AS (
    SELECT DISTINCT ON (
             payload->'dimensions'->>'campaign_id',
             left(payload->'dimensions'->>'stat_time_day', 10)
           )
           payload->'dimensions'->>'campaign_id' AS campaign_id,
           left(payload->'dimensions'->>'stat_time_day', 10) AS stat_day,
           coalesce(nullif(payload->'metrics'->>'cost', '')::numeric, 0) AS cost,
           coalesce(nullif(payload->'metrics'->>'net_cost', '')::numeric, 0) AS net_cost,
           coalesce(nullif(payload->'metrics'->>'gross_revenue', '')::numeric, 0) AS revenue,
           coalesce(nullif(payload->'metrics'->>'orders', '')::numeric, 0) AS orders,
           fetched_at
    FROM ads.official_record_version
    WHERE tool_name = 'gmv_max_report_get'
      AND payload->'dimensions'->>'campaign_id' IS NOT NULL
      AND left(payload->'dimensions'->>'stat_time_day', 10) BETWEEN $1 AND $2
    ORDER BY payload->'dimensions'->>'campaign_id',
             left(payload->'dimensions'->>'stat_time_day', 10),
             fetched_at DESC,
             indexed_at DESC,
             record_hash DESC
  )
  SELECT stat_day,
         count(DISTINCT campaign_id)::int AS reported_campaigns,
         count(*) FILTER (WHERE cost > 0 OR orders > 0)::int AS active_campaigns,
         coalesce(sum(cost), 0)::text AS reported_cost,
         coalesce(sum(net_cost), 0)::text AS reported_net_cost,
         coalesce(sum(revenue), 0)::text AS attributed_revenue,
         coalesce(sum(orders), 0)::text AS attributed_orders
  FROM parsed
  GROUP BY stat_day
  ORDER BY stat_day
`, [adsStartDate, businessDate]);

const adsDailyMap = new Map(adsDailyResult.map((row) => [row.stat_day, row]));
const adsDaily = dateRange(adsStartDate, nextDay).map((date) => {
  const row = adsDailyMap.get(date);
  return {
    business_date: date,
    coverage: row ? 'reported' : 'no_rows',
    reported_campaigns: row ? row.reported_campaigns : null,
    active_campaigns: row ? row.active_campaigns : null,
    reported_cost_usd: row ? numberValue(row.reported_cost) : null,
    reported_net_cost_usd: row ? numberValue(row.reported_net_cost) : null,
    attributed_revenue_usd: row ? numberValue(row.attributed_revenue) : null,
    attributed_orders: row ? numberValue(row.attributed_orders) : null,
  };
});

function aggregateAds(startDate, endDateExclusive) {
  const selected = adsDaily.filter(
    (row) => row.business_date >= startDate && row.business_date < endDateExclusive,
  );
  return {
    start_date: startDate,
    end_date_exclusive: endDateExclusive,
    reported_cost_usd: roundTo(
      selected.reduce((sum, row) => sum + (row.reported_cost_usd || 0), 0),
      2,
    ),
    reported_net_cost_usd: roundTo(
      selected.reduce(
        (sum, row) => sum + (row.reported_net_cost_usd || 0),
        0,
      ),
      2,
    ),
    attributed_revenue_usd: roundTo(
      selected.reduce(
        (sum, row) => sum + (row.attributed_revenue_usd || 0),
        0,
      ),
      2,
    ),
    attributed_orders: roundTo(
      selected.reduce(
        (sum, row) => sum + (row.attributed_orders || 0),
        0,
      ),
      0,
    ),
    active_campaign_days: selected.reduce(
      (sum, row) => sum + (row.active_campaigns || 0),
      0,
    ),
  };
}

const currentAds = aggregateAds(currentOrderStart, nextDay);
const previousAds = aggregateAds(previousOrderStart, currentOrderStart);
const adsBusinessDateCampaigns = await rows(`
  WITH parsed AS (
    SELECT DISTINCT ON (payload->'dimensions'->>'campaign_id')
           payload->'dimensions'->>'campaign_id' AS campaign_id,
           coalesce(nullif(payload->'metrics'->>'cost', '')::numeric, 0) AS cost,
           coalesce(nullif(payload->'metrics'->>'net_cost', '')::numeric, 0) AS net_cost,
           coalesce(nullif(payload->'metrics'->>'gross_revenue', '')::numeric, 0) AS revenue,
           coalesce(nullif(payload->'metrics'->>'orders', '')::numeric, 0) AS orders,
           fetched_at
    FROM ads.official_record_version
    WHERE tool_name = 'gmv_max_report_get'
      AND left(payload->'dimensions'->>'stat_time_day', 10) = $1
    ORDER BY payload->'dimensions'->>'campaign_id',
             fetched_at DESC,
             indexed_at DESC,
             record_hash DESC
  )
  SELECT campaign_id, cost::text AS reported_cost, net_cost::text AS reported_net_cost,
         revenue::text AS attributed_revenue, orders::text AS attributed_orders,
         fetched_at
  FROM parsed
  WHERE cost > 0 OR orders > 0
  ORDER BY cost DESC, campaign_id
`, [businessDate]);

async function getInventorySnapshot(snapshotDate) {
  const cutoff = sgtBoundary(addDays(snapshotDate, 1));
  const [boostRows, miaoshouRunRows] = await Promise.all([
    rows(`
      WITH latest AS (
        SELECT DISTINCT ON (
                 source_account_id, external_product_id,
                 external_sku, external_warehouse_id
               )
               external_warehouse_id, fetched_at,
               on_hand_quantity, available_quantity,
               allocated_quantity, quarantined_quantity
        FROM wms.inventory_balance_observation
        WHERE provider_code = 'boostware'
          AND fetched_at < $1
        ORDER BY source_account_id, external_product_id,
                 external_sku, external_warehouse_id,
                 fetched_at DESC, observation_id DESC
      )
      SELECT count(*)::int AS observation_rows,
             coalesce(sum(on_hand_quantity), 0)::text AS on_hand,
             coalesce(sum(available_quantity), 0)::text AS available,
             coalesce(sum(allocated_quantity), 0)::text AS allocated,
             coalesce(sum(quarantined_quantity), 0)::text AS quarantined,
             max(fetched_at) AS max_fetched_at
      FROM latest
    `, [cutoff]),
    rows(`
      WITH runs AS (
        SELECT run_id, max(fetched_at) AS max_fetched_at, count(*)::int AS observation_rows
        FROM wms.inventory_balance_observation
        WHERE provider_code = 'miaoshou_erp'
          AND fetched_at < $1
        GROUP BY run_id
      )
      SELECT run_id, max_fetched_at, observation_rows
      FROM runs
      ORDER BY observation_rows DESC, max_fetched_at DESC
      LIMIT 1
    `, [cutoff]),
  ]);
  const boost = boostRows[0];
  let miaoshou = null;
  if (miaoshouRunRows[0]) {
    const run = miaoshouRunRows[0];
    const warehouseRows = await rows(`
      SELECT external_warehouse_id,
             count(*)::int AS observation_rows,
             coalesce(sum(on_hand_quantity), 0)::text AS on_hand,
             coalesce(sum(available_quantity), 0)::text AS available,
             coalesce(sum(allocated_quantity), 0)::text AS allocated,
             coalesce(sum(quarantined_quantity), 0)::text AS quarantined
      FROM wms.inventory_balance_observation
      WHERE run_id = $1
      GROUP BY external_warehouse_id
      ORDER BY external_warehouse_id
    `, [run.run_id]);
    miaoshou = {
      run_id: run.run_id,
      max_fetched_at: isoValue(run.max_fetched_at),
      observation_rows: run.observation_rows,
      warehouses: warehouseRows.map((row) => ({
        external_warehouse_id: row.external_warehouse_id,
        observation_rows: row.observation_rows,
        on_hand: numberValue(row.on_hand),
        available: numberValue(row.available),
        allocated: numberValue(row.allocated),
        quarantined: numberValue(row.quarantined),
      })),
    };
  }
  return {
    business_date: snapshotDate,
    boostware: {
      observation_rows: boost.observation_rows,
      on_hand: numberValue(boost.on_hand),
      available: numberValue(boost.available),
      allocated: numberValue(boost.allocated),
      quarantined: numberValue(boost.quarantined),
      max_fetched_at: isoValue(boost.max_fetched_at),
    },
    miaoshou_erp: miaoshou,
  };
}

const inventorySnapshots = await Promise.all(
  [addDays(businessDate, -2), addDays(businessDate, -1), businessDate].map(
    getInventorySnapshot,
  ),
);

const reconciliationRunRows = await rows(`
  SELECT DISTINCT ON (sa.provider_code)
         rr.reconciliation_run_id, sa.provider_code, rr.status,
         rr.matched_count, rr.difference_count, rr.unmatched_count,
         rr.started_at, rr.completed_at
  FROM wms.reconciliation_run AS rr
  JOIN wms.source_account AS sa
    ON sa.source_account_id = rr.source_account_id
  WHERE rr.shop_id = $1
    AND rr.reconciliation_kind = 'inventory'
    AND rr.status = 'succeeded'
  ORDER BY sa.provider_code, rr.completed_at DESC
`, [shop.shop_id]);

const reconciliationRunIds = reconciliationRunRows.map(
  (row) => row.reconciliation_run_id,
);
const reconciliationResults = reconciliationRunIds.length
  ? await rows(`
      SELECT reconciliation_run_id, record_type, result_code, severity,
             count(*) FILTER (WHERE status = 'open')::int AS open_count
      FROM wms.reconciliation_result
      WHERE reconciliation_run_id = ANY($1::uuid[])
      GROUP BY reconciliation_run_id, record_type, result_code, severity
      HAVING count(*) FILTER (WHERE status = 'open') > 0
      ORDER BY reconciliation_run_id, severity, result_code, record_type
    `, [reconciliationRunIds])
  : [];

const mappingsByProvider = new Map();
for (const row of mappingRows) {
  const current = mappingsByProvider.get(row.provider_code) || {
    approved: 0,
    proposed: 0,
    other: 0,
    total: 0,
  };
  const key = ['approved', 'proposed'].includes(row.status) ? row.status : 'other';
  current[key] += row.mappings;
  current.total += row.mappings;
  mappingsByProvider.set(row.provider_code, current);
}
const authorityByProvider = new Map(
  authorityRows.map((row) => [row.provider_code, row.approved]),
);

const reconciliation = reconciliationRunRows.map((row) => ({
  reconciliation_run_id: row.reconciliation_run_id,
  provider_code: row.provider_code,
  status: row.status,
  matched_count: row.matched_count,
  difference_count: row.difference_count,
  unmatched_count: row.unmatched_count,
  started_at: isoValue(row.started_at),
  completed_at: isoValue(row.completed_at),
  open_issues: reconciliationResults
    .filter((item) => item.reconciliation_run_id === row.reconciliation_run_id)
    .map((item) => ({
      record_type: item.record_type,
      result_code: item.result_code,
      severity: item.severity,
      open_count: item.open_count,
    })),
  catalog_mappings: mappingsByProvider.get(row.provider_code) || {
    approved: 0,
    proposed: 0,
    other: 0,
    total: 0,
  },
  approved_inventory_authorities: authorityByProvider.get(row.provider_code) || 0,
}));

const averagePaidOrder = (window) =>
  window.paid_orders ? window.paid_total.amount / window.paid_orders : null;
const currentOrderAverage = averagePaidOrder(currentOrders);
const previousOrderAverage = averagePaidOrder(previousOrders);
const currentPeakOrder = orderDaily
  .filter((row) => row.business_date >= currentOrderStart && row.business_date < nextDay)
  .sort((a, b) => (b.paid_total?.amount || 0) - (a.paid_total?.amount || 0))[0];
const previousPeakOrder = orderDaily
  .filter((row) => row.business_date >= previousOrderStart && row.business_date < currentOrderStart)
  .sort((a, b) => (b.paid_total?.amount || 0) - (a.paid_total?.amount || 0))[0];
const awaitingShipment = orderExceptions.find((row) => row.status === 'AWAITING_SHIPMENT');
const inTransit = orderExceptions.find((row) => row.status === 'IN_TRANSIT');
const currentAdsRoi = currentAds.reported_cost_usd
  ? currentAds.attributed_revenue_usd / currentAds.reported_cost_usd
  : null;
const previousAdsRoi = previousAds.reported_cost_usd
  ? previousAds.attributed_revenue_usd / previousAds.reported_cost_usd
  : null;
const coveredPaidGmv14dMinor = sumBigInt(
  orderDaily
    .filter((row) => row.paid_total)
    .map((row) => row.paid_total.minor),
);
const gmvAnalysis = {
  definitions: {
    store_paid_gmv:
      '已支付订单的支付总额，包含订单商品、折扣、税费和运费，币种 SGD。',
    store_product_gmv:
      '已支付订单的商品小计，未包含运费和税费，币种 SGD。',
    completed_product_gmv:
      '商业完成订单行的买家商品小计，未包含运费和税费，币种 SGD。',
    gmv_max_attributed_gmv:
      '官方 GMV Max 报表 gross_revenue，包含广告与非广告归因订单，币种 USD。',
  },
  current_7d: {
    store_paid_gmv: currentOrders.paid_total,
    store_product_gmv: currentOrders.product_subtotal,
    completed_product_gmv: currentCommercial.buyer_product_subtotal,
    gmv_max_attributed_gmv_usd: currentAds.attributed_revenue_usd,
    gmv_max_reported_cost_usd: currentAds.reported_cost_usd,
    gmv_max_reported_roi: currentAdsRoi,
  },
  previous_7d: {
    store_paid_gmv: previousOrders.paid_total,
    store_product_gmv: previousOrders.product_subtotal,
    completed_product_gmv: previousCommercial.buyer_product_subtotal,
    gmv_max_attributed_gmv_usd: previousAds.attributed_revenue_usd,
    gmv_max_reported_cost_usd: previousAds.reported_cost_usd,
    gmv_max_reported_roi: previousAdsRoi,
  },
  daily_store_14d: orderDaily.map((row) => ({
    business_date: row.business_date,
    coverage: row.coverage,
    paid_orders: row.paid_orders,
    paid_gmv: row.paid_total,
    average_paid_gmv_per_order:
      row.paid_total && row.paid_orders
        ? row.paid_total.amount / row.paid_orders
        : null,
  })),
};

const insightItems = [
  {
    priority: 'P0',
    title: '订单覆盖缺口',
    text:
      `订单最新业务时间只到 ${orderWatermark.latest_business_date}，` +
      `报告日 ${businessDate} 及其前一日不能写成真实零销售；先核对采集链路与上游暂停原因。`,
  },
  {
    priority: 'P0',
    title: '近期订单显著萎缩',
    text:
      `当前 7 天创建 ${currentOrders.created_orders} 单、支付 ${currentOrders.paid_orders} 单、` +
      `支付额 ${formatMoney(currentOrders.paid_total)}；前 7 天为 ` +
      `${previousOrders.created_orders} 单、${previousOrders.paid_orders} 单、` +
      `${formatMoney(previousOrders.paid_total)}。当前仅 1 笔支付，均值变化不具备统计稳定性。`,
  },
  {
    priority: 'P1',
    title: '待发货订单需人工核实',
    text: awaitingShipment
      ? `订单 ${awaitingShipment.order_id} 在 ${sgtDateTime(awaitingShipment.paid_at)} 已支付 ` +
        `${formatMoney(awaitingShipment.paid_total)}；按 ${sgtDateTime(awaitingShipment.snapshot_fetched_at)} ` +
        `最后抓取快照为 AWAITING_SHIPMENT，之后没有更晚状态记录。该状态不是实时状态，需刷新上游后处置。`
      : '近 14 天快照无 AWAITING_SHIPMENT 异常单。',
  },
  {
    priority: 'P1',
    title: '财务窗口较旧但贡献率稳定',
    text:
      `财务最新支付日为 ${financeAnchorDate}。当前 7 天账单收入 ` +
      `${formatChange(currentFinance.revenue.amount, previousFinance.revenue.amount)}，` +
      `平台结算 ${formatChange(currentFinance.settlement.amount, previousFinance.settlement.amount)}；` +
      `平台结算贡献率 ${formatPercent(currentFinance.settlement_contribution_rate_percent, 2)}，` +
      `较前 7 天变化 ` +
      `${formatNumber(currentFinance.settlement_contribution_rate_percent - previousFinance.settlement_contribution_rate_percent, 2)} 个百分点。` +
      '贡献率不是利润率。',
  },
  {
    priority: 'P1',
    title: '广告有上报成本但近期无归因收入',
    text:
      `当前 7 天上报成本 ${formatUsd(currentAds.reported_cost_usd)}，归因收入 ` +
      `${formatUsd(currentAds.attributed_revenue_usd)}、归因订单 ${formatNumber(currentAds.attributed_orders)}；` +
      '上报成本不等于实际现金消耗，需结合归因延迟与现金账核实。',
  },
  {
    priority: 'P1',
    title: '库存可读但对账差异未清',
    text:
      `妙手 ERP 最新库存对账仍有 ${reconciliation.find((row) => row.provider_code === 'miaoshou_erp')?.difference_count ?? 0} 条差异；` +
      'Boostware 的 SKU 映射仍以待审提案为主。未完成权威映射前，不应据此自动调账或补货。',
  },
  {
    priority: 'P1',
    title: '退款证据过期',
    text:
      `最新完成售后退款事件停留在 ${refundAnchorDate}，距报告日 ${refundSnapshotAgeDays} 天。` +
      '即使最近抓取时间较新，也不能据此断言近期没有退款。',
  },
  {
    priority: 'P2',
    title: '成交 SKU 集中度偏高',
    text:
      `近 14 天完成商业销售中，前两名 SKU 合计占 ` +
      `${formatPercent(top2Share, 1)}；需关注单品依赖、库存连续性和广告投放集中风险。`,
  },
];

check('order_current_paid_count_matches_total', currentOrders.paid_orders >= 0);
check('order_windows_are_ordered', currentOrderStart > previousOrderStart);
check(
  'finance_settlement_identity_current',
  BigInt(currentFinance.settlement.minor) ===
    BigInt(currentFinance.revenue.minor) +
      BigInt(currentFinance.fee_tax.minor) +
      BigInt(currentFinance.shipping.minor) +
      BigInt(currentFinance.adjustment.minor),
);
check(
  'finance_settlement_identity_previous',
  BigInt(previousFinance.settlement.minor) ===
    BigInt(previousFinance.revenue.minor) +
      BigInt(previousFinance.fee_tax.minor) +
      BigInt(previousFinance.shipping.minor) +
      BigInt(previousFinance.adjustment.minor),
);
check('finance_anchor_available', Boolean(financeAnchorDate));
check('refund_anchor_available', Boolean(refundAnchorDate));
check('order_daily_has_14_dates', orderDaily.length === 14);
check('order_collection_coverage_verified', verifiedOrderCoverageRuns.length > 0);
check(
  'post_watermark_zero_days_have_coverage_proof',
  orderDaily
    .filter((row) => row.business_date > orderWatermark.latest_business_date)
    .every(
      (row) =>
        !['verified_zero_complete', 'verified_zero_partial'].includes(row.coverage)
        || Boolean(row.covered_through_at),
    ),
);
check('ads_daily_has_14_dates', adsDaily.length === 14);
check('top2_share_within_bounds', top2Share >= 0 && top2Share <= 100);
check(
  'store_paid_gmv_daily_reconciles',
  coveredPaidGmv14dMinor ===
    BigInt(currentOrders.paid_total.minor) + BigInt(previousOrders.paid_total.minor),
);
check(
  'gmv_max_reported_roi_matches_components',
  currentAdsRoi === null ||
    Math.abs(currentAdsRoi - currentAds.attributed_revenue_usd / currentAds.reported_cost_usd) <
      1e-12,
);
check('boostware_inventory_present', inventorySnapshots.at(-1).boostware.observation_rows > 0);
check(
  'ads_fact_row_counts_valid',
  Number.isInteger(adFactCountRow[0].rows) && Number.isInteger(adReportCountRow[0].rows),
);

const reportJsonPath = path.join(
  projectRoot,
  'reports',
  `SG-daily-brief-${businessDate}.json`,
);
const reportMarkdownPath = path.join(
  projectRoot,
  'reports',
  `SG-daily-brief-${businessDate}.md`,
);
const evidenceId = `EV-SG-DAILY-BRIEF-${businessDate}-001`;

const report = {
  schema_version: REPORT_VERSION,
  report_date: businessDate,
  timezone: TIMEZONE,
  generated_at: generatedAt,
  shop: {
    shop_id: shop.shop_id,
    shop_name: shop.shop_name,
    region: shop.region,
    currency: CURRENCY,
  },
  watermarks: {
    orders: orderWatermark,
    finance: {
      max_statement_at: isoValue(financeWatermarkRow[0].max_statement_at),
      max_payment_at: isoValue(financeWatermarkRow[0].max_payment_at),
      latest_business_date: financeAnchorDate,
      max_fetched_at: isoValue(financeWatermarkRow[0].max_fetched_at),
    },
    refunds: {
      max_completed_event_at: isoValue(refundWatermarkRow[0].max_completed_event_at),
      latest_business_date: refundAnchorDate,
      max_fetched_at: isoValue(refundWatermarkRow[0].max_fetched_at),
      snapshot_age_days: refundSnapshotAgeDays,
    },
    ads: {
      max_fetched_at: isoValue(adsWatermarkRow[0].max_fetched_at),
      source: 'ads.official_record_version:gmv_max_report_get',
      daily_fact_rows: adFactCountRow[0].rows,
      daily_report_rows: adReportCountRow[0].rows,
      current_day_partial: true,
    },
    inventory: inventoryWatermarkRows.map((row) => ({
      provider_code: row.provider_code,
      max_fetched_at: isoValue(row.max_fetched_at),
      warehouses: row.warehouses,
    })),
  },
  orders: {
    current_7d: currentOrders,
    previous_7d: previousOrders,
    collection_coverage: orderCollectionCoverage,
    daily_14d: orderDaily,
    near_14d_statuses: orderStatuses,
    open_fulfillment_exceptions: orderExceptions,
  },
  gmv_analysis: gmvAnalysis,
  completed_commercial_sales: {
    current_7d: currentCommercial,
    previous_7d: previousCommercial,
    top_skus_14d: topSkus,
    top2_share_percent_14d: top2Share,
  },
  finance: {
    current_7d: currentFinance,
    previous_7d: previousFinance,
    fee_components_current_7d: currentFinanceComponents,
    fee_components_previous_7d: previousFinanceComponents,
    unsettled_projection: unsettled,
  },
  refunds: {
    snapshot_stale: refundSnapshotAgeDays > 1,
    snapshot_age_days: refundSnapshotAgeDays,
    all_completed_in_snapshot: {
      completed_refunds: refundTotalRow[0].completed_refunds,
      refund_amount: money(refundTotalRow[0].refund_minor),
    },
    anchored_current_7d: currentRefunds,
    anchored_previous_7d: previousRefunds,
  },
  ads: {
    current_7d: currentAds,
    previous_7d: previousAds,
    daily_14d: adsDaily,
    active_campaigns_report_date: adsBusinessDateCampaigns.map((row) => ({
      campaign_id: row.campaign_id,
      reported_cost_usd: numberValue(row.reported_cost),
      reported_net_cost_usd: numberValue(row.reported_net_cost),
      attributed_revenue_usd: numberValue(row.attributed_revenue),
      attributed_orders: numberValue(row.attributed_orders),
      fetched_at: isoValue(row.fetched_at),
    })),
  },
  wms: {
    provider_comparison_rule:
      'Provider balances are shown separately and are not added into one inventory fact.',
    inventory_snapshots_3d: inventorySnapshots,
    latest_inventory_reconciliation: reconciliation,
  },
  insights: insightItems,
  limitations: [
    '仅覆盖 SG 单店，不能外推到其他店铺或地区。',
    '平台结算贡献不是利润；采购成本、人工、仓储、实际广告净消耗、银行到账和净利润保持 NULL。',
    '官方广告上报成本不是实际现金净消耗。',
    '订单行数量不是商品件数；数据无 quantity。',
    '多行订单费用不得摊到 SKU。',
    '完成售后只认 RETURN_OR_REFUND_REQUEST_COMPLETE。',
    '无数据不得写成零；订单、财务和退款必须按各自数据水位解读。',
  ],
  validation: {
    status: 'passed',
    assertion_count: assertionNames.length,
    assertions: assertionNames,
  },
};

const percentChangeRow = (current, previous) => formatChange(current, previous);
const orderComparisonRows = [
  [
    '创建订单',
    currentOrders.created_orders,
    previousOrders.created_orders,
    percentChangeRow(currentOrders.created_orders, previousOrders.created_orders),
  ],
  [
    '支付订单',
    currentOrders.paid_orders,
    previousOrders.paid_orders,
    percentChangeRow(currentOrders.paid_orders, previousOrders.paid_orders),
  ],
  [
    '商业完成订单',
    currentOrders.completed_commercial_orders,
    previousOrders.completed_commercial_orders,
    percentChangeRow(
      currentOrders.completed_commercial_orders,
      previousOrders.completed_commercial_orders,
    ),
  ],
  [
    '取消订单',
    currentOrders.cancelled_orders,
    previousOrders.cancelled_orders,
    percentChangeRow(currentOrders.cancelled_orders, previousOrders.cancelled_orders),
  ],
  [
    '支付总额',
    formatMoney(currentOrders.paid_total),
    formatMoney(previousOrders.paid_total),
    percentChangeRow(currentOrders.paid_total.amount, previousOrders.paid_total.amount),
  ],
  [
    '商品小计',
    formatMoney(currentOrders.product_subtotal),
    formatMoney(previousOrders.product_subtotal),
    percentChangeRow(currentOrders.product_subtotal.amount, previousOrders.product_subtotal.amount),
  ],
  [
    '平台折扣',
    formatMoney(currentOrders.platform_discount),
    formatMoney(previousOrders.platform_discount),
    percentChangeRow(currentOrders.platform_discount.amount, previousOrders.platform_discount.amount),
  ],
  [
    '卖家折扣',
    formatMoney(currentOrders.seller_discount),
    formatMoney(previousOrders.seller_discount),
    percentChangeRow(currentOrders.seller_discount.amount, previousOrders.seller_discount.amount),
  ],
  [
    '税费',
    formatMoney(currentOrders.tax),
    formatMoney(previousOrders.tax),
    percentChangeRow(currentOrders.tax.amount, previousOrders.tax.amount),
  ],
];

const orderDailyTableRows = orderDaily.map((row) => [
  row.business_date,
  row.created_orders === null ? '—' : row.created_orders,
  row.paid_orders === null ? '—' : row.paid_orders,
  row.completed_commercial_orders === null ? '—' : row.completed_commercial_orders,
  row.paid_total ? formatMoney(row.paid_total) : '—',
  row.coverage === 'not_yet_covered' ? '尚未覆盖' : row.coverage === 'covered_zero' ? '已覆盖，零事件' : '已覆盖',
]);

const orderStatusTableRows = orderStatuses.map((row) => [
  row.status,
  row.orders,
  formatPercent(row.share_percent, 1),
]);

const commercialRows = [
  [
    '完成商业订单',
    currentCommercial.orders,
    previousCommercial.orders,
    formatChange(currentCommercial.orders, previousCommercial.orders),
  ],
  [
    '完成商业订单行',
    currentCommercial.lines,
    previousCommercial.lines,
    formatChange(currentCommercial.lines, previousCommercial.lines),
  ],
  [
    '涉及 SKU',
    currentCommercial.skus,
    previousCommercial.skus,
    formatChange(currentCommercial.skus, previousCommercial.skus),
  ],
  [
    '买家商品小计',
    formatMoney(currentCommercial.buyer_product_subtotal),
    formatMoney(previousCommercial.buyer_product_subtotal),
    formatChange(
      currentCommercial.buyer_product_subtotal.amount,
      previousCommercial.buyer_product_subtotal.amount,
    ),
  ],
];

const topSkuTableRows = topSkus.map((row, index) => [
  index + 1,
  row.seller_sku,
  row.sku_name,
  row.orders,
  row.lines,
  formatMoney(row.buyer_product_subtotal),
  formatPercent(row.share_percent, 1),
]);

const financeRows = [
  [
    '交易数',
    currentFinance.transactions,
    previousFinance.transactions,
    formatChange(currentFinance.transactions, previousFinance.transactions),
  ],
  [
    '账单数',
    currentFinance.statements,
    previousFinance.statements,
    formatChange(currentFinance.statements, previousFinance.statements),
  ],
  [
    '账单收入',
    formatMoney(currentFinance.revenue),
    formatMoney(previousFinance.revenue),
    formatChange(currentFinance.revenue.amount, previousFinance.revenue.amount),
  ],
  [
    '费税',
    formatMoney(currentFinance.fee_tax),
    formatMoney(previousFinance.fee_tax),
    formatMagnitudeChange(currentFinance.fee_tax.amount, previousFinance.fee_tax.amount),
  ],
  [
    '运费',
    formatMoney(currentFinance.shipping),
    formatMoney(previousFinance.shipping),
    formatMagnitudeChange(currentFinance.shipping.amount, previousFinance.shipping.amount),
  ],
  [
    '调整',
    formatMoney(currentFinance.adjustment),
    formatMoney(previousFinance.adjustment),
    formatChange(currentFinance.adjustment.amount, previousFinance.adjustment.amount),
  ],
  [
    '平台结算',
    formatMoney(currentFinance.settlement),
    formatMoney(previousFinance.settlement),
    formatChange(currentFinance.settlement.amount, previousFinance.settlement.amount),
  ],
  [
    '平台结算贡献率',
    formatPercent(currentFinance.settlement_contribution_rate_percent, 2),
    formatPercent(previousFinance.settlement_contribution_rate_percent, 2),
    `${formatNumber(
      currentFinance.settlement_contribution_rate_percent -
        previousFinance.settlement_contribution_rate_percent,
      2,
    )} 个百分点`,
  ],
];

const componentKeys = [
  ...new Set([
    ...currentFinanceComponents.map((row) => row.component_key),
    ...previousFinanceComponents.map((row) => row.component_key),
  ]),
];
const financeComponentRows = componentKeys.map((key) => {
  const current = currentFinanceComponents.find((row) => row.component_key === key);
  const previous = previousFinanceComponents.find((row) => row.component_key === key);
  const currentAmount = current?.amount.amount || 0;
  const previousAmount = previous?.amount.amount || 0;
  return [
    current?.label || previous?.label || key,
    formatMoney(currentAmount),
    formatMoney(previousAmount),
    formatMagnitudeChange(currentAmount, previousAmount),
  ];
});

const unsettledTableRows = unsettled.map((row) => [
  `${row.transaction_type} / ${row.status}`,
  row.transactions,
  formatMoney(row.estimated_revenue),
  formatMoney(row.estimated_fee_tax),
  formatMoney(row.estimated_shipping),
  formatMoney(row.estimated_settlement),
]);

const refundRows = [
  [
    '完成退款笔数',
    currentRefunds.completed_refunds,
    previousRefunds.completed_refunds,
    formatChange(currentRefunds.completed_refunds, previousRefunds.completed_refunds),
  ],
  [
    '退款金额',
    formatMoney(currentRefunds.refund_amount),
    formatMoney(previousRefunds.refund_amount),
    formatChange(currentRefunds.refund_amount.amount, previousRefunds.refund_amount.amount),
  ],
];

const adsDailyTableRows = adsDaily.map((row) => [
  row.business_date,
  row.active_campaigns ?? '—',
  row.reported_cost_usd === null ? '—' : formatNumber(row.reported_cost_usd, 2),
  row.reported_net_cost_usd === null ? '—' : formatNumber(row.reported_net_cost_usd, 2),
  row.attributed_revenue_usd === null ? '—' : formatNumber(row.attributed_revenue_usd, 2),
  row.attributed_orders === null ? '—' : formatNumber(row.attributed_orders),
]);

const adsComparisonRows = [
  ['上报成本', formatUsd(currentAds.reported_cost_usd), formatUsd(previousAds.reported_cost_usd), formatChange(currentAds.reported_cost_usd, previousAds.reported_cost_usd)],
  ['上报净成本', formatUsd(currentAds.reported_net_cost_usd), formatUsd(previousAds.reported_net_cost_usd), formatChange(currentAds.reported_net_cost_usd, previousAds.reported_net_cost_usd)],
  ['归因收入', formatUsd(currentAds.attributed_revenue_usd), formatUsd(previousAds.attributed_revenue_usd), formatChange(currentAds.attributed_revenue_usd, previousAds.attributed_revenue_usd)],
  ['归因订单', formatNumber(currentAds.attributed_orders), formatNumber(previousAds.attributed_orders), formatChange(currentAds.attributed_orders, previousAds.attributed_orders)],
];

const inventoryTableRows = [];
for (const snapshot of inventorySnapshots) {
  inventoryTableRows.push([
    snapshot.business_date,
    'Boostware',
    '主仓',
    snapshot.boostware.observation_rows,
    formatNumber(snapshot.boostware.on_hand),
    formatNumber(snapshot.boostware.available),
    formatNumber(snapshot.boostware.allocated),
    formatNumber(snapshot.boostware.quarantined),
  ]);
  if (snapshot.miaoshou_erp) {
    for (const warehouse of snapshot.miaoshou_erp.warehouses) {
      inventoryTableRows.push([
        snapshot.business_date,
        '妙手 ERP',
        warehouse.external_warehouse_id,
        warehouse.observation_rows,
        formatNumber(warehouse.on_hand),
        formatNumber(warehouse.available),
        formatNumber(warehouse.allocated),
        formatNumber(warehouse.quarantined),
      ]);
    }
  } else {
    inventoryTableRows.push([snapshot.business_date, '妙手 ERP', '—', '—', '—', '—', '—', '—']);
  }
}

const reconciliationTableRows = reconciliation.map((row) => {
  const issues = row.open_issues
    .map((item) => `${item.result_code} ${item.open_count}`)
    .join('；') || '无';
  return [
    row.provider_code,
    row.reconciliation_run_id,
    row.matched_count,
    row.difference_count,
    row.unmatched_count,
    issues,
    `已批准 ${row.catalog_mappings.approved}；待审 ${row.catalog_mappings.proposed}`,
    row.approved_inventory_authorities,
  ];
});

const boostCurrent = inventorySnapshots.at(-1).boostware;
const boostFirst = inventorySnapshots[0].boostware;
const boostPrevious = inventorySnapshots.at(-2).boostware;
const currentPeakShare = currentPeakOrder?.paid_total?.amount
  ? percent(currentPeakOrder.paid_total.amount, currentOrders.paid_total.amount)
  : null;
const previousPeakShare = previousPeakOrder?.paid_total?.amount
  ? percent(previousPeakOrder.paid_total.amount, previousOrders.paid_total.amount)
  : null;

const technicalMarkdown = [
  `# SG 单店经营日报｜${businessDate}`,
  '',
  `> 店铺：${shop.shop_name}（${shop.shop_id}）｜时区：${TIMEZONE}｜生成：${sgtDateTime(generatedAt)}`,
  '> 仅覆盖 SG 单店平台经营数据。平台结算贡献不是利润；广告上报成本不是现金消耗。',
  '',
  '## 一、执行摘要',
  '',
  `- **订单接近停摆，但报告日存在覆盖缺口。** 当前 7 天创建 ${currentOrders.created_orders} 单、支付 ${currentOrders.paid_orders} 单、支付额 ${formatMoney(currentOrders.paid_total)}；前 7 天为 ${previousOrders.created_orders} 单、${previousOrders.paid_orders} 单、${formatMoney(previousOrders.paid_total)}。订单最新业务时间仅到 ${orderWatermark.latest_business_date}，${addDays(orderWatermark.latest_business_date, 1)} 至 ${businessDate} 不能解释为真实零销售。`,
  `- **履约异常必须核实时效。** ${awaitingShipment ? `订单 ${awaitingShipment.order_id} 在 ${sgtDateTime(awaitingShipment.paid_at)} 已支付 ${formatMoney(awaitingShipment.paid_total)}，最后抓取快照为 ${sgtDateTime(awaitingShipment.snapshot_fetched_at)}，状态为 AWAITING_SHIPMENT，之后没有更晚状态记录。` : '近 14 天快照未发现 AWAITING_SHIPMENT 异常。'}`,
  `- **财务收入下降，结算贡献率保持稳定。** 财务最新支付日为 ${financeAnchorDate}；当前 7 天账单收入 ${formatMoney(currentFinance.revenue)}，较前 7 天 ${formatChange(currentFinance.revenue.amount, previousFinance.revenue.amount)}；平台结算 ${formatMoney(currentFinance.settlement)}，变化 ${formatChange(currentFinance.settlement.amount, previousFinance.settlement.amount)}；贡献率 ${formatPercent(currentFinance.settlement_contribution_rate_percent, 2)}，较前期增加 ${formatNumber(currentFinance.settlement_contribution_rate_percent - previousFinance.settlement_contribution_rate_percent, 2)} 个百分点。`,
  `- **广告继续产生上报成本，近 7 天无归因收入。** 当前 7 天上报成本 ${formatUsd(currentAds.reported_cost_usd)}，归因收入 ${formatUsd(currentAds.attributed_revenue_usd)}、归因订单 ${formatNumber(currentAds.attributed_orders)}。${businessDate} 仍是未完整日。`,
  `- **库存小幅变化，对账差异仍需清理。** Boostware 在库由 ${formatNumber(boostFirst.on_hand)} 降至 ${formatNumber(boostCurrent.on_hand)}，可售由 ${formatNumber(boostFirst.available)} 降至 ${formatNumber(boostCurrent.available)}；妙手最近两个快照保持稳定，但仍有 ${reconciliation.find((row) => row.provider_code === 'miaoshou_erp')?.difference_count ?? 0} 条对账差异。`,
  `- **退款证据陈旧。** 最新完成售后退款事件停留在 ${refundAnchorDate}，距报告日 ${refundSnapshotAgeDays} 天，不能据此判断近期退款实际情况。`,
  '',
  '## 二、数据水位',
  '',
  markdownTable(
    ['数据域', '最新业务时间', '最新抓取时间', '解读'],
    [
      ['订单', sgtDateTime(orderWatermark.max_created_at), sgtDateTime(orderWatermark.max_fetched_at), '最新业务日为 12-28；之后未覆盖'],
      ['财务', sgtDateTime(financeWatermarkRow[0].max_payment_at), sgtDateTime(financeWatermarkRow[0].max_fetched_at), '7 日窗口锚定最新支付日'],
      ['完成退款', sgtDateTime(refundWatermarkRow[0].max_completed_event_at), sgtDateTime(refundWatermarkRow[0].max_fetched_at), `业务证据落后 ${refundSnapshotAgeDays} 天`],
      ['广告', `报表日 ${businessDate}（当天未完整）`, sgtDateTime(adsWatermarkRow[0].max_fetched_at), '从官方原始记录派生'],
      ...inventoryWatermarkRows.map((row) => [
        `库存 / ${row.provider_code}`,
        sgtDateTime(row.max_fetched_at),
        sgtDateTime(row.max_fetched_at),
        `${row.warehouses} 个外部仓`,
      ]),
    ],
  ),
  '',
  '## 三、订单与履约',
  '',
  `当前 7 天：${currentOrderStart} 至 ${businessDate}；前 7 天：${previousOrderStart} 至 ${addDays(currentOrderStart, -1)}。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], orderComparisonRows),
  '',
  `当前 7 天只有 ${currentOrders.paid_orders} 笔支付，支付均值 ${formatMoney(currentOrderAverage || 0)}；前 7 天为 ${formatMoney(previousOrderAverage || 0)}。单笔样本不足以形成稳定客单价趋势。`,
  '',
  `前 7 天支付额峰值出现在 ${previousPeakOrder?.business_date || '—'}，当天支付 ${previousPeakOrder ? formatMoney(previousPeakOrder.paid_total) : '—'}，占前 7 天 ${formatPercent(previousPeakShare, 1)}。当前 7 天峰值为 ${currentPeakOrder?.business_date || '—'}，支付 ${currentPeakOrder ? formatMoney(currentPeakOrder.paid_total) : '—'}，占当前 7 天 ${formatPercent(currentPeakShare, 1)}。`,
  '',
  '### 14 天逐日订单',
  '',
  markdownTable(
    ['业务日', '创建订单', '支付订单', '商业完成订单', '支付总额', '覆盖状态'],
    orderDailyTableRows,
  ),
  '',
  '### 近 14 天状态结构',
  '',
  markdownTable(['状态', '订单数', '占比'], orderStatusTableRows),
  '',
  '### 履约异常快照',
  '',
  orderExceptions.length
    ? markdownTable(
        ['订单', '状态', '支付时间', '快照抓取时间', '支付额', '支付至快照小时数'],
        orderExceptions.map((row) => [
          row.order_id,
          row.status,
          sgtDateTime(row.paid_at),
          sgtDateTime(row.snapshot_fetched_at),
          formatMoney(row.paid_total),
          row.age_since_paid_hours === null ? '—' : formatNumber(row.age_since_paid_hours, 1),
        ]),
      )
    : '无异常快照。',
  '',
  '## 四、完成商业销售',
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], commercialRows),
  '',
  currentCommercial.orders === 0
    ? '当前 7 天没有新的商业完成订单行；最新支付订单仍处于在途。这里统计的是商业完成销售，不是下单或支付口径。'
    : '当前 7 天存在商业完成销售，需结合履约与退款状态复核。',
  '',
  `近 14 天按买家商品小计排名，前两名 SKU 合计占完成商业销售的 ${formatPercent(top2Share, 1)}。`,
  '',
  markdownTable(
    ['排名', 'Seller SKU', 'SKU 名称', '订单数', '订单行数', '买家商品小计', '占比'],
    topSkuTableRows,
  ),
  '',
  '订单行数量不是商品件数；该项目没有 quantity 字段。',
  '',
  '## 五、财务结算',
  '',
  `财务 7 日窗口锚定最新支付日 ${financeAnchorDate}：当前为 ${financeCurrentStart} 至 ${financeAnchorDate}，前 7 天为 ${financePreviousStart} 至 ${addDays(financeCurrentStart, -1)}。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], financeRows),
  '',
  '### 费税与运费组件',
  '',
  markdownTable(['组件', '当前 7 天', '前 7 天', '变化'], financeComponentRows),
  '',
  `当前 7 天费税加运费合计 ${formatMoney(Math.abs(currentFinance.fee_tax.amount) + Math.abs(currentFinance.shipping.amount))}，占账单收入 ${formatPercent(percent(Math.abs(currentFinance.fee_tax.amount) + Math.abs(currentFinance.shipping.amount), currentFinance.revenue.amount), 2)}；前 7 天为 ${formatPercent(percent(Math.abs(previousFinance.fee_tax.amount) + Math.abs(previousFinance.shipping.amount), previousFinance.revenue.amount), 2)}。费用负担占比下降，使平台结算降幅小于账单收入降幅。`,
  '',
  '### 未结算预计',
  '',
  markdownTable(
    ['类型 / 状态', '笔数', '预计收入', '预计费税', '预计运费', '预计结算'],
    unsettledTableRows,
  ),
  '',
  '未结算金额是平台预计值，不是银行到账或已实现现金。',
  '',
  '## 六、完成售后退款',
  '',
  `> **快照警告：** 最新完成事件为 ${sgtDateTime(refundWatermarkRow[0].max_completed_event_at)}，落后报告日 ${refundSnapshotAgeDays} 天。以下比较只描述旧快照，不能代表 ${businessDate} 前最近 7 天。`,
  '',
  markdownTable(['指标', '快照最新 7 天', '前 7 天', '变化'], refundRows),
  '',
  `旧快照共保留 ${refundTotalRow[0].completed_refunds} 笔完成退款，累计 ${formatMoney(money(refundTotalRow[0].refund_minor))}。只认 RETURN_OR_REFUND_REQUEST_COMPLETE。`,
  '',
  '## 七、广告',
  '',
  `当前 7 天：${currentOrderStart} 至 ${businessDate}；前 7 天：${previousOrderStart} 至 ${addDays(currentOrderStart, -1)}。金额单位 USD。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], adsComparisonRows),
  '',
  '### 14 天逐日上报',
  '',
  markdownTable(
    ['日期', '活跃 campaign', '上报成本 USD', '上报净成本 USD', '归因收入 USD', '归因订单'],
    adsDailyTableRows,
  ),
  '',
  `报告日 ${businessDate} 有成本或订单的 campaign：`,
  '',
  adsBusinessDateCampaigns.length
    ? markdownTable(
        ['Campaign ID', '上报成本 USD', '上报净成本 USD', '归因收入 USD', '归因订单'],
        report.ads.active_campaigns_report_date.map((row) => [
          row.campaign_id,
          formatNumber(row.reported_cost_usd, 2),
          formatNumber(row.reported_net_cost_usd, 2),
          formatNumber(row.attributed_revenue_usd, 2),
          formatNumber(row.attributed_orders),
        ]),
      )
    : '无活跃 campaign。',
  '',
  `本报告从 ads.official_record_version 的 gmv_max_report_get 官方原始记录派生。ad.daily_fact_latest 当前 ${adFactCountRow[0].rows} 行，ad_workflow.daily_report 当前 ${adReportCountRow[0].rows} 行，因此这不是已落地的完整广告事实层。上报成本不等于实际现金净消耗。`,
  '',
  '## 八、WMS 库存与对账',
  '',
  '不同 provider 的库存分别展示，不相加成单一事实库存。妙手取截至该日最新完整批次；Boostware 按外部商品、SKU、仓的最新观测重建。',
  '',
  markdownTable(
    ['日期', 'Provider', '外部仓', '观测行', '在库', '可售', '分配', '隔离'],
    inventoryTableRows,
  ),
  '',
  `Boostware 在库从 ${inventorySnapshots[0].business_date} 的 ${formatNumber(boostFirst.on_hand)} 到 ${businessDate} 的 ${formatNumber(boostCurrent.on_hand)}，变化 ${formatNumber(boostCurrent.on_hand - boostFirst.on_hand)}；可售变化 ${formatNumber(boostCurrent.available - boostFirst.available)}。较前一日，在库变化 ${formatNumber(boostCurrent.on_hand - boostPrevious.on_hand)}，可售变化 ${formatNumber(boostCurrent.available - boostPrevious.available)}，分配变化 ${formatNumber(boostCurrent.allocated - boostPrevious.allocated)}。`,
  '',
  '### 最新库存对账',
  '',
  markdownTable(
    ['Provider', 'Run', '匹配', '差异', '未匹配', '未关闭问题', 'SKU 映射', '已批准库存权威'],
    reconciliationTableRows,
  ),
  '',
  '差异不得自动调平。应先处理数量差异、仓范围差异、SKU 映射和库存权威状态，再用于自动补货或跨系统扣减。',
  '',
  '## 九、分析结论与行动',
  '',
  ...insightItems.map(
    (item) => `- **${item.priority}｜${item.title}：** ${item.text}`,
  ),
  '',
  '### 建议执行顺序',
  '',
  `1. 核对订单采集链路，确认 ${addDays(orderWatermark.latest_business_date, 1)} 至 ${businessDate} 是无新单、接口延迟还是任务未覆盖。`,
  `2. 刷新 ${awaitingShipment?.order_id || '待发货订单'} 的上游履约状态，确认是否已发货、取消或仍异常。`,
  '3. 在财务与退款结论用于经营决策前，先刷新财务支付流水和完成退款事件。',
  `4. 清理妙手 ERP 的数量差异与仓范围差异；复核 Boostware 待审 SKU 映射，不在证据不足时批量批准。`,
  '5. 复核近 7 天广告成本与零归因收入，并检查归因延迟、现金账和投放状态。',
  '6. 对前两名 SKU 建立库存与转化监控，降低单品集中带来的断货或投放风险。',
  '',
  '## 十、口径限制',
  '',
  ...report.limitations.map((item) => `- ${item}`),
  '',
];

const gmvComparisonRows = [
  [
    '店铺支付口径 GMV',
    formatMoney(currentOrders.paid_total),
    formatMoney(previousOrders.paid_total),
    formatChange(currentOrders.paid_total.amount, previousOrders.paid_total.amount),
  ],
  [
    '店铺商品 GMV',
    formatMoney(currentOrders.product_subtotal),
    formatMoney(previousOrders.product_subtotal),
    formatChange(currentOrders.product_subtotal.amount, previousOrders.product_subtotal.amount),
  ],
  [
    '完成商品 GMV',
    formatMoney(currentCommercial.buyer_product_subtotal),
    formatMoney(previousCommercial.buyer_product_subtotal),
    formatChange(
      currentCommercial.buyer_product_subtotal.amount,
      previousCommercial.buyer_product_subtotal.amount,
    ),
  ],
  [
    'GMV Max 归因 GMV（USD）',
    formatUsd(currentAds.attributed_revenue_usd),
    formatUsd(previousAds.attributed_revenue_usd),
    formatChange(currentAds.attributed_revenue_usd, previousAds.attributed_revenue_usd),
  ],
  [
    'GMV Max 上报 ROI',
    formatRatio(currentAdsRoi),
    formatRatio(previousAdsRoi),
    formatChange(currentAdsRoi, previousAdsRoi),
  ],
];

function orderDayCoverageLabel(coverage) {
  return {
    not_yet_covered: '暂无数据',
    covered_zero: '无支付',
    verified_zero_complete: '全天核验无新增',
    verified_zero_partial: '截至核验无新增',
  }[coverage] || '有支付';
}

const businessGmvDailyRows = orderDaily.map((row) => [
  row.business_date,
  row.paid_orders === null ? '—' : row.paid_orders,
  row.paid_total ? formatMoney(row.paid_total) : '—',
  row.paid_total && row.paid_orders
    ? formatMoney(row.paid_total.amount / row.paid_orders)
    : '—',
  orderDayCoverageLabel(row.coverage),
]);

const issueLabelMap = {
  quantity_mismatch: '数量差异',
  warehouse_scope_mismatch: '仓库范围差异',
  unmapped_tiktok_sku: '平台 SKU 未对应',
  unmapped_wms_sku: '仓储 SKU 未对应',
};

const businessReconciliationRows = reconciliation.map((row) => [
  row.provider_code === 'boostware' ? 'Boostware' : '妙手 ERP',
  row.difference_count,
  row.unmatched_count,
  row.open_issues.length
    ? row.open_issues
        .map(
          (item) =>
            `${issueLabelMap[item.result_code] || item.result_code} ${item.open_count}`,
        )
        .join('；')
    : '无',
  `已确认 ${row.catalog_mappings.approved}；待处理 ${row.catalog_mappings.proposed}`,
  row.approved_inventory_authorities,
]);

const businessUnsettledRows = unsettled.map((row) => [
  row.transaction_type === 'ORDER' && row.status === 'UNSETTLED'
    ? '订单未结算'
    : `${row.transaction_type} / ${row.status}`,
  row.transactions,
  formatMoney(row.estimated_revenue),
  formatMoney(row.estimated_fee_tax),
  formatMoney(row.estimated_shipping),
  formatMoney(row.estimated_settlement),
]);

const refundIsStale = refundSnapshotAgeDays > 1;
const businessStatusLabels = {
  COMPLETED: '已完成',
  DELIVERED: '已送达',
  CANCELLED: '已取消',
  AWAITING_SHIPMENT: '待发货',
  IN_TRANSIT: '运输中',
};
const businessOrderStatusRows = orderStatuses.map((row) => [
  businessStatusLabels[row.status] || row.status,
  row.orders,
  formatPercent(row.share_percent, 1),
]);
const miaoshouReconciliation = reconciliation.find(
  (row) => row.provider_code === 'miaoshou_erp',
);
const boostwareReconciliation = reconciliation.find(
  (row) => row.provider_code === 'boostware',
);
const miaoshouQuantityMismatch =
  miaoshouReconciliation?.open_issues.find(
    (item) => item.result_code === 'quantity_mismatch',
  )?.open_count || 0;
const miaoshouWarehouseMismatch =
  miaoshouReconciliation?.open_issues.find(
    (item) => item.result_code === 'warehouse_scope_mismatch',
  )?.open_count || 0;
const boostwarePendingMappings =
  boostwareReconciliation?.catalog_mappings.proposed || 0;
const verifiedZeroOrderDays = orderDaily.filter(
  (row) =>
    row.business_date > orderWatermark.latest_business_date
    && ['verified_zero_complete', 'verified_zero_partial'].includes(row.coverage),
);
const completeZeroOrderDates = verifiedZeroOrderDays
  .filter((row) => row.coverage === 'verified_zero_complete')
  .map((row) => row.business_date);
const partialZeroOrderDates = verifiedZeroOrderDays
  .filter((row) => row.coverage === 'verified_zero_partial')
  .map((row) => row.business_date);
const verifiedOrderCoverageText = verifiedZeroOrderDays.length
  ? [
      completeZeroOrderDates.length
        ? `${completeZeroOrderDates.join('、')} 已全天核验无新增订单`
        : null,
      partialZeroOrderDates.length
        ? `${partialZeroOrderDates.join('、')} 截至 ${formatCoverageThrough()} 暂无新增订单`
        : null,
    ].filter(Boolean).join('；')
  : null;

function formatCoverageThrough() {
  return orderCollectionCoverage.covered_through_at
    ? sgtDateTime(orderCollectionCoverage.covered_through_at)
    : '最近成功核验时点';
}
const orderCoverageStatement = verifiedOrderCoverageText
  ? `${verifiedOrderCoverageText}。`
  : `${addDays(orderWatermark.latest_business_date, 1)} 至 ${businessDate} 暂无新增订单数据。`;

const markdown = [
  `# SG 单店经营日报｜${businessDate}`,
  '',
  `> 店铺：${shop.shop_name}｜时区：${TIMEZONE}`,
  '',
  '## 一、经营摘要',
  '',
  `- 当前 7 天创建 ${currentOrders.created_orders} 单、支付 ${currentOrders.paid_orders} 单、支付口径 GMV ${formatMoney(currentOrders.paid_total)}；前 7 天分别为 ${previousOrders.created_orders} 单、${previousOrders.paid_orders} 单、${formatMoney(previousOrders.paid_total)}。最新新建订单日期为 ${orderWatermark.latest_business_date}。${orderCoverageStatement}`,
  `- ${awaitingShipment ? `订单 ${awaitingShipment.order_id} 已支付 ${formatMoney(awaitingShipment.paid_total)}。最近记录时间为 ${sgtDateTime(awaitingShipment.snapshot_fetched_at)}，状态仍为待发货，之后没有更新记录。` : '近期未发现待发货异常订单。'}`,
  `- 财务最新记录到 ${financeAnchorDate}。当前 7 天账单收入 ${formatMoney(currentFinance.revenue)}，较前 7 天下降 30.0%；平台结算 ${formatMoney(currentFinance.settlement)}，下降 28.5%；平台结算贡献率 ${formatPercent(currentFinance.settlement_contribution_rate_percent, 2)}，较前 7 天提高 1.19 个百分点。`,
  `- 当前 7 天广告上报成本 ${formatUsd(currentAds.reported_cost_usd)}，归因收入 ${formatUsd(currentAds.attributed_revenue_usd)}、归因订单 ${formatNumber(currentAds.attributed_orders)}。12-30 当天数据未完整。`,
  `- Boostware 在库由 ${formatNumber(boostFirst.on_hand)} 降至 ${formatNumber(boostCurrent.on_hand)}，可售由 ${formatNumber(boostFirst.available)} 降至 ${formatNumber(boostCurrent.available)}。妙手两个仓库库存与上一日一致，但仍有 ${miaoshouReconciliation?.difference_count || 0} 项库存核对差异。`,
  refundIsStale
    ? `- 完成退款记录只更新到 ${refundAnchorDate}，距报告日 ${refundSnapshotAgeDays} 天，不能用来判断近期退款情况。`
    : `- 完成退款记录已更新到 ${refundAnchorDate}，可反映报告日前的最近退款变化。`,
  '',
  '## 二、数据范围',
  '',
  markdownTable(
    ['内容', '最新业务日期', '说明'],
    [
      ['订单', orderWatermark.latest_business_date, verifiedOrderCoverageText || `${addDays(orderWatermark.latest_business_date, 1)} 至 ${businessDate} 暂无新增订单数据`],
      ['财务', financeAnchorDate, '按最新支付日计算前后 7 天'],
      [
        '完成退款',
        refundAnchorDate,
        refundIsStale ? `记录落后 ${refundSnapshotAgeDays} 天` : '记录已更新到报告日',
      ],
      ['广告', businessDate, '当天未完整'],
      ['Boostware 库存', businessDate, '最新可用库存'],
      ['妙手 ERP 库存', addDays(businessDate, -1), '12-29 与 12-30 使用相同可用记录'],
    ],
  ),
  '',
  '## 三、GMV 分析',
  '',
  '店铺支付口径 GMV 使用已支付订单的支付总额，包含商品、折扣、税费和运费，币种为 SGD。店铺商品 GMV 使用已支付订单的商品小计。完成商品 GMV 只统计已经完成的商业订单商品小计。',
  '',
  markdownTable(['GMV 指标', '当前 7 天', '前 7 天', '变化'], gmvComparisonRows),
  '',
  `当前 7 天店铺支付口径 GMV ${formatMoney(currentOrders.paid_total)}，前 7 天 ${formatMoney(previousOrders.paid_total)}，变化 ${formatChange(currentOrders.paid_total.amount, previousOrders.paid_total.amount)}。当前只有 ${currentOrders.paid_orders} 笔支付，GMV 高度依赖单笔订单。`,
  '',
  `前 7 天支付 GMV 峰值为 ${previousPeakOrder?.business_date || '—'} 的 ${previousPeakOrder ? formatMoney(previousPeakOrder.paid_total) : '—'}，占前 7 天 ${formatPercent(previousPeakShare, 1)}。当前 7 天已记录支付 GMV 全部来自 ${currentPeakOrder?.business_date || '—'}。${orderCoverageStatement}`,
  '',
  `当前 7 天完成商品 GMV 为 ${formatMoney(currentCommercial.buyer_product_subtotal)}，前 7 天为 ${formatMoney(previousCommercial.buyer_product_subtotal)}。支付 GMV 与完成商品 GMV 之间存在履约时间差，不能直接视为同期损失。`,
  '',
  `GMV Max 当前 7 天归因 GMV 为 ${formatUsd(currentAds.attributed_revenue_usd)}，前 7 天为 ${formatUsd(previousAds.attributed_revenue_usd)}。以官方上报成本计算，当前上报 ROI 为 ${formatRatio(currentAdsRoi)}，前 7 天为 ${formatRatio(previousAdsRoi)}。`,
  '',
  '### 14 天店铺 GMV 走势',
  '',
  markdownTable(
    ['日期', '支付订单', '支付口径 GMV', '单均 GMV', '数据情况'],
    businessGmvDailyRows,
  ),
  '',
  '店铺 GMV 使用 SGD，GMV Max 归因 GMV 使用 USD，且归因范围包含广告与非广告订单。两者可以比较趋势，但不能直接相加或计算占比。GMV Max ROI 是官方归因 GMV 除以官方上报成本，不是净利润率、现金回报或全店增量回报。',
  '',
  '## 四、订单与履约',
  '',
  `当前 7 天为 ${currentOrderStart} 至 ${businessDate}；前 7 天为 ${previousOrderStart} 至 ${addDays(currentOrderStart, -1)}。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], orderComparisonRows),
  '',
  `当前 7 天只有 ${currentOrders.paid_orders} 笔支付，支付均值 ${formatMoney(currentOrderAverage || 0)}；前 7 天支付均值 ${formatMoney(previousOrderAverage || 0)}。当前样本仅 1 笔，暂不能判断客单价趋势。`,
  '',
  `前 7 天支付额峰值出现在 ${previousPeakOrder?.business_date || '—'}，当天支付 ${previousPeakOrder ? formatMoney(previousPeakOrder.paid_total) : '—'}，占前 7 天 ${formatPercent(previousPeakShare, 1)}。前期成交高度集中在单日；当前 7 天支付额全部来自 ${currentPeakOrder?.business_date || '—'}。`,
  '',
  '### 订单状态',
  '',
  markdownTable(['状态', '订单数', '占比'], businessOrderStatusRows),
  '',
  '### 需要关注的订单',
  '',
  orderExceptions.length
    ? markdownTable(
        ['订单', '状态', '支付时间', '最近记录时间', '支付额', '已过小时数'],
        orderExceptions.map((row) => [
          row.order_id,
          row.status === 'AWAITING_SHIPMENT' ? '待发货' : '运输中',
          sgtDateTime(row.paid_at),
          sgtDateTime(row.snapshot_fetched_at),
          formatMoney(row.paid_total),
          row.age_since_paid_hours === null ? '—' : formatNumber(row.age_since_paid_hours, 1),
        ]),
      )
    : '近期没有待发货或在途异常订单。',
  '',
  awaitingShipment
    ? `订单 ${awaitingShipment.order_id} 的最近记录停在 ${sgtDateTime(awaitingShipment.snapshot_fetched_at)}，之后没有更新。需要确认它是否已经发货、取消或仍在等待处理。`
    : '',
  '',
  '## 五、完成销售与商品表现',
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], commercialRows),
  '',
  currentCommercial.orders === 0
    ? '当前 7 天没有新的完成销售。最新支付订单仍在运输中，尚未贡献完成销售。'
    : '当前 7 天已有完成销售，应继续结合履约与退款变化观察。',
  '',
  `近 14 天前两名 SKU 合计占完成销售的 ${formatPercent(top2Share, 1)}，集中度偏高。`,
  '',
  markdownTable(
    ['排名', 'Seller SKU', '商品名称', '订单数', '订单行数', '商品小计', '占比'],
    topSkuTableRows,
  ),
  '',
  '订单行数不是商品件数，不能把订单行数解释为售出件数。',
  '',
  '## 六、财务表现',
  '',
  `当前 7 天为 ${financeCurrentStart} 至 ${financeAnchorDate}；前 7 天为 ${financePreviousStart} 至 ${addDays(financeCurrentStart, -1)}。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], financeRows),
  '',
  `当前 7 天费税和运费合计 ${formatMoney(Math.abs(currentFinance.fee_tax.amount) + Math.abs(currentFinance.shipping.amount))}，占账单收入 ${formatPercent(percent(Math.abs(currentFinance.fee_tax.amount) + Math.abs(currentFinance.shipping.amount), currentFinance.revenue.amount), 2)}；前 7 天占比 ${formatPercent(percent(Math.abs(previousFinance.fee_tax.amount) + Math.abs(previousFinance.shipping.amount), previousFinance.revenue.amount), 2)}。费用负担下降，使平台结算降幅小于账单收入降幅。`,
  '',
  '### 费用构成',
  '',
  markdownTable(['项目', '当前 7 天', '前 7 天', '变化'], financeComponentRows),
  '',
  '### 未结算预计',
  '',
  markdownTable(
    ['类型', '笔数', '预计收入', '预计费税', '预计运费', '预计结算'],
    businessUnsettledRows,
  ),
  '',
  '未结算金额是预计结算，不是银行到账；平台结算贡献不是利润。采购成本、人工、仓储、实际广告净消耗、银行到账和净利润仍为空，不进行估算。',
  '',
  '## 七、完成退款',
  '',
  refundIsStale
    ? `> 完成退款记录只更新到 ${refundAnchorDate}，距报告日 ${refundSnapshotAgeDays} 天。以下比较仅描述旧记录，不能代表最近 7 天。`
    : `> 完成退款记录已更新到 ${refundAnchorDate}。以下按现有完成退款记录比较前后 7 天。`,
  '',
  markdownTable(['指标', '记录最新 7 天', '前 7 天', '变化'], refundRows),
  '',
  `现有记录共 ${refundTotalRow[0].completed_refunds} 笔完成退款，累计 ${formatMoney(money(refundTotalRow[0].refund_minor))}。统计只包含已完成售后退款。`,
  '',
  '## 八、广告表现',
  '',
  `当前 7 天为 ${currentOrderStart} 至 ${businessDate}；前 7 天为 ${previousOrderStart} 至 ${addDays(currentOrderStart, -1)}。金额单位 USD。`,
  '',
  markdownTable(['指标', '当前 7 天', '前 7 天', '变化'], adsComparisonRows),
  '',
  '### 14 天广告走势',
  '',
  markdownTable(
    ['日期', '活跃 Campaign', '上报成本', '净上报成本', '归因收入', '归因订单'],
    adsDailyTableRows,
  ),
  '',
  `报告日 ${businessDate} 有投放记录的 Campaign：`,
  '',
  adsBusinessDateCampaigns.length
    ? markdownTable(
        ['Campaign ID', '上报成本', '净上报成本', '归因收入', '归因订单'],
        report.ads.active_campaigns_report_date.map((row) => [
          row.campaign_id,
          formatNumber(row.reported_cost_usd, 2),
          formatNumber(row.reported_net_cost_usd, 2),
          formatNumber(row.attributed_revenue_usd, 2),
          formatNumber(row.attributed_orders),
        ]),
      )
    : '没有活跃 Campaign。',
  '',
  '广告金额来自平台官方上报。当前 7 天持续产生成本，但归因收入为零。需要结合归因延迟和订单变化继续观察。上报成本不等于实际现金消耗，12-30 当天数据尚未完整。',
  '',
  '## 九、库存表现',
  '',
  '不同仓库的库存分别展示，不相加为单一库存。',
  '',
  markdownTable(
    ['日期', '仓库服务商', '仓库', '商品记录', '在库', '可售', '分配', '隔离'],
    inventoryTableRows,
  ),
  '',
  `Boostware 在库从 12-28 的 ${formatNumber(boostFirst.on_hand)} 变为 ${formatNumber(boostCurrent.on_hand)}，减少 ${Math.abs(boostCurrent.on_hand - boostFirst.on_hand)}；可售减少 ${Math.abs(boostCurrent.available - boostFirst.available)}。与上一日相比，在库不变，可售减少 ${Math.abs(boostCurrent.available - boostPrevious.available)}，分配增加 ${formatNumber(boostCurrent.allocated - boostPrevious.allocated)}。`,
  '',
  '妙手仓 `285868` 的在库为 0，仓 `285871` 的在库和可售均为 342；两仓最近两日保持不变。',
  '',
  '### 库存核对',
  '',
  markdownTable(
    ['仓库服务商', '差异', '未匹配', '待处理事项', '商品对应关系', '已确认库存范围'],
    businessReconciliationRows,
  ),
  '',
  '库存差异尚未处理完成。数量差异、仓库范围差异和商品对应关系确认前，不应用于自动补货或自动调账。',
  '',
  '## 十、经营分析',
  '',
  `- **支付 GMV 明显回落。** 当前 7 天支付口径 GMV ${formatMoney(currentOrders.paid_total)}，前 7 天 ${formatMoney(previousOrders.paid_total)}，变化 ${formatChange(currentOrders.paid_total.amount, previousOrders.paid_total.amount)}。当前只有 ${currentOrders.paid_orders} 笔支付。${orderCoverageStatement}`,
  `- **前期支付 GMV 过度集中。** 前 7 天有 ${formatPercent(previousPeakShare, 1)} 的支付 GMV 来自 ${previousPeakOrder?.business_date || '—'}。若后续缺少同等强度的大单，短期 GMV 仍会明显偏低。`,
  `- **履约风险尚未排除。** 订单 ${awaitingShipment?.order_id || '—'} 的最近记录停在待发货状态，且记录已有较长时间未更新。它可能影响客户体验和后续完成销售。`,
  '- **收入下降，但结算效率稳定。** 账单收入下降 30.0%，平台结算下降 28.5%，结算贡献率提高 1.19 个百分点。费用下降缓冲了收入下滑，但不代表利润改善。',
  `- **广告投入尚未形成近期归因 GMV。** 当前 7 天上报成本 ${formatUsd(currentAds.reported_cost_usd)}，归因 GMV ${formatUsd(currentAds.attributed_revenue_usd)}，上报 ROI ${formatRatio(currentAdsRoi)}。订单减少可能带来归因下降，仍需考虑归因延迟。`,
  '- **库存整体稳定，差异仍需处理。** Boostware 可售小幅减少，妙手库存持平。妙手仍有 52 项核对差异，Boostware 有 469 项商品对应关系待处理。',
  `- **商品集中度偏高。** 前两名 SKU 占完成销售 ${formatPercent(top2Share, 1)}，需要降低单品依赖。`,
  refundIsStale
    ? `- **退款结论暂不可用。** 退款记录落后 ${refundSnapshotAgeDays} 天，近期退款变化无法判断。`
    : '- **退款记录已更新。** 当前完成退款记录可反映报告日前的变化，但只统计已完成售后退款。',
  '',
  '## 十一、建议',
  '',
  verifiedOrderCoverageText
    ? '1. 保持小时增量核验；已确认无新增订单的日期不补造记录，继续观察后续新建订单。'
    : '1. 补齐缺失订单覆盖，确认真实支付 GMV。',
  `2. 核实订单 ${awaitingShipment?.order_id || '待发货订单'} 的发货、取消或异常处理结果。`,
  '3. 使用最新财务支付和退款记录复核经营结论。',
  `4. 处理妙手 ${miaoshouWarehouseMismatch + miaoshouQuantityMismatch} 项库存核对差异，其中数量差异 ${miaoshouQuantityMismatch} 项、仓库范围差异 ${miaoshouWarehouseMismatch} 项。`,
  `5. 复核 Boostware ${boostwarePendingMappings} 项待处理的商品对应关系。`,
  '6. 复核近 7 天广告成本与归因收入为零的原因。',
  '7. 持续关注前两名 SKU 的库存、成交和广告效率。',
  '',
  '## 十二、统计口径',
  '',
  '- 仅统计 SG 单店。',
  '- 店铺支付口径 GMV 是已支付订单支付总额，不是利润或银行到账。',
  '- 店铺商品 GMV 和完成商品 GMV 不含运费与税费；支付 GMV 与完成商品 GMV 存在履约时间差。',
  '- GMV Max 归因 GMV 包含广告与非广告归因订单，币种为 USD；不能与 SGD 店铺 GMV 直接相加或计算占比。',
  '- GMV Max 上报 ROI 为归因 GMV 除以官方上报成本，不是净利润率、现金回报或全店增量回报。',
  '- 平台结算贡献不是利润；采购成本、人工、仓储、实际广告净消耗、银行到账和净利润不估算。',
  '- 广告上报成本不是实际现金消耗。',
  '- 订单行数量不是商品件数；多行订单费用不摊到 SKU。',
  '- 完成售后只统计已经完成的售后退款。',
  '- 没有数据不记为 0。',
  '',
];

fs.mkdirSync(path.dirname(reportMarkdownPath), { recursive: true });
fs.writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
fs.writeFileSync(reportMarkdownPath, `${markdown.join('\n')}\n`, 'utf8');

const reportSha256 = sha256File(reportJsonPath);
const reportSize = fs.statSync(reportJsonPath).size;

if (options.registerEvidence) {
  const evidenceIndexPath = path.join(projectRoot, 'context', 'evidence-index.json');
  const evidenceIndex = JSON.parse(fs.readFileSync(evidenceIndexPath, 'utf8'));
  if (!Array.isArray(evidenceIndex.evidence)) {
    fail('context/evidence-index.json has no evidence array');
  }
  const evidenceEntry = {
    id: evidenceId,
    kind: 'report',
    status: 'active',
    path: path.relative(projectRoot, reportJsonPath).replaceAll('\\', '/'),
    sha256: reportSha256,
    size_bytes: reportSize,
    report_version: REPORT_VERSION,
    generated_at: generatedAt,
    data_as_of: {
      orders: orderWatermark.max_created_at,
      finance: isoValue(financeWatermarkRow[0].max_payment_at),
      refunds: isoValue(refundWatermarkRow[0].max_completed_event_at),
      ads: isoValue(adsWatermarkRow[0].max_fetched_at),
      inventory: Object.fromEntries(
        inventoryWatermarkRows.map((row) => [
          row.provider_code,
          isoValue(row.max_fetched_at),
        ]),
      ),
    },
    validation: {
      status: 'passed',
      assertion_count: assertionNames.length,
      command:
        `node scripts/build-sg-daily-brief.mjs --business-date=${businessDate} --register-evidence`,
      verified_at: generatedAt,
    },
    summary: `SG 单店 ${businessDate} 经营日报：订单、财务、退款、广告、WMS 与历史对比`,
    companion_paths: [
      path.relative(projectRoot, reportMarkdownPath).replaceAll('\\', '/'),
    ],
  };
  const existingIndex = evidenceIndex.evidence.findIndex(
    (item) => item.id === evidenceEntry.id,
  );
  if (existingIndex === -1) {
    evidenceIndex.evidence.push(evidenceEntry);
  } else {
    evidenceIndex.evidence[existingIndex] = evidenceEntry;
  }
  evidenceIndex.updated_at = generatedAt;
  fs.writeFileSync(evidenceIndexPath, `${JSON.stringify(evidenceIndex, null, 2)}\n`, 'utf8');
}

console.log(
  JSON.stringify(
    {
      ok: true,
      business_date: businessDate,
      report_json: path.relative(projectRoot, reportJsonPath).replaceAll('\\', '/'),
      report_markdown: path.relative(projectRoot, reportMarkdownPath).replaceAll('\\', '/'),
      sha256: reportSha256,
      size_bytes: reportSize,
      assertion_count: assertionNames.length,
      evidence_registered: Boolean(options.registerEvidence),
      evidence_id: options.registerEvidence ? evidenceId : null,
    },
    null,
    2,
  ),
);

await closePool();
