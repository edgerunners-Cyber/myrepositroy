import crypto from 'node:crypto';
import { sanitizeAfterSalesPayload } from '../lib/aftersales-transform.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import {
  PACKAGE_PAGE_CAP,
  packageRowTimeInWindow,
  packageWindowComplete,
  packageWindowNeedsSplit,
  parsePackageCollectorOptions,
  resolvePackageCollectionPlan,
} from '../lib/package-collection.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  epochSecondsToDate,
  recordHash,
  textOrNull,
} from '../lib/transform.mjs';

const region = 'SG';
const options = parsePackageCollectorOptions(process.argv.slice(2));
const shopResult = await getPool().query(
  `SELECT shop_id, shop_cipher
   FROM meta.authorized_shop
   WHERE region = $1 AND selected AND authorized
   LIMIT 1`,
  [region],
);
const shop = shopResult.rows[0];
if (!shop) {
  throw new Error('No selected SG shop');
}

const runId = crypto.randomUUID();
const client = new TikTokShopClient({
  region,
  minimumIntervalMs: options.intervalMs,
});
const counts = {
  apiPages: 0,
  windowsProbed: 0,
  windowsSplit: 0,
  windowsCollected: 0,
  packagesReturned: 0,
  packageVersionsInserted: 0,
  distinctPackages: 0,
  expectedPackages: 0,
  qualityIssues: 0,
};
const seenPackageIds = new Set();
const windowSummaries = [];
let lastObjectSha256 = null;
let plan = null;

await startRun({
  runId,
  region,
  command: 'collect/packages',
  metadata: {
    shopId: shop.shop_id,
    endpoint: '/fulfillment/202309/packages/search',
    requestedMode: options.requestedMode,
    lookbackSeconds: options.lookbackSeconds,
    reconcileIntervalSeconds: options.reconcileIntervalSeconds,
    concurrency: options.concurrency,
    intervalMs: options.intervalMs,
  },
});

function unixSeconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return null;
  }
  return number > 1_000_000_000_000
    ? Math.floor(number / 1000)
    : Math.floor(number);
}

function compareText(left, right) {
  return String(left).localeCompare(String(right));
}

async function addIssue(
  databaseClient,
  recordKey,
  ruleCode,
  severity,
  details,
) {
  await databaseClient.query(
    `INSERT INTO quality.issue
       (run_id, domain, table_name, record_key, rule_code, severity, details)
     VALUES ($1, 'fulfillment', 'core.fulfillment_package_snapshot',
             $2, $3, $4, $5::jsonb)`,
    [
      runId,
      recordKey,
      ruleCode,
      severity,
      JSON.stringify(details),
    ],
  );
  counts.qualityIssues += 1;
}

function windowRequest(window, pageToken = null) {
  const isUpdateWindow = window.updateTimeGe !== null;
  const sortField = isUpdateWindow ? 'update_time' : 'create_time';
  const timeGe = isUpdateWindow
    ? window.updateTimeGe
    : window.createTimeGe;
  const timeLt = isUpdateWindow
    ? window.updateTimeLt
    : window.createTimeLt;
  const query = {
    shop_cipher: shop.shop_cipher,
    page_size: '50',
    sort_field: sortField,
    sort_order: 'ASC',
  };
  if (pageToken) {
    query.page_token = pageToken;
  }
  const body = isUpdateWindow
    ? {
      update_time_ge: timeGe,
      update_time_lt: timeLt,
    }
    : {
      create_time_ge: timeGe,
      create_time_lt: timeLt,
    };
  return { query, body, sortField, timeGe, timeLt };
}

async function requestPage(window, pageToken = null) {
  const request = windowRequest(window, pageToken);
  const result = await client.request({
    endpoint: '/fulfillment/202309/packages/search',
    method: 'POST',
    body: request.body,
    query: request.query,
    runId,
    source: 'package.search.202309',
  });
  counts.apiPages += 1;
  await registerResponseManifest(result.storedObject);
  lastObjectSha256 = result.storedObject.objectSha256;
  return result;
}

function pageShape(result) {
  const data = result.payload?.data ?? {};
  const rows = Array.isArray(data.packages) ? data.packages : [];
  const nextPageToken = (
    typeof data.next_page_token === 'string' &&
    data.next_page_token.length > 0
  )
    ? data.next_page_token
    : null;
  const totalCount = Number(data.total_count);
  return {
    result,
    rows,
    nextPageToken,
    totalCount: Number.isSafeInteger(totalCount) ? totalCount : null,
  };
}

