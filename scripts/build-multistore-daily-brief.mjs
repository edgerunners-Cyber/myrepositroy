import fs from 'node:fs/promises';
import path from 'node:path';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  listShopAuthorizationProfiles,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  renderMultiStoreDailyBrief,
} from '../workflow-platform/multistore-daily-brief.mjs';
import {
  exportMultistoreDailyFiles,
} from './export-multistore-daily-files.mjs';
import {
  analyzeMultiStoreDailyBriefWithAI,
} from '../workbench/daily-brief-ai.mjs';

const ARGUMENTS = process.argv.slice(2);
const TIMEZONE = 'Asia/Singapore';
const DAY_MS = 86_400_000;

function value(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

function sgtDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [
    part.type,
    part.value,
  ]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function sgtBoundary(date) {
  return new Date(`${date}T00:00:00.000+08:00`);
}

function validateDate(valueText) {
  if (
    typeof valueText !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(valueText)
    || new Date(`${valueText}T00:00:00.000Z`).toISOString().slice(0, 10)
      !== valueText
  ) {
    throw new Error('business date invalid');
  }
  return valueText;
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function orderWindow(pool, shopId, startDate, endDateExclusive) {
  const row = (await pool.query(
    `SELECT count(*) FILTER (
               WHERE source_created_at >= $2 AND source_created_at < $3
             )::int AS created_orders,
             count(*) FILTER (
               WHERE source_created_at >= $2 AND source_created_at < $3
                 AND paid_at IS NOT NULL
             )::int AS paid_orders,
             count(*) FILTER (
               WHERE source_created_at >= $2 AND source_created_at < $3
                 AND is_commercial_completed
             )::int AS completed_orders,
             coalesce(sum(payment_total_amount_minor) FILTER (
               WHERE source_created_at >= $2 AND source_created_at < $3
                 AND paid_at IS NOT NULL
             ), 0)::text AS paid_total_minor
        FROM mart.order_latest
       WHERE shop_id = $1`,
    [
      shopId,
      sgtBoundary(startDate),
      sgtBoundary(endDateExclusive),
    ],
  )).rows[0];
  return {
    createdOrders: number(row.created_orders),
    paidOrders: number(row.paid_orders),
    completedOrders: number(row.completed_orders),
    paidTotalMinor: number(row.paid_total_minor),
  };
}

async function storeMetrics({
  pool,
  profile,
  businessDate,
  currentStart,
  nextDay,
  previousStart,
}) {
  const [
    current,
    previous,
    latestOrderRow,
    orderCoverageRow,
    productRow,
    financeRow,
    refundRow,
    dailyRow,
    statusRow,
  ] = await Promise.all([
    orderWindow(pool, profile.shopId, currentStart, nextDay),
    orderWindow(pool, profile.shopId, previousStart, currentStart),
    pool.query(
      `SELECT max(source_created_at) AS latest_order_at
         FROM mart.order_latest
        WHERE shop_id = $1`,
      [profile.shopId],
    ),
    pool.query(
      `SELECT max(completed_at) AS latest_order_run_at
         FROM meta.ingestion_run
        WHERE command = 'collect/orders'
          AND status = 'succeeded'
          AND metadata->>'shopId' = $1`,
      [profile.shopId],
    ),
    pool.query(
      `WITH latest AS (
         SELECT DISTINCT ON (product_id)
                product_id, status
           FROM core.product_snapshot
          WHERE shop_id = $1
          ORDER BY product_id, fetched_at DESC, record_hash DESC
       )
       SELECT count(*)::int AS total_products,
              count(*) FILTER (WHERE status = 'ACTIVATE')::int
                AS active_products
         FROM latest`,
      [profile.shopId],
    ),
    pool.query(
      `SELECT count(*)::int AS finance_rows
         FROM mart.finance_statement_transaction_latest
        WHERE shop_id = $1`,
      [profile.shopId],
    ),
    pool.query(
      `SELECT count(*)::int AS refund_rows
         FROM mart.completed_refund_latest
        WHERE shop_id = $1`,
      [profile.shopId],
    ),
    pool.query(
      `SELECT to_char(
                (source_created_at AT TIME ZONE '${TIMEZONE}')::date,
                'YYYY-MM-DD'
              ) AS business_date,
              count(*) FILTER (
                WHERE source_created_at >= $2 AND source_created_at < $3
              )::int AS created_orders,
              count(*) FILTER (
                WHERE source_created_at >= $2 AND source_created_at < $3
                  AND paid_at IS NOT NULL
              )::int AS paid_orders,
              coalesce(sum(payment_total_amount_minor) FILTER (
                WHERE source_created_at >= $2 AND source_created_at < $3
                  AND paid_at IS NOT NULL
              ), 0)::text AS paid_total_minor
         FROM mart.order_latest
        WHERE shop_id = $1
          AND source_created_at >= $4
          AND source_created_at < $3
        GROUP BY 1
        ORDER BY 1`,
      [
        profile.shopId,
        sgtBoundary(currentStart),
        sgtBoundary(nextDay),
        sgtBoundary(previousStart),
      ],
    ),
    pool.query(
      `SELECT status, count(*)::int AS orders
         FROM mart.order_latest
        WHERE shop_id = $1
          AND source_created_at >= $2
          AND source_created_at < $3
        GROUP BY status
        ORDER BY orders DESC, status`,
      [
        profile.shopId,
        sgtBoundary(currentStart),
        sgtBoundary(nextDay),
      ],
    ),
  ]);
  const latestOrderAt = latestOrderRow.rows[0]?.latest_order_at ?? null;
  const latestOrderRunAt =
    orderCoverageRow.rows[0]?.latest_order_run_at ?? null;
  const totalProducts = number(productRow.rows[0]?.total_products);
  const activeProducts = number(productRow.rows[0]?.active_products);
  const financeRows = number(financeRow.rows[0]?.finance_rows);
  const refundRows = number(refundRow.rows[0]?.refund_rows);
  const daily = dailyRow.rows.map((row) => ({
    businessDate: row.business_date,
    createdOrders: number(row.created_orders),
    paidOrders: number(row.paid_orders),
    paidTotalMinor: number(row.paid_total_minor),
  }));
  const hasData = Boolean(
    latestOrderAt
    || latestOrderRunAt
    || totalProducts > 0
    || financeRows > 0
    || refundRows > 0
    || current.createdOrders > 0
    || previous.createdOrders > 0
  );
  const alerts = [];
  if (hasData && !latestOrderRunAt) {
    alerts.push('存在历史订单数据，但未找到成功增量采集记录');
  }
  return {
    shopId: profile.shopId,
    shopCode: profile.shopCode,
    shopName: profile.shopName,
    region: profile.region,
    currency: profile.currency ?? 'LOCAL',
    dataStatus: hasData ? 'available' : 'pending_collection',
    coverageStatus: latestOrderRunAt ? '已采集' : '仅有历史数据',
    current,
    previous,
    activeProducts,
    totalProducts,
    financeRows,
    refundRows,
    daily,
    statusCounts: statusRow.rows.map((row) => ({
      status: row.status,
      orders: number(row.orders),
    })),
    latestOrderAt: latestOrderAt
      ? new Date(latestOrderAt).toISOString()
      : null,
    freshnessLabel: latestOrderAt
      ? new Date(latestOrderAt).toISOString()
      : '未采集',
    alerts,
  };
}

async function main() {
  const businessDate = validateDate(
    value('business-date', sgtDate()),
  );
  const pool = getPool();
  const profiles = (await listShopAuthorizationProfiles(pool))
    .filter((profile) => profile.credentialStatus === 'authorized')
    .sort((left, right) => (
      left.region.localeCompare(right.region)
      || left.shopName.localeCompare(right.shopName)
      || left.shopCode.localeCompare(right.shopCode)
    ));
  const currentStart = addDays(businessDate, -6);
  const nextDay = addDays(businessDate, 1);
  const previousStart = addDays(businessDate, -13);
  const stores = [];
  for (const profile of profiles) {
    stores.push(await storeMetrics({
      pool,
      profile,
      businessDate,
      currentStart,
      nextDay,
      previousStart,
    }));
  }
  let aiAnalysis;
  try {
    aiAnalysis = await analyzeMultiStoreDailyBriefWithAI({
      businessDate,
      stores,
    });
  } catch (error) {
    const code = String(error?.code ?? 'AI_ANALYSIS_UNAVAILABLE')
      .toUpperCase()
      .replace(/[^A-Z0-9_.:-]/gu, '_')
      .slice(0, 120);
    aiAnalysis = {
      available: false,
      errorCode: /^[A-Z][A-Z0-9_.:-]{2,119}$/u.test(code)
        ? code
        : 'AI_ANALYSIS_UNAVAILABLE',
      externalWrites: 0,
    };
  }
  const generatedAt = new Date().toISOString();
  const markdown = renderMultiStoreDailyBrief({
    businessDate,
    generatedAt,
    stores,
    aiAnalysis,
  });
  const reportsRoot = path.join(projectRoot, 'reports');
  const markdownPath = path.resolve(
    value(
      'output',
      path.join(reportsRoot, `multistore-daily-brief-${businessDate}.md`),
    ),
  );
  if (!markdownPath.startsWith(`${reportsRoot}${path.sep}`)) {
    throw new Error('multistore daily brief output escaped reports directory');
  }
  await fs.mkdir(path.dirname(markdownPath), { recursive: true });
  await fs.writeFile(markdownPath, markdown, 'utf8');
  const dataPath = markdownPath.replace(/\.md$/u, '.json');
  await fs.writeFile(
    dataPath,
    `${JSON.stringify({
      schemaVersion: 'multistore-daily-brief.v1',
      businessDate,
      generatedAt,
      storeCount: stores.length,
      availableStoreCount: stores.filter(
        (store) => store.dataStatus === 'available',
      ).length,
      pendingCollectionCount: stores.filter(
        (store) => store.dataStatus === 'pending_collection',
      ).length,
      aiAnalysis,
      stores,
    }, null, 2)}\n`,
    'utf8',
  );
  const readableFiles = exportMultistoreDailyFiles(markdownPath);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    businessDate,
    storeCount: stores.length,
    availableStoreCount: stores.filter(
      (store) => store.dataStatus === 'available',
    ).length,
    pendingCollectionCount: stores.filter(
      (store) => store.dataStatus === 'pending_collection',
    ).length,
    aiAnalysisAvailable: aiAnalysis.available === true,
    markdownPath,
    dataPath,
    docxPath: readableFiles.docxPath,
    pdfPath: readableFiles.pdfPath,
    externalWrites: 0,
  })}\n`);
}

try {
  await main();
} finally {
  await closePool();
}
