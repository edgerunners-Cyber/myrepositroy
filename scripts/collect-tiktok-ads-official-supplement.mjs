import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { storeResponseObject } from '../lib/object-store.mjs';
import { platformRoot, projectRoot } from '../lib/runtime.mjs';
import { IDENTITY_VIDEO_PAGE_SIZE } from '../lib/tiktok-ads-cursor.mjs';
import { classifyOfficialToolRun } from '../lib/tiktok-ads-official-run.mjs';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';

const runId = crypto.randomUUID();
const repairOnly = process.argv.includes('--repair');
const fetchedAt = () => new Date().toISOString();
const toolStats = new Map();
const calls = [];
const warnings = [];
let currentRunStarted = false;

const reportIntegratedMetrics = [
  'spend',
  'impressions',
  'clicks',
  'ctr',
  'cpc',
  'cpm',
  'reach',
  'frequency',
  'result',
  'cost_per_result',
  'conversion',
  'cost_per_conversion',
  'conversion_rate',
  'real_time_conversion',
  'complete_payment',
  'cost_per_complete_payment',
  'complete_payment_rate',
  'complete_payment_roas',
  'purchase',
  'cost_per_purchase',
  'purchase_rate',
  'total_purchase_value',
  'app_install',
  'cost_per_app_install',
  'registration',
  'cost_per_registration',
  'total_landing_page_view',
  'total_pageview',
  'checkout',
  'add_billing',
  'onsite_on_web_cart',
  'cost_per_onsite_on_web_cart',
  'onsite_shopping',
  'total_onsite_shopping_value',
  'onsite_shopping_roas',
  'on_web_order',
  'total_on_web_order_value',
  'video_play_actions',
  'average_video_play',
  'video_views_p25',
  'video_views_p50',
  'video_views_p75',
  'video_views_p100',
  'engaged_view',
  'likes',
  'comments',
  'shares',
  'follows',
  'profile_visits',
  'campaign_name',
  'adgroup_name',
  'ad_name',
  'objective_type',
  'campaign_budget',
  'campaign_id',
  'adgroup_id',
];

const gmvMaxReportMetrics = [
  'cost',
  'orders',
  'cost_per_order',
  'gross_revenue',
  'roi',
  'net_cost',
  'campaign_id',
  'operation_status',
  'campaign_name',
  'schedule_type',
  'schedule_start_time',
  'schedule_end_time',
  'target_roi_budget',
  'bid_type',
  'max_delivery_budget',
  'roas_bid',
  'product_name',
  'item_group_id',
  'product_image_url',
  'product_status',
  'title',
  'item_id',
  'tt_account_name',
  'tt_account_profile_image_url',
  'tt_account_authorization_type',
  'shop_content_type',
  'creative_delivery_status',
  'product_impressions',
  'product_clicks',
  'product_click_rate',
  'ad_click_rate',
  'ad_conversion_rate',
  'ad_video_view_rate_2s',
  'ad_video_view_rate_6s',
  'ad_video_view_rate_p25',
  'ad_video_view_rate_p50',
  'ad_video_view_rate_p75',
  'ad_video_view_rate_p100',
  'identity_id',
  'all_shops_cost_per_order',
  'all_shops_orders',
  'all_shops_gross_revenue',
  'all_shops_roi',
  'live_views',
  'cost_per_live_view',
  '10_second_live_views',
  'cost_per_10_second_live_view',
  'live_follows',
  'live_name',
  'live_status',
  'live_launched_time',
  'live_duration',
];

function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

function hashJson(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(stableValue(value)))
    .digest('hex');
}