function assertRowsInWindow(rows, window) {
  const request = windowRequest(window);
  for (const row of rows) {
    if (!packageRowTimeInWindow(row, {
      sortField: request.sortField,
      timeGe: request.timeGe,
      timeLt: request.timeLt,
    })) {
      throw new Error(
        `Package ${request.sortField} filter was not respected: ${request.timeGe}:${request.timeLt}`,
      );
    }
  }
}

async function persistPage(page) {
  const fetchedAt = new Date(page.result.storedObject.fetchedAtUtc);
  await withTransaction(async (databaseClient) => {
    const prepared = [];
    for (const row of page.rows) {
      const packageId = textOrNull(row?.id);
      if (!packageId) {
        await addIssue(
          databaseClient,
          null,
          'PACKAGE_ID_MISSING',
          'error',
          {},
        );
        continue;
      }
      counts.packagesReturned += 1;
      const payload = sanitizeAfterSalesPayload(row);
      const orderIds = Array.isArray(payload.orders)
        ? [...new Set(
          payload.orders
            .map((order) => textOrNull(order?.id))
            .filter(Boolean),
        )].sort(compareText)
        : [];
      const orderLineItemIds = Array.isArray(payload.order_line_item_ids)
        ? [...new Set(
          payload.order_line_item_ids
            .map((value) => textOrNull(value))
            .filter(Boolean),
        )].sort(compareText)
        : [];
      prepared.push({
        package_id: packageId,
        record_hash: recordHash(payload),
        status: textOrNull(payload.status),
        shipping_provider_id: textOrNull(payload.shipping_provider_id),
        shipping_provider_name: textOrNull(payload.shipping_provider_name),
        source_created_at: epochSecondsToDate(
          unixSeconds(payload.create_time),
        )?.toISOString() ?? null,
        source_updated_at: epochSecondsToDate(
          unixSeconds(payload.update_time),
        )?.toISOString() ?? null,
        order_ids: orderIds,
        order_line_item_ids: orderLineItemIds,
        order_count: orderIds.length,
        order_line_item_count: orderLineItemIds.length,
        payload,
      });
    }
    if (prepared.length === 0) {
      return;
    }
    const result = await databaseClient.query(
      `INSERT INTO core.fulfillment_package_snapshot
         (shop_id, package_id, record_hash, source_object_sha256, run_id,
          fetched_at, status, shipping_provider_id, shipping_provider_name,
          source_created_at, source_updated_at, order_ids,
          order_line_item_ids, order_count, order_line_item_count, payload)
       SELECT $1, record.package_id, record.record_hash, $2, $3, $4,
              record.status, record.shipping_provider_id,
              record.shipping_provider_name,
              record.source_created_at::timestamptz,
              record.source_updated_at::timestamptz,
              record.order_ids, record.order_line_item_ids,
              record.order_count, record.order_line_item_count,
              record.payload
       FROM jsonb_to_recordset($5::jsonb) AS record(
         package_id text,
         record_hash text,
         status text,
         shipping_provider_id text,
         shipping_provider_name text,
         source_created_at text,
         source_updated_at text,
         order_ids text[],
         order_line_item_ids text[],
         order_count integer,
         order_line_item_count integer,
         payload jsonb
       )
       ON CONFLICT (shop_id, package_id, record_hash) DO NOTHING
       RETURNING package_id`,
      [
        shop.shop_id,
        page.result.storedObject.objectSha256,
        runId,
        fetchedAt,
        JSON.stringify(prepared),
      ],
    );
    counts.packageVersionsInserted += result.rowCount;
    for (const row of prepared) {
      seenPackageIds.add(row.package_id);
    }
  });
}

function rememberRows(rows, windowIds) {
  for (const row of rows) {
    const packageId = textOrNull(row?.id);
    if (packageId) {
      windowIds.add(packageId);
    }
  }
  return rows.length;
}

