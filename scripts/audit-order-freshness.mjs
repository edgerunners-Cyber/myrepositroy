import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyOrderDateCoverage,
  mergeOrderCoverageWindows,
  resolveOrderCollectionCoverage,
} from '../lib/order-collection.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const REPORT_VERSION = 'sg-order-freshness-audit-v1';
const REGION = 'SG';
const SAMPLE_PAGE_SIZE = 20;

function parseArguments(argv) {
  const options = {
    businessDate: new Date(Date.now() + 8 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10),
    registerEvidence: false,
  };
  for (const argument of argv) {
    if (argument === '--register-evidence') {
      options.registerEvidence = true;
      continue;
    }
    if (argument.startsWith('--business-date=')) {
      options.businessDate = argument.slice('--business-date='.length);
      continue;
    }
    throw new Error(`unknown argument: ${argument}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.businessDate)) {
    throw new Error('business date must be YYYY-MM-DD');
  }
  return options;
}

function addDays(value, days) {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function dateRange(startDate, endDateExclusive) {
  const values = [];
  for (let date = startDate; date < endDateExclusive; date = addDays(date, 1)) {
    values.push(date);
  }
  return values;
}

function sgtBoundary(date) {
  return `${date}T00:00:00+08:00`;
}

function sgtDate(isoValue) {
  return new Date(Date.parse(isoValue) + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function isoValue(value) {
  return value ? new Date(value).toISOString() : null;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function epochSeconds(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizedOrders(result) {
  const data = result.payload?.data ?? {};
  const orders = Array.isArray(data.orders)
    ? data.orders
    : Array.isArray(data.order_list)
      ? data.order_list
      : [];
  return {
    data,
    orders: orders.map((order) => ({
      orderId: String(order.id ?? order.order_id ?? ''),
      createTime: epochSeconds(order.create_time),
      updateTime: epochSeconds(order.update_time),
    })),
  };
}

function sortedDescending(orders, field) {
  return orders.length > 0
    && orders.every(
      (order, index) =>
        order[field] !== null
        && (index === 0 || order[field] <= orders[index - 1][field]),
    );
}

function successfulDateCoverage({
  businessDate,
  localDailyRows,
  coverageWindows,
}) {
  const localByDate = new Map(
    localDailyRows.map((row) => [row.business_date, row.created_orders]),
  );
  return dateRange(addDays(businessDate, -13), addDays(businessDate, 1))
    .map((date) => {
      const localCount = localByDate.get(date) ?? 0;
      const coverage = classifyOrderDateCoverage({
        businessDate: date,
        localCount,
        coverageWindows,
      });
      let status = coverage.status;
      if (status === 'covered_zero' && !coverage.day_complete) {
        status = 'covered_partial_zero';
      } else if (status === 'covered_zero') {
        status = 'verified_zero_complete';
      } else if (status === 'covered_partial_zero') {
        status = 'verified_zero_partial';
      }
      return {
        business_date: date,
        local_created_orders: localCount,
        status,
        covered_through_at: coverage.covered_through_at,
        day_complete: coverage.day_complete,
      };
    });
}

const options = parseArguments(process.argv.slice(2));
const generatedAt = new Date().toISOString();
const runId = crypto.randomUUID();
const command = 'audit/order-freshness';
const client = new TikTokShopClient({ region: REGION, retries: 1 });
const pool = getPool();
const reportPath = path.join(
  projectRoot,
  'reports',
  `order-freshness-audit-${options.businessDate}.json`,
);
const evidenceId = `EV-SG-ORDER-FRESHNESS-${options.businessDate}-001`;

async function rows(sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

let report;
let passed = false;

try {
  const [shop] = await rows(`
    SELECT shop_id, shop_cipher
    FROM meta.authorized_shop
    WHERE region = $1 AND selected AND authorized
    ORDER BY last_seen_at DESC NULLS LAST, shop_id
    LIMIT 1
  `, [REGION]);
  if (!shop) {
    throw new Error('No selected authorized SG shop');
  }

  await startRun({
    runId,
    region: REGION,
    command,
    metadata: {
      shopId: shop.shop_id,
      businessDate: options.businessDate,
      verificationOnly: true,
      externalWrites: 0,
      samplePageSize: SAMPLE_PAGE_SIZE,
    },
  });

  async function fetchLatest(sortField) {
    const result = await client.request({
      endpoint: '/order/202309/orders/search',
      method: 'POST',
      query: {
        shop_cipher: shop.shop_cipher,
        page_size: SAMPLE_PAGE_SIZE,
        sort_field: sortField,
        sort_order: 'DESC',
      },
      body: {},
      runId,
      source: `audit.order-freshness.${sortField}`,
    });
    await registerResponseManifest(result.storedObject);
    return {
      result,
      ...normalizedOrders(result),
    };
  }

  const createPage = await fetchLatest('create_time');
  const updatePage = await fetchLatest('update_time');
  const sampleOrderIds = [
    ...new Set([
      ...createPage.orders.map((order) => order.orderId),
      ...updatePage.orders.map((order) => order.orderId),
    ].filter(Boolean)),
  ];

  const [localLatestCreatedRows, localLatestUpdatedRows, localDailyRows, coverageRunRows, orderCursorRows, localSampleRows] =
    await Promise.all([
      rows(`
        SELECT order_id, source_created_at, source_updated_at
        FROM mart.order_latest
        WHERE shop_id = $1
        ORDER BY source_created_at DESC, order_id DESC
        LIMIT 1
      `, [shop.shop_id]),
      rows(`
        SELECT order_id, source_created_at, source_updated_at
        FROM mart.order_latest
        WHERE shop_id = $1
        ORDER BY source_updated_at DESC, order_id DESC
        LIMIT 1
      `, [shop.shop_id]),
      rows(`
        SELECT to_char(
                 (source_created_at AT TIME ZONE 'Asia/Singapore')::date,
                 'YYYY-MM-DD'
               ) AS business_date,
               count(*)::int AS created_orders
        FROM mart.order_latest
        WHERE shop_id = $1
          AND source_created_at >= $2
          AND source_created_at < $3
        GROUP BY 1
        ORDER BY 1
      `, [
        shop.shop_id,
        sgtBoundary(addDays(options.businessDate, -13)),
        sgtBoundary(addDays(options.businessDate, 1)),
      ]),
      rows(`
        SELECT run_id, completed_at, metadata
        FROM meta.ingestion_run
        WHERE command = 'collect/orders'
          AND status = 'succeeded'
          AND metadata->>'shopId' = $1
          AND metadata->>'mode' = 'incremental'
          AND completed_at >= $2
        ORDER BY completed_at DESC, started_at DESC, run_id::text DESC
      `, [
        shop.shop_id,
        sgtBoundary(addDays(options.businessDate, -15)),
      ]),
      rows(`
        SELECT cursor, watermark, last_success_at, consecutive_failures
        FROM meta.collection_cursor
        WHERE endpoint_key = 'order.search.202309'
          AND shop_id = $1
          AND scope_key = 'incremental'
        LIMIT 1
      `, [shop.shop_id]),
      sampleOrderIds.length
        ? rows(`
            SELECT order_id
            FROM mart.order_latest
            WHERE shop_id = $1 AND order_id = ANY($2::text[])
          `, [shop.shop_id, sampleOrderIds])
        : [],
    ]);

  const localLatestCreated = localLatestCreatedRows[0] ?? null;
  const localLatestUpdated = localLatestUpdatedRows[0] ?? null;
  const officialLatestCreated = createPage.orders[0] ?? null;
  const officialLatestUpdated = updatePage.orders[0] ?? null;
  const orderCursor = orderCursorRows[0] ?? null;
  const localSampleIds = new Set(localSampleRows.map((row) => row.order_id));

  const verifiedRuns = coverageRunRows
    .map((row) => ({
      run_id: row.run_id,
      completed_at: isoValue(row.completed_at),
      coverage: resolveOrderCollectionCoverage(row.metadata),
    }))
    .filter((row) => row.coverage.verified);
  const coverageWindows = mergeOrderCoverageWindows(
    verifiedRuns.map((row) => ({
      startEpoch: row.coverage.window_start_epoch,
      endEpoch: row.coverage.covered_through_epoch,
      runId: row.run_id,
    })),
  );
  const dayCoverage = successfulDateCoverage({
    businessDate: options.businessDate,
    localDailyRows,
    coverageWindows,
  });
  const postWatermarkDays = dayCoverage.filter(
    (row) =>
      officialLatestCreated
      && row.business_date > sgtDate(
        new Date(officialLatestCreated.createTime * 1000).toISOString(),
      ),
  );

  const checks = [];
  function check(name, condition) {
    checks.push({ name, passed: Boolean(condition) });
  }
  check('selected_authorized_shop', Boolean(shop));
  check('official_create_page_non_empty', createPage.orders.length > 0);
  check('official_update_page_non_empty', updatePage.orders.length > 0);
  check('official_create_page_descending', sortedDescending(createPage.orders, 'createTime'));
  check('official_update_page_descending', sortedDescending(updatePage.orders, 'updateTime'));
  check(
    'official_latest_created_present_locally',
    Boolean(officialLatestCreated && localSampleIds.has(officialLatestCreated.orderId)),
  );
  check(
    'official_and_local_latest_created_match',
    Boolean(
      officialLatestCreated
      && localLatestCreated
      && officialLatestCreated.orderId === localLatestCreated.order_id
      && officialLatestCreated.createTime ===
        Math.floor(Date.parse(localLatestCreated.source_created_at) / 1000),
    ),
  );
  check(
    'official_latest_updated_present_locally',
    Boolean(officialLatestUpdated && localSampleIds.has(officialLatestUpdated.orderId)),
  );
  check(
    'official_and_local_latest_updated_match',
    Boolean(
      officialLatestUpdated
      && localLatestUpdated
      && officialLatestUpdated.orderId === localLatestUpdated.order_id
      && officialLatestUpdated.updateTime ===
        Math.floor(Date.parse(localLatestUpdated.source_updated_at) / 1000),
    ),
  );
  check(
    'all_official_sample_orders_present_locally',
    sampleOrderIds.every((orderId) => localSampleIds.has(orderId)),
  );
  check('verified_order_coverage_runs_present', verifiedRuns.length > 0);
  check(
    'incremental_cursor_complete',
    Boolean(
      orderCursor
      && orderCursor.cursor?.complete === true
      && orderCursor.consecutive_failures === 0,
    ),
  );
  check(
    'incremental_cursor_boundary_matches_verified_coverage',
    Boolean(
      orderCursor
      && Number.isSafeInteger(orderCursor.cursor?.boundaryEpoch)
      && orderCursor.cursor.boundaryEpoch === coverageWindows.at(-1)?.endEpoch,
    ),
  );
  check(
    'incremental_cursor_boundary_not_before_latest_created_order',
    Boolean(
      orderCursor
      && officialLatestCreated
      && Number.isSafeInteger(orderCursor.cursor?.boundaryEpoch)
      && orderCursor.cursor.boundaryEpoch >= officialLatestCreated.createTime,
    ),
  );
  check(
    'post_watermark_empty_days_have_verified_coverage',
    postWatermarkDays.every(
      (row) =>
        ['verified_zero_complete', 'verified_zero_partial'].includes(row.status)
        && Boolean(row.covered_through_at),
    ),
  );

  passed = checks.every((item) => item.passed);
  const coverageThroughEpoch = coverageWindows.reduce(
    (maximum, window) => Math.max(maximum, window.endEpoch),
    0,
  );
  report = {
    schema_version: REPORT_VERSION,
    report_date: options.businessDate,
    generated_at: generatedAt,
    shop: {
      shop_id: shop.shop_id,
      region: REGION,
    },
    official: {
      latest_created_order: officialLatestCreated
        ? {
            order_id: officialLatestCreated.orderId,
            created_at: new Date(officialLatestCreated.createTime * 1000).toISOString(),
          }
        : null,
      latest_updated_order: officialLatestUpdated
        ? {
            order_id: officialLatestUpdated.orderId,
            updated_at: new Date(officialLatestUpdated.updateTime * 1000).toISOString(),
          }
        : null,
      sampled_orders: sampleOrderIds.length,
      create_page_total_count: Number(createPage.data.total_count ?? 0),
      update_page_total_count: Number(updatePage.data.total_count ?? 0),
      response_hashes: [
        createPage.result.storedObject.objectSha256,
        updatePage.result.storedObject.objectSha256,
      ],
    },
    local: {
      latest_created_order: localLatestCreated
        ? {
            order_id: localLatestCreated.order_id,
            created_at: isoValue(localLatestCreated.source_created_at),
          }
        : null,
      latest_updated_order: localLatestUpdated
        ? {
            order_id: localLatestUpdated.order_id,
            updated_at: isoValue(localLatestUpdated.source_updated_at),
          }
        : null,
      sampled_orders_found: localSampleIds.size,
      sampled_orders_missing: sampleOrderIds.filter((orderId) => !localSampleIds.has(orderId)),
    },
    collection_coverage: {
      verified_run_count: verifiedRuns.length,
      considered_run_count: coverageRunRows.length,
      covered_through_at: coverageThroughEpoch
        ? new Date(coverageThroughEpoch * 1000).toISOString()
        : null,
      windows: coverageWindows.map((window) => ({
        start_at: new Date(window.startEpoch * 1000).toISOString(),
        end_at: new Date(window.endEpoch * 1000).toISOString(),
      })),
      recent_days: dayCoverage,
      incremental_cursor: orderCursor
        ? {
            complete: orderCursor.cursor?.complete === true,
            boundary_epoch: orderCursor.cursor?.boundaryEpoch ?? null,
            boundary_at: Number.isSafeInteger(orderCursor.cursor?.boundaryEpoch)
              ? new Date(orderCursor.cursor.boundaryEpoch * 1000).toISOString()
              : null,
            watermark_at: isoValue(orderCursor.watermark),
            last_success_at: isoValue(orderCursor.last_success_at),
            consecutive_failures: orderCursor.consecutive_failures,
          }
        : null,
    },
    checks,
    validation: {
      status: passed ? 'passed' : 'failed',
      assertion_count: checks.length,
    },
    external_writes: 0,
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  if (options.registerEvidence && passed) {
    const evidencePath = path.join(projectRoot, 'context', 'evidence-index.json');
    const evidenceIndex = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    const evidenceEntry = {
      id: evidenceId,
      kind: 'report',
      status: 'active',
      path: path.relative(projectRoot, reportPath).replaceAll('\\', '/'),
      sha256: sha256File(reportPath),
      size_bytes: fs.statSync(reportPath).size,
      report_version: REPORT_VERSION,
      generated_at: generatedAt,
      data_as_of: {
        official_latest_created_at: report.official.latest_created_order?.created_at ?? null,
        official_latest_updated_at: report.official.latest_updated_order?.updated_at ?? null,
        collection_covered_through_at: report.collection_coverage.covered_through_at,
      },
      validation: {
        status: 'passed',
        assertion_count: checks.length,
        command:
          `npm run orders:freshness:audit -- --business-date=${options.businessDate} --register-evidence`,
        verified_at: generatedAt,
      },
      summary:
        `SG 订单官方只读新鲜度核验：最新新建与最新更新订单同本地一致；${options.businessDate} 覆盖边界与零新增判断已认证`,
    };
    const existingIndex = evidenceIndex.evidence.findIndex(
      (item) => item.id === evidenceEntry.id,
    );
    if (existingIndex === -1) evidenceIndex.evidence.push(evidenceEntry);
    else evidenceIndex.evidence[existingIndex] = evidenceEntry;
    evidenceIndex.updated_at = generatedAt;
    fs.writeFileSync(evidencePath, `${JSON.stringify(evidenceIndex, null, 2)}\n`, 'utf8');
  }

  await finishRun({
    runId,
    status: passed ? 'succeeded' : 'failed',
    metadata: {
      reportPath: path.relative(projectRoot, reportPath).replaceAll('\\', '/'),
      assertionCount: checks.length,
      passed,
      externalWrites: 0,
      officialLatestCreatedAt: report.official.latest_created_order?.created_at ?? null,
      officialLatestUpdatedAt: report.official.latest_updated_order?.updated_at ?? null,
    },
    errorMessage: passed ? undefined : 'order freshness checks failed',
  });
  console.log(JSON.stringify({
    ok: passed,
    report: path.relative(projectRoot, reportPath).replaceAll('\\', '/'),
    official_latest_created_at: report.official.latest_created_order?.created_at ?? null,
    official_latest_updated_at: report.official.latest_updated_order?.updated_at ?? null,
    local_latest_created_at: report.local.latest_created_order?.created_at ?? null,
    local_latest_updated_at: report.local.latest_updated_order?.updated_at ?? null,
    coverage_through_at: report.collection_coverage.covered_through_at,
    assertions: checks.length,
    passed: checks.filter((item) => item.passed).length,
    evidence_registered: Boolean(options.registerEvidence && passed),
  }));
  if (!passed) process.exitCode = 1;
} catch (error) {
  if (error?.storedObject) {
    await registerResponseManifest(error.storedObject);
  }
  await finishRun({
    runId,
    status: 'failed',
    errorMessage: String(error?.message ?? error).slice(0, 500),
    metadata: { externalWrites: 0 },
  }).catch(() => {});
  console.error(error?.stack || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