function parseTextJson(text) {
  try {
    return { parsed: JSON.parse(text), parseError: null };
  } catch (error) {
    return {
      parsed: null,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

function mcpText(result) {
  const parts = Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
    : [];
  return parts.join('\n');
}

function statsFor(toolName) {
  if (!toolStats.has(toolName)) {
    toolStats.set(toolName, {
      requestCount: 0,
      responseCount: 0,
      rowCount: 0,
      lastApiCode: null,
      lastApiMessage: null,
      lastFetchedAt: null,
      hadError: false,
      hadSuccess: false,
      hadEmpty: false,
      successCount: 0,
      errorCount: 0,
      lastOk: null,
      metadata: {},
    });
  }
  return toolStats.get(toolName);
}

function extractRows(data, names = ['list']) {
  if (Array.isArray(data)) {
    return data;
  }
  if (!data || typeof data !== 'object') {
    return [];
  }
  if (names.includes('$root')) {
    return [data];
  }
  const rows = [];
  for (const name of names) {
    if (Array.isArray(data[name])) {
      rows.push(...data[name]);
    } else if (data[name] && typeof data[name] === 'object') {
      rows.push(...Object.values(data[name]));
    }
  }
  return rows;
}

function totalPages(data) {
  const candidates = [
    data?.page_info?.total_page,
    data?.pagination?.total_page,
    data?.total_page,
    data?.total_pages,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isSafeInteger(value) && value > 0) {
      return value;
    }
  }
  return null;
}

function recordKeyFor(row) {
  const keyFields = new Set([
    'advertiser_id',
    'bc_id',
    'campaign_id',
    'smart_plus_campaign_id',
    'adgroup_id',
    'smart_plus_adgroup_id',
    'ad_id',
    'smart_plus_ad_id',
    'identity_id',
    'video_id',
    'item_id',
    'catalog_id',
    'product_id',
    'sku_id',
    'pixel_id',
    'page_id',
    'custom_conversion_id',
    'store_id',
    'session_id',
    'transaction_id',
    'invoice_id',
    'account_id',
    'id',
    'stat_time_day',
    'stat_time_hour',
    'date',
    'identity_type',
  ]);
  const parts = [];

  function walk(value, prefix = '', depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) {
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (
        keyFields.has(key) &&
        child !== null &&
        child !== undefined &&
        typeof child !== 'object'
      ) {
        parts.push(`${nextPrefix}:${String(child)}`);
      } else if (child && typeof child === 'object') {
        walk(child, nextPrefix, depth + 1);
      }
    }
  }

  walk(row);
  if (parts.length > 0) {
    return parts.join('|');
  }
  return `sha256:${hashJson(row)}`;
}

async function indexRows({ toolName, recordType, rows, storedObject }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }
  const uniqueRows = new Map();
  for (const row of rows) {
    const recordKey = recordKeyFor(row);
    const recordHash = hashJson(row);
    uniqueRows.set(`${recordKey}|${recordHash}`, {
      recordKey,
      recordHash,
      row,
    });
  }
  const values = [...uniqueRows.values()];
  let inserted = 0;
  for (let offset = 0; offset < values.length; offset += 100) {
    const batch = values.slice(offset, offset + 100);
    const placeholders = [];
    const parameters = [];
    for (const item of batch) {
      const start = parameters.length + 1;
      placeholders.push(
        `($${start}::uuid, $${start + 1}, $${start + 2}, $${start + 3}, ` +
          `$${start + 4}, $${start + 5}, $${start + 6}::timestamptz, ` +
          `$${start + 7}::jsonb)`,
      );
      parameters.push(
        runId,
        toolName,
        recordType,
        item.recordKey,
        item.recordHash,
        storedObject.objectSha256,
        storedObject.fetchedAtUtc,
        JSON.stringify(item.row),
      );
    }
    const result = await withTransaction(async (client) =>
      client.query(
        `INSERT INTO ads.official_record_version
           (run_id, tool_name, record_type, record_key, record_hash,
            source_object_sha256, fetched_at, payload)
         VALUES ${placeholders.join(', ')}
         ON CONFLICT DO NOTHING`,
        parameters,
      ),
    );
    inserted += result.rowCount ?? 0;
  }
  statsFor(toolName).rowCount += rows.length;
  return inserted;
}

async function callAndStore({
  client,
  toolName,
  args = {},
  recordType = toolName,
  rowNames = null,
}) {
  assertReadOnlyTool(toolName);
  const stats = statsFor(toolName);
  stats.requestCount += 1;
  const startedAt = Date.now();
  let result;
  try {
    result = await client.callTool(toolName, args);
  } catch (error) {
    stats.hadError = true;
    stats.errorCount += 1;
    stats.lastOk = false;
    const errorMessage = error instanceof Error ? error.message : String(error);
    stats.lastApiMessage = errorMessage;
    calls.push({ toolName, ok: false, error: errorMessage });
    return { ok: false, error: errorMessage, parsed: null, data: null };
  }

  const text = mcpText(result);
  const bytes = Buffer.from(text, 'utf8');
  const { parsed, parseError } = parseTextJson(text);
  const apiCode = parsed && Object.hasOwn(parsed, 'code') ? parsed.code : null;
  const apiMessage =
    parsed && typeof parsed.message === 'string' ? parsed.message : null;
  const requestId =
    parsed && typeof parsed.request_id === 'string' ? parsed.request_id : null;
  const mcpFetchedAt = fetchedAt();
  const storedObject = storeResponseObject({
    bytes,
    endpoint: `mcp://tiktok_ads/${toolName}`,
    method: 'GET',
    query: args,
    body: null,
    httpStatus: 200,
    apiCode,
    apiMessage,
    requestId,
    fetchedAtUtc: mcpFetchedAt,
    durationMs: Date.now() - startedAt,
    attempt: 1,
    runId,
    region: null,
    shopId: null,
    source: `tiktok_ads_official_mcp:${toolName}`,
  });
  await registerResponseManifest(storedObject);
  const ok = parsed !== null && parseError === null && apiCode === 0;
  stats.responseCount += 1;
  stats.lastApiCode = apiCode;
  stats.lastApiMessage = apiMessage;
  stats.lastFetchedAt = mcpFetchedAt;
  stats.hadSuccess ||= ok;
  stats.hadError ||= !ok;
  stats.successCount += ok ? 1 : 0;
  stats.errorCount += ok ? 0 : 1;
  stats.lastOk = ok;
  if (!ok && parseError) {
    stats.metadata.lastParseError = parseError;
  }
  calls.push({
    toolName,
    ok,
    code: apiCode,
    message: apiMessage,
    requestId,
  });
  let rows = [];
  if (ok && Array.isArray(rowNames)) {
    rows = extractRows(parsed?.data ?? null, rowNames);
    if (rows.length === 0) {
      stats.hadEmpty = true;
    } else {
      await indexRows({
        toolName,
        recordType,
        rows,
        storedObject,
      });
    }
  }
  return {
    ok,
    parsed,
    data: parsed?.data ?? null,
    storedObject,
    rows,
  };
}