async function collectWindow(window) {
  counts.windowsProbed += 1;
  const probe = pageShape(await requestPage(window));
  assertRowsInWindow(probe.rows, window);
  if (probe.totalCount === null) {
    const timeGe = window.updateTimeGe ?? window.createTimeGe;
    const timeLt = window.updateTimeLt ?? window.createTimeLt;
    throw new Error(
      `Package window has no integer total_count: ${timeGe}:${timeLt}`,
    );
  }

  const isUpdateWindow = window.updateTimeGe !== null;
  const timeGe = isUpdateWindow ? window.updateTimeGe : window.createTimeGe;
  const timeLt = isUpdateWindow ? window.updateTimeLt : window.createTimeLt;
  if (packageWindowNeedsSplit(probe.totalCount, PACKAGE_PAGE_CAP)) {
    if (timeLt - timeGe <= 1) {
      throw new Error(
        `Package window reached platform cap at one second: ${timeGe}`,
      );
    }
    counts.windowsSplit += 1;
    const midpoint = Math.floor((timeGe + timeLt) / 2);
    const leftWindow = isUpdateWindow
      ? {
        updateTimeGe: timeGe,
        updateTimeLt: midpoint,
        createTimeGe: null,
        createTimeLt: null,
      }
      : {
        updateTimeGe: null,
        updateTimeLt: null,
        createTimeGe: timeGe,
        createTimeLt: midpoint,
      };
    const rightWindow = isUpdateWindow
      ? {
        updateTimeGe: midpoint,
        updateTimeLt: timeLt,
        createTimeGe: null,
        createTimeLt: null,
      }
      : {
        updateTimeGe: null,
        updateTimeLt: null,
        createTimeGe: midpoint,
        createTimeLt: timeLt,
      };
    const left = await collectWindow(leftWindow);
    const right = await collectWindow(rightWindow);
    return {
      timeGe,
      timeLt,
      totalCount: left.totalCount + right.totalCount,
      observedCount: left.observedCount + right.observedCount,
      pageCount: left.pageCount + right.pageCount,
      split: true,
      complete: left.complete && right.complete,
    };
  }

  const expectedTotal = probe.totalCount;
  await persistPage(probe);
  const windowIds = new Set();
  let observedCount = rememberRows(probe.rows, windowIds);
  let pageCount = 1;
  let pageToken = probe.nextPageToken;
  const seenPageTokens = new Set();

  while (pageToken) {
    if (seenPageTokens.has(pageToken)) {
      throw new Error(
        `Package pagination token repeated in window ${timeGe}:${timeLt}`,
      );
    }
    seenPageTokens.add(pageToken);
    const page = pageShape(await requestPage(window, pageToken));
    assertRowsInWindow(page.rows, window);
    if (page.totalCount !== expectedTotal) {
      await withTransaction(async (databaseClient) => {
        await addIssue(
          databaseClient,
          `${timeGe}:${timeLt}`,
          'PACKAGE_WINDOW_TOTAL_CHANGED',
          'error',
          {
            firstTotalCount: expectedTotal,
            pageTotalCount: page.totalCount,
            page: pageCount + 1,
          },
        );
      });
      throw new Error(
        `Package total_count changed during pagination: ${timeGe}:${timeLt}`,
      );
    }
    await persistPage(page);
    pageCount += 1;
    observedCount += rememberRows(page.rows, windowIds);
    pageToken = page.nextPageToken;
  }

  const complete = packageWindowComplete({
    totalCount: expectedTotal,
    observedCount,
    distinctCount: windowIds.size,
    consistentTotalCount: probe.totalCount,
  });
  if (!complete) {
    await withTransaction(async (databaseClient) => {
      await addIssue(
        databaseClient,
        `${timeGe}:${timeLt}`,
        'PACKAGE_WINDOW_COUNT_MISMATCH',
        'error',
        {
          expected: expectedTotal,
          observedRows: observedCount,
          observedDistinct: windowIds.size,
        },
      );
    });
    throw new Error(
      `Package window completeness check failed: ${timeGe}:${timeLt}`,
    );
  }

  counts.windowsCollected += 1;
  counts.expectedPackages += expectedTotal;
  return {
    timeGe,
    timeLt,
    totalCount: expectedTotal,
    observedCount,
    pageCount,
    split: false,
    complete: true,
  };
}