async function callRows({
  client,
  toolName,
  args,
  recordType = toolName,
  rowNames = ['list'],
}) {
  return callAndStore({
    client,
    toolName,
    args,
    recordType,
    rowNames,
  });
}

async function paginate({
  client,
  toolName,
  baseArgs,
  pageSize,
  recordType = toolName,
  rowNames = ['list'],
  maxPages = 200,
}) {
  const allRows = [];
  let pagesFetched = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const args = { ...baseArgs, page };
    if (pageSize) {
      args.page_size = pageSize;
    }
    const response = await callRows({
      client,
      toolName,
      args,
      recordType,
      rowNames,
    });
    pagesFetched += 1;
    if (!response.ok) {
      return { ok: false, rows: allRows, pagesFetched };
    }
    allRows.push(...response.rows);
    const total = totalPages(response.data);
    if (
      response.rows.length === 0 ||
      (total !== null && page >= total) ||
      (total === null && pageSize && response.rows.length < pageSize)
    ) {
      return { ok: true, rows: allRows, pagesFetched };
    }
  }
  warnings.push(`${toolName} reached maxPages=${maxPages}`);
  return { ok: true, rows: allRows, pagesFetched, truncated: true };
}

async function cursorPaginate({
  client,
  toolName,
  baseArgs,
  rowNames,
  count = 100,
  maxPages = 1000,
}) {
  const allRows = [];
  let cursor = null;
  const seenCursors = new Set();
  for (let page = 0; page < maxPages; page += 1) {
    const args = { ...baseArgs, count };
    if (cursor) {
      args.cursor = String(cursor);
    }
    const response = await callRows({
      client,
      toolName,
      args,
      rowNames,
    });
    if (!response.ok) {
      return { ok: false, rows: allRows };
    }
    allRows.push(...response.rows);
    const nextCursor =
      response.data?.cursor ??
      response.data?.page_info?.cursor ??
      response.data?.next_cursor ??
      null;
    const hasMore =
      response.data?.has_more === true ||
      response.data?.page_info?.has_more === true;
    if (
      !nextCursor ||
      !hasMore ||
      response.rows.length === 0 ||
      seenCursors.has(String(nextCursor))
    ) {
      return { ok: true, rows: allRows };
    }
    seenCursors.add(String(nextCursor));
    cursor = String(nextCursor);
  }
  warnings.push(`${toolName} reached cursor maxPages=${maxPages}`);
  return { ok: true, rows: allRows, truncated: true };
}

function shiftDate(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateInTimeZone(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const values = Object.fromEntries(
      parts.map((part) => [part.type, part.value]),
    );
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return null;
  }
}

function accountStartDate(account, timeZone) {
  const numeric = Number(account?.create_time);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const milliseconds = numeric > 10_000_000_000 ? numeric : numeric * 1000;
  return dateInTimeZone(new Date(milliseconds), timeZone);
}

function dateWindows(startDate, endDate, maximumDays) {
  const windows = [];
  let start = startDate;
  while (start <= endDate && windows.length < 1000) {
    const candidateEnd = shiftDate(start, maximumDays - 1);
    const end = candidateEnd > endDate ? endDate : candidateEnd;
    windows.push({ start, end });
    start = shiftDate(end, 1);
  }
  return windows;
}

function batch(values, size) {
  const result = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

function scalarId(row, ...keys) {
  for (const key of keys) {
    if (
      row &&
      row[key] !== null &&
      row[key] !== undefined &&
      typeof row[key] !== 'object'
    ) {
      return String(row[key]);
    }
  }
  return null;
}

function reportFilters(includeDeleted) {
  if (!includeDeleted) {
    return undefined;
  }
  return ['campaign_status', 'adgroup_status', 'ad_status'].map((field) => ({
    field_name: field,
    filter_type: 'IN',
    filter_value: '["STATUS_ALL"]',
  }));
}

async function collectIntegratedReport({
  client,
  advertiserId,
  timeZone,
  accountStart,
  today,
}) {
  const windows = dateWindows(accountStart, today, 30);
  for (const window of windows) {
    const baseArgs = {
      advertiser_id: advertiserId,
      report_type: 'BASIC',
      data_level: 'AUCTION_AD',
      dimensions: ['ad_id', 'stat_time_day'],
      metrics: reportIntegratedMetrics,
      start_date: window.start,
      end_date: window.end,
    };
    let result = await paginate({
      client,
      toolName: 'report_integrated_get',
      baseArgs,
      pageSize: 1000,
      maxPages: 200,
    });
    if (!result.ok) {
      return;
    }
  }
  const lifetimeBaseArgs = {
    advertiser_id: advertiserId,
    report_type: 'BASIC',
    data_level: 'AUCTION_AD',
    dimensions: ['ad_id'],
    metrics: reportIntegratedMetrics,
    query_lifetime: true,
  };
  let lifetimeResult = await paginate({
    client,
    toolName: 'report_integrated_get',
    baseArgs: lifetimeBaseArgs,
    pageSize: 1000,
    maxPages: 200,
  });
  if (!lifetimeResult.ok) {
    warnings.push(
      `report_integrated_get lifetime failed for advertiser ${advertiserId}`,
    );
  }
  if (!timeZone || !accountStart) {
    warnings.push(`report window used fallback for advertiser ${advertiserId}`);
  }
}

async function collectGmvMaxReport({
  client,
  advertiserId,
  storeId,
  promotionType,
  accountStart,
  today,
}) {
  for (const window of dateWindows(accountStart, today, 30)) {
    const baseArgs = {
      advertiser_id: advertiserId,
      store_ids: [storeId],
      dimensions: ['campaign_id', 'stat_time_day'],
      metrics: gmvMaxReportMetrics,
      start_date: window.start,
      end_date: window.end,
      filtering: { gmv_max_promotion_types: [promotionType] },
    };
    let result = await paginate({
      client,
      toolName: 'gmv_max_report_get',
      baseArgs: {
        ...baseArgs,
        metrics: [
          'cost',
          'orders',
          'cost_per_order',
          'gross_revenue',
          'roi',
          'net_cost',
        ],
      },
      pageSize: 1000,
      maxPages: 200,
    });
    if (!result.ok) {
      warnings.push(
        `gmv_max_report_get core metrics failed for ${promotionType} ${window.start}..${window.end}`,
      );
    }
  }
}

async function collectCreativeReport({
  client,
  advertiserId,
  accountStart,
  today,
}) {
  for (const window of dateWindows(accountStart, today, 365)) {
    const result = await paginate({
      client,
      toolName: 'creative_report_get',
      baseArgs: {
        advertiser_id: advertiserId,
        report_type: 'VIDEO_INSIGHT',
        lifetime: false,
        start_date: window.start,
        end_date: window.end,
        material_type: 'VIDEO',
        info_fields: [
          'material_id',
          'video_id',
          'image_id',
          'source',
          'country_code',
          'placement',
          'num_ads',
          'total_active_days',
          'related_ad_ids',
          'adgroup_number',
          'related_adgroup_ids',
        ],
        metrics_fields: [
          'spend',
          'impressions',
          'clicks',
          'ctr',
          'cpc',
          'cpm',
          'conversion',
          'cost_per_conversion',
          'conversion_rate',
          'real_time_conversion',
          'real_time_cost_per_conversion',
          'real_time_conversion_rate',
          'video_play_actions',
          'video_watched_2s',
          'video_watched_6s',
          'average_video_play',
          'video_views_p25',
          'video_views_p50',
          'video_views_p75',
          'video_views_p100',
          'app_install',
          'cost_per_app_install',
          'registration',
          'cost_per_registration',
          'purchase',
          'cost_per_purchase',
        ],
      },
      pageSize: 1000,
      rowNames: ['list'],
      maxPages: 200,
    });
    if (!result.ok) {
      return;
    }
  }
}

function parseStoredResponse(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

async function reindexStoredOfficialRecords() {
  const sourceRun = await withTransaction(async (client) =>
    client.query(
      `SELECT run_id
       FROM meta.ingestion_run
       WHERE command = 'node scripts/collect-tiktok-ads-official-supplement.mjs'
         AND run_id <> $1::uuid
       ORDER BY started_at DESC
       LIMIT 1`,
      [runId],
    ),
  );
  const sourceRunId = sourceRun.rows[0]?.run_id ?? null;
  if (!sourceRunId) {
    warnings.push('No prior supplement run found for offline reindex');
    return { sourceRunId: null, matchedResponses: 0, rows: 0, inserted: 0 };
  }
  const configs = new Map([
    ['mcp://tiktok_ads/ad_review_info_get', ['ad_review_map']],
    [
      'mcp://tiktok_ads/adgroup_review_info_get',
      ['ad_group_review_map', 'ad_review_map'],
    ],
    ['mcp://tiktok_ads/campaign_gmv_max_info_get', ['$root']],
    ['mcp://tiktok_ads/campaign_gmv_max_session_list_get', ['session_list', 'list']],
    ['mcp://tiktok_ads/gmv_max_video_get', ['item_list']],
    ['mcp://tiktok_ads/store_list_get', ['stores']],
    ['mcp://tiktok_ads/bc_balance_get', ['$root']],
    ['mcp://tiktok_ads/advertiser_balance_get', ['advertiser_account_list']],
    ['mcp://tiktok_ads/bc_account_cost_get', ['cost_list']],
  ]);
  const responses = await withTransaction(async (client) =>
    client.query(
      `SELECT r.endpoint, r.api_code, r.object_sha256, r.fetched_at,
              s.object_rel_path
       FROM meta.api_response r
       JOIN meta.source_object s ON s.sha256 = r.object_sha256
       WHERE r.run_id = $1::uuid
       ORDER BY r.endpoint, r.fetched_at`,
      [sourceRunId],
    ),
  );
  let matchedResponses = 0;
  let totalRows = 0;
  let inserted = 0;
  for (const response of responses.rows) {
    const rowNames = configs.get(response.endpoint);
    if (!rowNames || String(response.api_code) !== '0') {
      continue;
    }
    matchedResponses += 1;
    const parsed = parseStoredResponse(
      fs.readFileSync(path.join(platformRoot, response.object_rel_path)),
    );
    if (!parsed) {
      continue;
    }
    const rows = extractRows(parsed.data ?? null, rowNames);
    if (rows.length === 0) {
      continue;
    }
    const toolName = response.endpoint.replace('mcp://tiktok_ads/', '');
    totalRows += rows.length;
    inserted += await indexRows({
      toolName,
      recordType: toolName,
      rows,
      storedObject: {
        objectSha256: response.object_sha256,
        fetchedAtUtc: response.fetched_at.toISOString(),
      },
    });
  }
  return { sourceRunId, matchedResponses, rows: totalRows, inserted };
}

async function finalizeToolRuns() {
  for (const [toolName, stats] of toolStats.entries()) {
    const status = classifyOfficialToolRun(stats);
    const metadata = {
      ...stats.metadata,
      requestOutcomes: {
        successCount: stats.successCount,
        errorCount: stats.errorCount,
        lastOk: stats.lastOk,
        recoveredRejectedResponses:
          stats.hadSuccess && stats.errorCount > 0 && stats.lastOk === true,
      },
    };
    await withTransaction(async (client) =>
      client.query(
        `INSERT INTO ads.official_tool_run
           (run_id, tool_name, status, request_count, response_count, row_count,
            last_api_code, last_api_message, latest_fetched_at, metadata)
         VALUES
           ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::jsonb)
         ON CONFLICT (run_id, tool_name) DO UPDATE
         SET status = EXCLUDED.status,
             request_count = EXCLUDED.request_count,
             response_count = EXCLUDED.response_count,
             row_count = EXCLUDED.row_count,
             last_api_code = EXCLUDED.last_api_code,
             last_api_message = EXCLUDED.last_api_message,
             latest_fetched_at = EXCLUDED.latest_fetched_at,
             metadata = EXCLUDED.metadata`,
        [
          runId,
          toolName,
          status,
          stats.requestCount,
          stats.responseCount,
          stats.rowCount,
          stats.lastApiCode,
          stats.lastApiMessage,
          stats.lastFetchedAt,
          JSON.stringify(metadata),
        ],
      ),
    );
  }
}

async function runCollection() {
  await startRun({
    runId,
    region: 'ZZ',
    command: 'node scripts/collect-tiktok-ads-official-supplement.mjs',
    metadata: {
      mode: 'official_read_only_mcp_supplement',
      write_operations_allowed: false,
    },
  });
  currentRunStarted = true;

  const summary = {
    runId,
    startedAt: fetchedAt(),
    finishedAt: null,
    account: null,
    counts: {},
    errors: [],
    warnings,
  };

  await withTikTokAdsMcp(async (client) => {
    const authResponse = await callRows({
      client,
      toolName: 'auth_advertiser_get',
      args: {},
    });
    const advertiserIds = authResponse.rows
      .map((row) => scalarId(row, 'advertiser_id'))
      .filter(Boolean);
    if (advertiserIds.length === 0) {
      throw new Error('auth_advertiser_get returned no advertiser accounts');
    }
    const accountResponse = await callRows({
      client,
      toolName: 'advertiser_info_get',
      args: { advertiser_ids: advertiserIds },
    });
    const accounts = accountResponse.rows;
    const accountById = new Map(
      accounts.map((account) => [
        scalarId(account, 'advertiser_id'),
        account,
      ]),
    );
    const firstAccount = accounts[0] ?? {};
    const firstTimeZone =
      typeof firstAccount.timezone === 'string' ? firstAccount.timezone : null;
    const firstCountry =
      typeof firstAccount.country === 'string'
        ? firstAccount.country.toUpperCase()
        : null;
    if (firstCountry && /^[A-Z]{2}$/.test(firstCountry)) {
      await withTransaction(async (transaction) =>
        transaction.query(
          'UPDATE meta.ingestion_run SET region = $2 WHERE run_id = $1::uuid',
          [runId, firstCountry],
        ),
      );
    }
    summary.account = {
      advertiser_id: scalarId(firstAccount, 'advertiser_id'),
      name: firstAccount.name ?? null,
      currency: firstAccount.currency ?? null,
      timezone: firstAccount.timezone ?? null,
      country: firstAccount.country ?? null,
      status: firstAccount.status ?? null,
    };

    const bcResult = await paginate({
      client,
      toolName: 'bc_get',
      baseArgs: {},
      pageSize: 50,
      rowNames: ['list', 'bc_list'],
    });
    const businessCenters = bcResult.rows.map((row) => row.bc_info ?? row);
    const bcById = new Map(
      businessCenters
        .map((row) => [scalarId(row, 'bc_id'), row])
        .filter(([id]) => Boolean(id)),
    );

    const identityByAdvertiser = new Map();
    for (const advertiserId of advertiserIds) {
      const identityResult = await paginate({
        client,
        toolName: 'identity_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 100,
        rowNames: ['identity_list', 'list'],
      });
      identityByAdvertiser.set(advertiserId, identityResult.rows);
      for (const identity of identityResult.rows) {
        const authorizedBcId = scalarId(identity, 'identity_authorized_bc_id');
        if (authorizedBcId && !bcById.has(authorizedBcId)) {
          bcById.set(authorizedBcId, { bc_id: authorizedBcId });
        }
      }
    }
    for (const bcId of bcById.keys()) {
      const detail = await callRows({
        client,
        toolName: 'bc_get',
        args: { bc_id: bcId, page_size: 50 },
        rowNames: ['list', 'bc_list'],
      });
      for (const row of detail.rows) {
        const center = row.bc_info ?? row;
        const id = scalarId(center, 'bc_id');
        if (id) {
          bcById.set(id, center);
        }
      }
    }

    const retryIdentityId = '5eddbd96-be74-5c3b-9721-21aa4682a65e';
    const retryIdentityType = 'BC_AUTH_TT';
    const retryAuthorizedBcId = '7296330014092607489';
    for (const advertiserId of advertiserIds) {
      await cursorPaginate({
        client,
        toolName: 'identity_video_get',
        baseArgs: {
          advertiser_id: advertiserId,
          identity_id: retryIdentityId,
          identity_type: retryIdentityType,
          identity_authorized_bc_id: retryAuthorizedBcId,
        },
        rowNames: ['video_list', 'list'],
        count: IDENTITY_VIDEO_PAGE_SIZE,
      });
    }

    const normalCampaignsByAdvertiser = new Map();
    const normalAdgroupsByAdvertiser = new Map();
    const normalAdsByAdvertiser = new Map();
    const allPageAssets = [];

    for (const advertiserId of advertiserIds) {
      let campaignResult = await paginate({
        client,
        toolName: 'campaign_get',
        baseArgs: {
          advertiser_id: advertiserId,
          filtering: { primary_status: 'STATUS_ALL' },
        },
        pageSize: 1000,
        rowNames: ['list'],
      });
      if (!campaignResult.ok) {
        warnings.push(`campaign_get default-status fallback for ${advertiserId}`);
        campaignResult = await paginate({
          client,
          toolName: 'campaign_get',
          baseArgs: { advertiser_id: advertiserId },
          pageSize: 1000,
          rowNames: ['list'],
        });
      }
      normalCampaignsByAdvertiser.set(advertiserId, campaignResult.rows);

      let adgroupResult = await paginate({
        client,
        toolName: 'adgroup_get',
        baseArgs: {
          advertiser_id: advertiserId,
          filtering: { primary_status: 'STATUS_ALL' },
        },
        pageSize: 1000,
        rowNames: ['list'],
      });
      if (!adgroupResult.ok) {
        warnings.push(`adgroup_get default-status fallback for ${advertiserId}`);
        adgroupResult = await paginate({
          client,
          toolName: 'adgroup_get',
          baseArgs: { advertiser_id: advertiserId },
          pageSize: 1000,
          rowNames: ['list'],
        });
      }
      normalAdgroupsByAdvertiser.set(advertiserId, adgroupResult.rows);

      let adResult = await paginate({
        client,
        toolName: 'ad_get',
        baseArgs: {
          advertiser_id: advertiserId,
          filtering: { primary_status: 'STATUS_ALL' },
        },
        pageSize: 1000,
        rowNames: ['list'],
      });
      if (!adResult.ok) {
        warnings.push(`ad_get default-status fallback for ${advertiserId}`);
        adResult = await paginate({
          client,
          toolName: 'ad_get',
          baseArgs: { advertiser_id: advertiserId },
          pageSize: 1000,
          rowNames: ['list'],
        });
      }
      normalAdsByAdvertiser.set(advertiserId, adResult.rows);

      const adgroupIds = adgroupResult.rows
        .map((row) => scalarId(row, 'adgroup_id'))
        .filter(Boolean);
      for (const ids of batch(adgroupIds, 20)) {
        await callAndStore({
          client,
          toolName: 'adgroup_review_info_get',
          args: { advertiser_id: advertiserId, adgroup_ids: ids },
          rowNames: ['ad_group_review_map', 'ad_review_map'],
        });
      }

      const adIds = adResult.rows
        .map((row) => scalarId(row, 'ad_id'))
        .filter(Boolean);
      for (const ids of batch(adIds, 100)) {
        await callAndStore({
          client,
          toolName: 'ad_review_info_get',
          args: { advertiser_id: advertiserId, ad_ids: ids },
          rowNames: ['ad_review_map'],
        });
        await callRows({
          client,
          toolName: 'report_video_performance_get',
          args: {
            advertiser_id: advertiserId,
            filtering: { ad_ids: ids },
            page_size: 500,
          },
          rowNames: ['list', 'video_performance_list'],
        });
      }

      const account = accountById.get(advertiserId) ?? {};
      const timeZone =
        typeof account.timezone === 'string' ? account.timezone : firstTimeZone;
      const today = timeZone
        ? dateInTimeZone(new Date(), timeZone)
        : new Date().toISOString().slice(0, 10);
      const accountStart = timeZone
        ? accountStartDate(account, timeZone)
        : null;
      await collectIntegratedReport({
        client,
        advertiserId,
        timeZone,
        accountStart: accountStart ?? shiftDate(today, -364),
        today,
      });

      await collectCreativeReport({
        client,
        advertiserId,
        accountStart: accountStart ?? shiftDate(today, -364),
        today,
      });

      const pageResult = await paginate({
        client,
        toolName: 'page_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 100,
        rowNames: ['list', 'page_list'],
      });
      allPageAssets.push(...pageResult.rows);

      const storeListResult = await callRows({
        client,
        toolName: 'store_list_get',
        args: { advertiser_id: advertiserId },
        rowNames: ['stores'],
      });
      const gmvStoreResult = await callRows({
        client,
        toolName: 'gmv_max_store_list_get',
        args: { advertiser_id: advertiserId },
        rowNames: ['store_list', 'list'],
      });
      const stores = gmvStoreResult.rows.length > 0
        ? gmvStoreResult.rows
        : storeListResult.rows;

      for (const store of stores) {
        const storeId = scalarId(store, 'store_id', 'shop_id');
        if (!storeId || store.is_gmv_max_available !== true) {
          continue;
        }
        const authorizedBcId = scalarId(store, 'store_authorized_bc_id');
        if (!authorizedBcId) {
          warnings.push(`GMV Max store ${storeId} has no store_authorized_bc_id`);
          continue;
        }
        const gmvIdentityResult = await callRows({
          client,
          toolName: 'gmv_max_identity_get',
          args: {
            advertiser_id: advertiserId,
            store_id: storeId,
            store_authorized_bc_id: authorizedBcId,
          },
          rowNames: ['identity_list', 'list'],
        });
        const availableIdentities = gmvIdentityResult.rows.filter(
          (identity) => identity.product_gmv_max_available === true,
        );
        for (const identityBatch of batch(availableIdentities, 20)) {
          const identityList = identityBatch
            .map((identity) => {
              const identityType = scalarId(identity, 'identity_type');
              const identityId = scalarId(identity, 'identity_id');
              if (!identityType || !identityId) {
                return null;
              }
              const item = { identity_id: identityId, identity_type: identityType };
              const identityAuthorizedBcId = scalarId(
                identity,
                'identity_authorized_bc_id',
              );
              const identityAuthorizedShopId = scalarId(
                identity,
                'identity_authorized_shop_id',
              );
              if (identityAuthorizedBcId) {
                item.identity_authorized_bc_id = identityAuthorizedBcId;
              }
              if (identityAuthorizedShopId) {
                item.identity_authorized_shop_id = identityAuthorizedShopId;
              }
              if (identityType === 'TTS_TT') {
                item.store_id = storeId;
              }
              return item;
            })
            .filter(Boolean);
          if (identityList.length === 0) {
            continue;
          }
          await paginate({
            client,
            toolName: 'gmv_max_video_get',
            baseArgs: {
              advertiser_id: advertiserId,
              store_id: storeId,
              store_authorized_bc_id: authorizedBcId,
              need_auth_code_video: true,
              identity_list: identityList,
            },
            pageSize: 50,
            rowNames: ['item_list'],
            maxPages: 1000,
          });
        }

        for (const promotionType of ['PRODUCT_GMV_MAX', 'LIVE_GMV_MAX']) {
          try {
            await collectGmvMaxReport({
              client,
              advertiserId,
              storeId,
              promotionType:
                promotionType === 'PRODUCT_GMV_MAX' ? 'PRODUCT' : 'LIVE',
              accountStart: accountStart ?? shiftDate(today, -364),
              today,
            });
          } catch (error) {
            warnings.push(
              `GMV Max report failed for ${promotionType}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }

      const gmvCampaigns = [];
      for (const promotionType of ['PRODUCT_GMV_MAX', 'LIVE_GMV_MAX']) {
        const result = await paginate({
          client,
          toolName: 'gmv_max_campaign_get',
          baseArgs: {
            advertiser_id: advertiserId,
            filtering: { gmv_max_promotion_types: [promotionType] },
          },
          pageSize: 100,
          rowNames: ['list'],
        });
        gmvCampaigns.push(
          ...result.rows.map((row) => ({ ...row, gmvMaxPromotionType: promotionType })),
        );
      }
      for (const campaign of gmvCampaigns) {
        const campaignId = scalarId(campaign, 'campaign_id');
        if (!campaignId) {
          continue;
        }
        await callAndStore({
          client,
          toolName: 'campaign_gmv_max_info_get',
          args: { advertiser_id: advertiserId, campaign_id: campaignId },
          rowNames: ['$root'],
        });
        if (campaign.gmvMaxPromotionType !== 'PRODUCT_GMV_MAX') {
          continue;
        }
        const sessionList = await callRows({
          client,
          toolName: 'campaign_gmv_max_session_list_get',
          args: { advertiser_id: advertiserId, campaign_id: campaignId },
          rowNames: ['session_list', 'list'],
        });
        const sessionIds = sessionList.rows
          .map((row) => scalarId(row, 'session_id'))
          .filter(Boolean);
        for (const ids of batch(sessionIds, 20)) {
          await callAndStore({
            client,
            toolName: 'campaign_gmv_max_session_get',
            args: { advertiser_id: advertiserId, session_ids: ids },
            rowNames: ['session_list', 'list'],
          });
        }
      }
    }

    const assetTypes = [
      'TIKTOK_SHOP',
      'ADVERTISER',
      'CATALOG',
      'PIXEL',
      'LEAD',
      'TT_ACCOUNT',
      'MANAGED_BUSINESS_ACCOUNT',
    ];
    for (const [bcId, center] of bcById.entries()) {
      for (const assetType of assetTypes) {
        const assetResult = await paginate({
          client,
          toolName: 'bc_asset_get',
          baseArgs: { bc_id: bcId, asset_type: assetType },
          pageSize: 50,
          rowNames: ['list'],
        });
        if (
          assetType !== 'TT_ACCOUNT' &&
          assetType !== 'MANAGED_BUSINESS_ACCOUNT'
        ) {
          continue;
        }
        const assetIds = assetResult.rows
          .map((row) => scalarId(row, 'asset_id', 'id'))
          .filter(Boolean);
        for (const assetId of assetIds) {
          await paginate({
            client,
            toolName: 'bc_asset_advertiser_assigned_get',
            baseArgs: {
              bc_id: bcId,
              asset_id: assetId,
              asset_type: assetType,
            },
            pageSize: 50,
            rowNames: ['list'],
          });
        }
      }

      await callAndStore({
        client,
        toolName: 'bc_balance_get',
        args: { bc_id: bcId },
        rowNames: ['$root'],
      });
      await paginate({
        client,
        toolName: 'advertiser_balance_get',
        baseArgs: { bc_id: bcId },
        pageSize: 50,
        rowNames: ['advertiser_account_list'],
      });

      for (const invoiceType of ['RECON', 'CREDIT', 'AUTO_PAY']) {
        await paginate({
          client,
          toolName: 'bc_invoice_get',
          baseArgs: { bc_id: bcId, invoice_types: [invoiceType] },
          pageSize: 50,
          rowNames: ['list'],
        });
      }

      const timeZone =
        typeof center.timezone === 'string' ? center.timezone : firstTimeZone;
      const today = timeZone
        ? dateInTimeZone(new Date(), timeZone)
        : new Date().toISOString().slice(0, 10);
      const startDate =
        accountStartDate(firstAccount, firstTimeZone ?? timeZone) ??
        shiftDate(today, -364);
      for (const window of dateWindows(startDate, today, 365)) {
        await paginate({
          client,
          toolName: 'bc_account_cost_get',
          baseArgs: {
            bc_id: bcId,
            filtering: { start_date: window.start, end_date: window.end },
          },
          pageSize: 50,
          rowNames: ['list'],
        });
        await paginate({
          client,
          toolName: 'bc_transaction_get',
          baseArgs: {
            bc_id: bcId,
            start_date: window.start,
            end_date: window.end,
          },
          pageSize: 50,
          rowNames: ['list', 'transaction_list'],
        });
        for (const transactionLevel of [
          'ADVERTISER',
          'BC',
          'PAYMENT_PORTFOLIO',
        ]) {
          await paginate({
            client,
            toolName: 'bc_account_transaction_get',
            baseArgs: {
              bc_id: bcId,
              transaction_level: transactionLevel,
              filtering: {
                start_time: `${window.start} 00:00:00`,
                end_time: `${window.end} 23:59:59`,
              },
            },
            pageSize: 50,
            rowNames: ['list'],
          });
        }
        for (const transferType of [
          'TRANS_TYPE_TRANSFER',
          'TRANS_TYPE_TAX',
          'TRANS_TYPE_COST',
          'TRANS_TYPE_PAYMENT',
        ]) {
          await paginate({
            client,
            toolName: 'advertiser_transaction_get',
            baseArgs: {
              bc_id: bcId,
              filtering: {
                start_date: window.start,
                end_date: window.end,
                transfer_type: transferType,
              },
            },
            pageSize: 50,
            rowNames: ['list'],
          });
        }
      }
    }

    summary.counts = {
      advertisers: advertiserIds.length,
      businessCenters: bcById.size,
      identities: [...identityByAdvertiser.values()].reduce(
        (sum, rows) => sum + rows.length,
        0,
      ),
      campaigns: [...normalCampaignsByAdvertiser.values()].reduce(
        (sum, rows) => sum + rows.length,
        0,
      ),
      adgroups: [...normalAdgroupsByAdvertiser.values()].reduce(
        (sum, rows) => sum + rows.length,
        0,
      ),
      ads: [...normalAdsByAdvertiser.values()].reduce(
        (sum, rows) => sum + rows.length,
        0,
      ),
      pages: allPageAssets.length,
    };
  });

  await finalizeToolRuns();
  summary.finishedAt = fetchedAt();
  summary.errors = calls
    .filter((call) => !call.ok)
    .map((call) => ({
      toolName: call.toolName,
      code: call.code ?? null,
      message: call.message ?? call.error ?? null,
    }));
  summary.toolCounts = Object.fromEntries(
    [...toolStats.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([toolName, stats]) => [
        toolName,
        {
          requests: stats.requestCount,
          responses: stats.responseCount,
          rows: stats.rowCount,
          error: stats.hadError,
        },
      ]),
  );

  await finishRun({
    runId,
    status: summary.errors.length > 0 ? 'partial' : 'succeeded',
    metadata: {
      account: summary.account,
      counts: summary.counts,
      warningCount: warnings.length,
      errorCount: summary.errors.length,
      mode: 'official_read_only_mcp_supplement',
    },
  });
  const reportPath = path.join(
    projectRoot,
    'reports',
    `tiktok-ads-official-supplement-${runId}.json`,
  );
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(
    reportPath,
    `${JSON.stringify(summary, null, 2)}\n`,
    { encoding: 'utf8', flag: 'wx' },
  );
  return { summary, reportPath };
}

try {
  const result = await runCollection();
  process.stdout.write(
    `${JSON.stringify({
      ok: result.summary.errors.length === 0,
      runId: result.summary.runId,
      report: path.relative(projectRoot, result.reportPath).replaceAll('\\', '/'),
      account: result.summary.account,
      counts: result.summary.counts,
      errors: result.summary.errors,
      warnings: result.summary.warnings,
    })}\n`,
  );
} catch (error) {
  if (currentRunStarted) {
    try {
      await finishRun({
        runId,
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
        metadata: { failureStage: 'collector' },
      });
    } catch {
      // The primary collection error is emitted below.
    }
  }
  process.stderr.write(
    `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