try {
  const cursorResult = await getPool().query(
    `SELECT scope_key, cursor, watermark, last_success_at
     FROM meta.collection_cursor
     WHERE endpoint_key = 'package.search.202309'
       AND shop_id = $1
       AND scope_key IN ('full-time-partition', 'incremental-update-time')`,
    [shop.shop_id],
  );
  const cursors = new Map(
    cursorResult.rows.map((row) => [row.scope_key, row]),
  );
  const coverageResult = await getPool().query(
    `SELECT min(source_created_at) AS minimum_created_at
     FROM core.order_snapshot
     WHERE shop_id = $1`,
    [shop.shop_id],
  );
  const minimumCreatedAt = coverageResult.rows[0]?.minimum_created_at;
  if (!minimumCreatedAt) {
    throw new Error('No collected order history defines package coverage');
  }
  const lowerDate = new Date(minimumCreatedAt);
  const lowerMonthStart = Date.UTC(
    lowerDate.getUTCFullYear(),
    lowerDate.getUTCMonth(),
    1,
  ) / 1000;
  plan = resolvePackageCollectionPlan({
    requestedMode: options.requestedMode,
    fullCursor: cursors.get('full-time-partition') ?? null,
    incrementalCursor: cursors.get('incremental-update-time') ?? null,
    historyStartEpoch: lowerMonthStart,
    nowEpochSeconds: Math.floor(Date.now() / 1000),
    lookbackSeconds: options.lookbackSeconds,
    reconcileIntervalSeconds: options.reconcileIntervalSeconds,
    indexLagSeconds: options.indexLagSeconds,
  });

  const summaries = new Array(plan.windows.length);
  let nextWindow = 0;
  async function windowWorker() {
    while (nextWindow < plan.windows.length) {
      const index = nextWindow;
      nextWindow += 1;
      summaries[index] = await collectWindow(plan.windows[index]);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(options.concurrency, plan.windows.length) },
      () => windowWorker(),
    ),
  );
  windowSummaries.push(...summaries);

  counts.distinctPackages = seenPackageIds.size;
  if (counts.distinctPackages !== counts.expectedPackages) {
    await withTransaction(async (databaseClient) => {
      await addIssue(
        databaseClient,
        plan.mode,
        'PACKAGE_TOTAL_MISMATCH',
        'error',
        {
          expected: counts.expectedPackages,
          observedDistinct: counts.distinctPackages,
        },
      );
    });
  }
  const ok =
    counts.qualityIssues === 0 &&
    counts.distinctPackages === counts.expectedPackages &&
    windowSummaries.every((window) => window.complete);
  const cursor = plan.mode === 'full'
    ? {
      mode: 'full',
      complete: ok,
      partition_field: 'create_time',
      coverage_from: plan.coverageFromEpoch,
      coverage_to: plan.coverageToEpoch,
      expected_total_count: counts.expectedPackages,
      observed_distinct_count: counts.distinctPackages,
      window_count: windowSummaries.length,
      windows: windowSummaries,
    }
    : {
      mode: 'incremental',
      complete: ok,
      partition_field: 'update_time',
      window_from: plan.windowStartEpoch,
      window_to: plan.windowEndEpoch,
      previous_watermark: plan.previousWatermarkEpoch,
      lookback_seconds: plan.lookbackSeconds,
      expected_total_count: counts.expectedPackages,
      observed_distinct_count: counts.distinctPackages,
      window_count: windowSummaries.length,
      windows: windowSummaries,
    };
  if (ok) {
    const scopeKey = plan.mode === 'full'
      ? 'full-time-partition'
      : 'incremental-update-time';
    const watermark = plan.mode === 'full'
      ? plan.coverageToEpoch
      : plan.windowEndEpoch;
    await withTransaction(async (databaseClient) => {
      await databaseClient.query(
        `INSERT INTO meta.collection_cursor
           (endpoint_key, shop_id, scope_key, cursor, watermark,
            last_success_at, last_response_sha256, consecutive_failures)
         VALUES
           ('package.search.202309', $1, $2, $3::jsonb,
            to_timestamp($4), now(), $5, 0)
         ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
           cursor = EXCLUDED.cursor,
           watermark = EXCLUDED.watermark,
           last_success_at = EXCLUDED.last_success_at,
           last_response_sha256 = EXCLUDED.last_response_sha256,
           consecutive_failures = 0,
           updated_at = now()`,
        [
          shop.shop_id,
          scopeKey,
          JSON.stringify(cursor),
          watermark,
          lastObjectSha256,
        ],
      );
    });
  }
  await finishRun({
    runId,
    status: ok ? 'succeeded' : 'partial',
    errorMessage: ok
      ? null
      : 'Package collection completed with count or quality issues',
    metadata: {
      mode: plan.mode,
      counts,
      coverageFrom: plan.coverageFromEpoch,
      coverageTo: plan.coverageToEpoch,
      windowStartEpoch: plan.windowStartEpoch,
      windowEndEpoch: plan.windowEndEpoch,
      lookbackSeconds: plan.lookbackSeconds,
      windowCount: windowSummaries.length,
      lastObjectSha256,
    },
  });
  console.log(JSON.stringify({
    ok,
    runId,
    shopId: shop.shop_id,
    mode: plan.mode,
    coverageFrom: plan.coverageFromEpoch,
    coverageTo: plan.coverageToEpoch,
    windowStartEpoch: plan.windowStartEpoch,
    windowEndEpoch: plan.windowEndEpoch,
    lookbackSeconds: plan.lookbackSeconds,
    counts,
  }));
  if (!ok) {
    process.exitCode = 1;
  }
} catch (error) {
  if (error.storedObject) {
    await registerResponseManifest(error.storedObject);
    lastObjectSha256 = error.storedObject.objectSha256;
  }
  await finishRun({
    runId,
    status: counts.packageVersionsInserted > 0 ? 'partial' : 'failed',
    errorMessage: String(error?.message || error).slice(0, 500),
    metadata: {
      requestedMode: options.requestedMode,
      resolvedMode: plan?.mode ?? null,
      counts,
      lastObjectSha256,
    },
  });
  throw error;
} finally {
  await closePool();
}
