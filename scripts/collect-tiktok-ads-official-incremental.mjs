import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { storeResponseObject } from '../lib/object-store.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  buildIncrementalPlan,
  shouldAdvanceSuccessWatermark,
} from '../lib/tiktok-ads-incremental-plan.mjs';
import { classifyOfficialToolRun } from '../lib/tiktok-ads-official-run.mjs';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';
import {
  IDENTITY_VIDEO_PAGE_SIZE,
  classifyIncrementalCollectionOutcome,
  classifyOfficialCursorFailure,
  paginateOfficialCursor,
  parseOfficialMcpText,
  retryDelayMs,
} from '../lib/tiktok-ads-cursor.mjs';
import {
  SG_ADS_ACCOUNT_TIME_ZONE,
  SG_ADS_ADVERTISER_ID,
} from '../lib/tiktok-ads-target.mjs';

const ADVERTISER_ID = SG_ADS_ADVERTISER_ID;
const ACCOUNT_TIME_ZONE = SG_ADS_ACCOUNT_TIME_ZONE;
const DEFAULT_MAX_PAGES = 200;
const IDENTITY_MAX_PAGES = 500;
const IDENTITY_ITEM_TYPES = ['VIDEO', 'CAROUSEL'];
const baseCommand =
  'node scripts/collect-tiktok-ads-official-incremental.mjs';
const runId = crypto.randomUUID();

const integratedMetrics = [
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

const gmvMaxCoreMetrics = [
  'cost',
  'orders',
  'cost_per_order',
  'gross_revenue',
  'roi',
  'net_cost',
];

const creativeInfoFields = [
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
];

// These are the 18 metrics accepted by the official endpoint in the latest
// successful account-wide reconciliation. Keep rejected metrics out.
const creativeMetrics = [
  'spend',
  'impressions',
  'clicks',
  'ctr',
  'cpc',
  'cpm',
  'conversion',
  'cost_per_conversion',
  'real_time_conversion',
  'real_time_cost_per_conversion',
  'video_play_actions',
  'video_watched_2s',
  'video_watched_6s',
  'average_video_play',
  'video_views_p25',
  'video_views_p50',
  'video_views_p75',
  'video_views_p100',
];

const argv = process.argv.slice(2);
const argSet = new Set(argv);
const planOnly = argSet.has('--plan');
const forceReconcile = argSet.has('--force-reconcile');
const forceIdentity = argSet.has('--force');
const profileArg = argv.find((argument) => argument.startsWith('--profile='));
const profile = profileArg?.slice('--profile='.length) || 'all';
const maxPagesArg = argv.find((argument) => argument.startsWith('--max-pages='));
const maxPagesOverride = maxPagesArg
  ? Number(maxPagesArg.slice('--max-pages='.length))
  : null;
const identityConcurrencyArg = argv.find((argument) =>
  argument.startsWith('--identity-concurrency='),
);
const identityConcurrency = identityConcurrencyArg
  ? Number(identityConcurrencyArg.slice('--identity-concurrency='.length))
  : 4;
const showProgress = argSet.has('--progress');
const validProfiles = new Set([
  'all',
  'metadata',
  'reports',
  'entities',
  'identity',
]);

if (!validProfiles.has(profile)) {
  throw new Error(`Unsupported profile: ${profile}`);
}
if (
  maxPagesOverride !== null &&
  (!Number.isSafeInteger(maxPagesOverride) || maxPagesOverride < 1)
) {
  throw new Error('--max-pages must be a positive integer');
}
if (
  !Number.isSafeInteger(identityConcurrency) ||
  identityConcurrency < 1 ||
  identityConcurrency > 8
) {
  throw new Error('--identity-concurrency must be an integer from 1 to 8');
}

const fetchedAt = () => new Date().toISOString();
const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
const toolStats = new Map();
const calls = [];
const warnings = [];
let currentRunStarted = false;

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
  for (const candidate of [
    data?.page_info?.total_page,
    data?.pagination?.total_page,
    data?.total_page,
    data?.total_pages,
  ]) {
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
    'adgroup_id',
    'ad_id',
    'identity_id',
    'video_id',
    'material_id',
    'item_id',
    'store_id',
    'id',
    'stat_time_day',
    'stat_time_hour',
    'date',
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
  return parts.length > 0 ? parts.join('|') : `sha256:${hashJson(row)}`;
}

async function indexRows({ toolName, rows, storedObject }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }
  const uniqueRows = new Map();
  for (const row of rows) {
    const recordHash = hashJson(row);
    const recordKey = recordKeyFor(row);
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
        toolName,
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
  return inserted;
}

async function callAndStore({
  client,
  toolName,
  args,
  rowNames = ['list'],
  attempt = 1,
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
    const message = error instanceof Error ? error.message : String(error);
    stats.lastApiMessage = message;
    calls.push({ toolName, ok: false, error: message });
    return {
      ok: false,
      rows: [],
      error: message,
      failure: classifyOfficialCursorFailure({ error: message, toolName }),
    };
  }

  const text = mcpText(result);
  const bytes = Buffer.from(text, 'utf8');
  const { parsed, parseError } = parseOfficialMcpText(text);
  const apiCode = parsed && Object.hasOwn(parsed, 'code') ? parsed.code : null;
  const apiMessage =
    parsed && typeof parsed.message === 'string' ? parsed.message : null;
  const requestId =
    parsed && typeof parsed.request_id === 'string' ? parsed.request_id : null;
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
    fetchedAtUtc: fetchedAt(),
    durationMs: Date.now() - startedAt,
    attempt,
    runId,
    region: null,
    shopId: null,
    source: `tiktok_ads_official_mcp:${toolName}`,
  });
  await registerResponseManifest(storedObject);
  const ok = parsed !== null && parseError === null && Number(apiCode) === 0;
  stats.responseCount += 1;
  stats.lastApiCode = apiCode;
  stats.lastApiMessage = apiMessage;
  stats.lastFetchedAt = storedObject.fetchedAtUtc;
  stats.hadSuccess ||= ok;
  stats.hadError ||= !ok;
  stats.successCount += ok ? 1 : 0;
  stats.errorCount += ok ? 0 : 1;
  stats.lastOk = ok;
  calls.push({
    toolName,
    ok,
    code: apiCode,
    message: apiMessage,
    requestId,
  });

  let rows = [];
  if (ok) {
    rows = extractRows(parsed?.data ?? null, rowNames);
    stats.rowCount += rows.length;
    if (rows.length === 0) {
      stats.hadEmpty = true;
    } else {
      await indexRows({ toolName, rows, storedObject });
    }
  }
  return {
    ok,
    rows,
    data: parsed?.data ?? null,
    error: ok
      ? null
      : parseError ||
        `${toolName} failed: code=${apiCode ?? 'null'} message=${apiMessage ?? 'null'}`,
    failure: ok
      ? null
      : classifyOfficialCursorFailure({
          apiCode,
          apiMessage,
          parseError,
          toolName,
        }),
  };
}

async function paginate({
  client,
  toolName,
  baseArgs,
  pageSize,
  rowNames = ['list'],
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const rows = [];
  let pagesFetched = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await callAndStore({
      client,
      toolName,
      args: { ...baseArgs, page, ...(pageSize ? { page_size: pageSize } : {}) },
      rowNames,
    });
    pagesFetched += 1;
    if (!response.ok) {
      return {
        ok: false,
        complete: false,
        truncated: false,
        rows,
        pagesFetched,
        error: response.error,
      };
    }
    rows.push(...response.rows);
    const pages = totalPages(response.data);
    if (response.rows.length === 0) {
      if (pages !== null && page < pages) {
        return {
          ok: false,
          complete: false,
          truncated: false,
          rows,
          pagesFetched,
          error: `${toolName} returned an empty page before total_page=${pages}`,
        };
      }
      return { ok: true, complete: true, truncated: false, rows, pagesFetched };
    }
    if (pages !== null && page >= pages) {
      return { ok: true, complete: true, truncated: false, rows, pagesFetched };
    }
    if (
      pages === null &&
      pageSize &&
      response.rows.length < pageSize
    ) {
      return { ok: true, complete: true, truncated: false, rows, pagesFetched };
    }
  }
  return {
    ok: true,
    complete: false,
    truncated: true,
    rows,
    pagesFetched,
    error: `${toolName} reached maxPages=${maxPages}; success watermark stays unchanged`,
  };
}

async function cursorPaginate({
  client,
  toolName,
  baseArgs,
  rowNames,
  count = 100,
  maxPages = IDENTITY_MAX_PAGES,
  identityType = null,
  checkpoint = null,
  onCheckpoint = async () => {},
}) {
  return paginateOfficialCursor({
    fetchPage: ({ args, attempt }) =>
      callAndStore({
        client,
        toolName,
        args,
        rowNames,
        attempt,
      }),
    toolName,
    baseArgs,
    count,
    maxPages,
    identityType,
    checkpoint,
    onCheckpoint,
    retryDelay: retryDelayMs,
    sleep,
  });
}

async function loadPreviousStates() {
  const result = await getPool().query(
    `SELECT scope_key, scope, last_attempt_at, last_success_at,
            last_reconcile_success_at, consecutive_failures, metadata
       FROM ads.incremental_collection_state`,
  );
  return new Map(
    result.rows.map((row) => [
      row.scope_key,
      {
        scope: row.scope,
        lastAttemptAt: row.last_attempt_at,
        lastSuccessAt: row.last_success_at,
        lastReconcileSuccessAt: row.last_reconcile_success_at,
        consecutiveFailures: row.consecutive_failures,
        metadata: row.metadata ?? {},
      },
    ]),
  );
}

async function loadKnownGmvStoreIds() {
  const result = await getPool().query(
    `SELECT DISTINCT ON (v.record_key) v.payload
       FROM ads.official_record_version AS v
       JOIN meta.ingestion_run AS r
         ON r.run_id = v.run_id
        AND r.status = 'succeeded'
        AND r.metadata->>'advertiser_id' = $1
      WHERE v.tool_name = 'gmv_max_store_list_get'
      ORDER BY v.record_key, v.indexed_at DESC`,
    [ADVERTISER_ID],
  );
  const ids = new Set();
  for (const row of result.rows) {
    const payload = row.payload ?? {};
    const advertiserId = payload.advertiser_id ?? payload.advertiser?.id;
    if (
      payload.is_gmv_max_available === true &&
      (!advertiserId || String(advertiserId) === ADVERTISER_ID)
    ) {
      const id = payload.store_id ?? payload.shop_id;
      if (id) {
        ids.add(String(id));
      }
    }
  }
  return [...ids].sort();
}

async function markAttempt(scope, plan) {
  await getPool().query(
    `INSERT INTO ads.incremental_collection_state (
       scope_key, advertiser_id, tool_name, scope, last_attempt_at,
       last_run_id, metadata, updated_at
     ) VALUES ($1, $2, $3, $4::jsonb, now(), $5::uuid, $6::jsonb, now())
     ON CONFLICT (scope_key) DO UPDATE
     SET last_attempt_at = now(),
         last_run_id = EXCLUDED.last_run_id,
         metadata = ads.incremental_collection_state.metadata ||
                    EXCLUDED.metadata,
         updated_at = now()`,
    [
      scope.scopeKey,
      ADVERTISER_ID,
      scope.toolName,
      JSON.stringify(scope.scope ?? {}),
      runId,
      JSON.stringify({ lastPlan: plan }),
    ],
  );
}

async function markCheckpoint(scope, checkpoint) {
  await getPool().query(
    `UPDATE ads.incremental_collection_state
        SET metadata = CASE
              WHEN $2::jsonb IS NULL THEN metadata - 'cursor_checkpoint'
              ELSE metadata || jsonb_build_object(
                'cursor_checkpoint', $2::jsonb
              )
            END,
            updated_at = now()
      WHERE scope_key = $1`,
    [scope.scopeKey, checkpoint ? JSON.stringify(checkpoint) : null],
  );
}

async function markSuccess(scope, plan, result) {
  const reconcileSuccessAt = plan.reconcileDue ? new Date() : null;
  const resultMetadata = {
    lastResult: {
      pagesFetched: result.pagesFetched ?? 1,
      rows: result.rows?.length ?? result.rowCount ?? 0,
      complete: true,
      truncated: false,
      pagination: result.pagination ?? null,
    },
    ...(scope.toolName === 'identity_video_get'
      ? {
          identityAvailability: {
            status: 'available',
            itemType: scope.scope.itemType ?? 'VIDEO',
            checkedAt: fetchedAt(),
          },
        }
      : {}),
  };
  await getPool().query(
    `INSERT INTO ads.incremental_collection_state (
       scope_key, advertiser_id, tool_name, scope, last_attempt_at,
       last_success_at, last_reconcile_success_at, last_success_business_date,
       last_window_start, last_window_end, last_run_id, consecutive_failures,
       last_error, metadata, updated_at
     ) VALUES (
       $1, $2, $3, $4::jsonb, now(), now(), $5::timestamptz, $6::date,
       $7::date, $8::date, $9::uuid, 0, NULL, $10::jsonb, now()
     )
     ON CONFLICT (scope_key) DO UPDATE
     SET last_attempt_at = now(),
         last_success_at = now(),
         last_reconcile_success_at = CASE
           WHEN $5::timestamptz IS NULL
             THEN ads.incremental_collection_state.last_reconcile_success_at
           ELSE $5::timestamptz
         END,
         last_success_business_date = $6::date,
         last_window_start = $7::date,
         last_window_end = $8::date,
         last_run_id = $9::uuid,
         consecutive_failures = 0,
         last_error = NULL,
         scope = EXCLUDED.scope,
         metadata = (
           ads.incremental_collection_state.metadata -
           'cursor_checkpoint' -
           'lastFailedPlan' -
           'lastFailedPagination' -
           'lastFailureKind'
         ) || EXCLUDED.metadata,
         updated_at = now()`,
    [
      scope.scopeKey,
      ADVERTISER_ID,
      scope.toolName,
      JSON.stringify(scope.scope ?? {}),
      reconcileSuccessAt,
      plan.endDate,
      plan.startDate,
      plan.endDate,
      runId,
      JSON.stringify(resultMetadata),
    ],
  );
}

async function markFailure(
  scope,
  plan,
  errorMessage,
  pagination = null,
  failureKind = null,
) {
  const identityFailureStatus =
    failureKind === 'identity_unavailable'
      ? 'unavailable'
      : failureKind === 'empty_page_without_item_time_cursor'
        ? 'contract_anomaly'
        : null;
  const failureMetadata = {
    lastFailedPlan: plan,
    lastFailedPagination: pagination,
    lastFailureKind: failureKind,
    ...(scope.toolName === 'identity_video_get' && identityFailureStatus
      ? {
          identityAvailability: {
            status: identityFailureStatus,
            source: 'official_api',
            itemType: scope.scope.itemType ?? 'VIDEO',
            failureKind,
            lastError: String(errorMessage).slice(0, 1000),
            checkedAt: fetchedAt(),
          },
        }
      : {}),
  };
  await getPool().query(
    `INSERT INTO ads.incremental_collection_state (
       scope_key, advertiser_id, tool_name, scope, last_attempt_at,
       last_run_id, consecutive_failures, last_error, metadata, updated_at
     ) VALUES (
       $1, $2, $3, $4::jsonb, now(), $5::uuid, 1, $6, $7::jsonb, now()
     )
     ON CONFLICT (scope_key) DO UPDATE
     SET last_attempt_at = now(),
         last_run_id = EXCLUDED.last_run_id,
         consecutive_failures =
           ads.incremental_collection_state.consecutive_failures + 1,
         last_error = EXCLUDED.last_error,
         metadata = ads.incremental_collection_state.metadata ||
                    EXCLUDED.metadata,
         updated_at = now()`,
    [
      scope.scopeKey,
      ADVERTISER_ID,
      scope.toolName,
      JSON.stringify(scope.scope ?? {}),
      runId,
      String(errorMessage).slice(0, 4000),
      JSON.stringify(failureMetadata),
    ],
  );
}

function planFor(scope, previousStates, now = new Date()) {
  return buildIncrementalPlan({
    now,
    timeZone: ACCOUNT_TIME_ZONE,
    previous: previousStates.get(scope.scopeKey) ?? null,
    forceReconcile,
  });
}

function metadataScopes() {
  return [
    {
      scopeKey: `metadata:advertiser_info_get:${ADVERTISER_ID}`,
      toolName: 'advertiser_info_get',
      scope: { advertiserId: ADVERTISER_ID },
      single: true,
      args: { advertiser_ids: [ADVERTISER_ID] },
      rowNames: ['list'],
    },
    {
      scopeKey: `metadata:store_list_get:${ADVERTISER_ID}`,
      toolName: 'store_list_get',
      scope: { advertiserId: ADVERTISER_ID },
      single: true,
      args: { advertiser_id: ADVERTISER_ID },
      rowNames: ['stores'],
    },
    {
      scopeKey: `metadata:gmv_max_store_list_get:${ADVERTISER_ID}`,
      toolName: 'gmv_max_store_list_get',
      scope: { advertiserId: ADVERTISER_ID },
      single: true,
      args: { advertiser_id: ADVERTISER_ID },
      rowNames: ['store_list', 'list'],
    },
  ];
}

function entityScopes() {
  return ['campaign_get', 'adgroup_get', 'ad_get'].map((toolName) => ({
    scopeKey: `entity:${toolName}:${ADVERTISER_ID}`,
    toolName,
    scope: { advertiserId: ADVERTISER_ID, statusFilter: 'STATUS_ALL' },
    args: {
      advertiser_id: ADVERTISER_ID,
      filtering: { primary_status: 'STATUS_ALL' },
    },
    rowNames: ['list'],
    pageSize: 1000,
  }));
}

function reportScopes(plan, storeIds) {
  const scopes = [
    {
      scopeKey: `report:report_integrated_get:${ADVERTISER_ID}:BASIC:AUCTION_AD`,
      toolName: 'report_integrated_get',
      scope: {
        advertiserId: ADVERTISER_ID,
        reportType: 'BASIC',
        dataLevel: 'AUCTION_AD',
      },
      args: {
        advertiser_id: ADVERTISER_ID,
        report_type: 'BASIC',
        data_level: 'AUCTION_AD',
        dimensions: ['ad_id', 'stat_time_day'],
        metrics: integratedMetrics,
        start_date: plan.startDate,
        end_date: plan.endDate,
      },
      rowNames: ['list'],
      pageSize: 1000,
    },
    {
      scopeKey: `report:creative_report_get:${ADVERTISER_ID}:VIDEO_INSIGHT`,
      toolName: 'creative_report_get',
      scope: {
        advertiserId: ADVERTISER_ID,
        reportType: 'VIDEO_INSIGHT',
        materialType: 'VIDEO',
      },
      args: {
        advertiser_id: ADVERTISER_ID,
        report_type: 'VIDEO_INSIGHT',
        lifetime: false,
        start_date: plan.startDate,
        end_date: plan.endDate,
        material_type: 'VIDEO',
        info_fields: creativeInfoFields,
        metrics_fields: creativeMetrics,
      },
      rowNames: ['list'],
      pageSize: 1000,
    },
  ];
  for (const storeId of storeIds) {
    for (const promotionType of ['PRODUCT', 'LIVE']) {
      scopes.push({
        scopeKey:
          `report:gmv_max_report_get:${ADVERTISER_ID}:${storeId}:` +
          promotionType,
        toolName: 'gmv_max_report_get',
        scope: {
          advertiserId: ADVERTISER_ID,
          storeId,
          promotionType,
          provenance: 'official_gmv_max_store_list_get',
        },
        args: {
          advertiser_id: ADVERTISER_ID,
          store_ids: [storeId],
          dimensions: ['campaign_id', 'stat_time_day'],
          metrics: gmvMaxCoreMetrics,
          start_date: plan.startDate,
          end_date: plan.endDate,
          filtering: { gmv_max_promotion_types: [promotionType] },
        },
        rowNames: ['list'],
        pageSize: 1000,
      });
    }
  }
  return scopes;
}

function scalarId(row, ...keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== null && value !== undefined && typeof value !== 'object') {
      return String(value);
    }
  }
  return null;
}

async function executeScope({ client, scope, previousStates, results }) {
  const plan = planFor(scope, previousStates);
  await markAttempt(scope, plan);
  let result;
  try {
    result = scope.single
      ? await (async () => {
          const response = await callAndStore({
            client,
            toolName: scope.toolName,
            args: scope.args,
            rowNames: scope.rowNames,
          });
          return {
            ...response,
            complete: response.ok,
            truncated: false,
            pagesFetched: 1,
          };
        })()
      : await paginate({
          client,
          toolName: scope.toolName,
          baseArgs: scope.args,
          pageSize: scope.pageSize,
          rowNames: scope.rowNames,
          maxPages: maxPagesOverride ?? DEFAULT_MAX_PAGES,
        });
  } catch (error) {
    result = {
      ok: false,
      complete: false,
      truncated: false,
      rows: [],
      pagesFetched: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const advance = shouldAdvanceSuccessWatermark({
    success: result.ok,
    complete: result.complete,
    truncated: result.truncated,
    failedScopes: result.ok && result.complete ? [] : [scope.scopeKey],
  });
  if (advance) {
    await markSuccess(scope, plan, result);
  } else {
    const errorMessage =
      result.error || `${scope.toolName} returned an incomplete result`;
    warnings.push(`${scope.scopeKey}: ${errorMessage}`);
    await markFailure(scope, plan, errorMessage, result.pagination ?? null);
  }
  const item = {
    scopeKey: scope.scopeKey,
    toolName: scope.toolName,
    ok: result.ok,
    complete: result.complete,
    truncated: result.truncated,
    advanced: advance,
    window: {
      startDate: plan.startDate,
      endDate: plan.endDate,
      kind: plan.windowKind,
    },
    pagesFetched: result.pagesFetched ?? 1,
    rows: result.rows?.length ?? 0,
    pagination: result.pagination ?? null,
    error: result.error ?? null,
  };
  results.push(item);
  return { item, result };
}

async function executeMetadata({
  client,
  previousStates,
  results,
  onlyRequiredByReports,
}) {
  const all = metadataScopes();
  const selected = onlyRequiredByReports
    ? all.filter((scope) =>
        ['advertiser_info_get', 'gmv_max_store_list_get'].includes(
          scope.toolName,
        ),
      )
    : all;
  const outputs = new Map();
  for (const scope of selected) {
    const output = await executeScope({
      client,
      scope,
      previousStates,
      results,
    });
    outputs.set(scope.toolName, output);
  }
  return outputs;
}

async function executeReports({
  client,
  previousStates,
  results,
  metadataOutputs,
}) {
  let metadata = metadataOutputs;
  if (!metadata || !metadata.has('gmv_max_store_list_get')) {
    metadata = await executeMetadata({
      client,
      previousStates,
      results,
      onlyRequiredByReports: true,
    });
  }
  const accountResult = metadata.get('advertiser_info_get')?.result;
  if (!accountResult?.ok) {
    return {
      ok: false,
      error: 'advertiser_info_get did not complete; reports were not requested',
    };
  }
  const account = accountResult.rows[0] ?? {};
  if (
    typeof account.timezone === 'string' &&
    account.timezone !== ACCOUNT_TIME_ZONE
  ) {
    return {
      ok: false,
      error:
        `Official account timezone changed from ${ACCOUNT_TIME_ZONE} ` +
        `to ${account.timezone}; update collector before running reports`,
    };
  }
  const storeResult = metadata.get('gmv_max_store_list_get')?.result;
  if (!storeResult?.ok || !storeResult.complete) {
    return {
      ok: false,
      error: 'gmv_max_store_list_get did not complete; GMV Max reports skipped',
    };
  }
  const storeIds = [
    ...new Set(
      storeResult.rows
        .filter(
          (row) =>
            row?.is_gmv_max_available === true &&
            scalarId(row, 'store_id', 'shop_id'),
        )
        .map((row) => scalarId(row, 'store_id', 'shop_id')),
    ),
  ].sort();
  if (storeIds.length === 0) {
    warnings.push(
      'Official gmv_max_store_list_get returned no eligible store; GMV Max reports skipped',
    );
  }
  const plan = buildIncrementalPlan({
    now: new Date(),
    timeZone: ACCOUNT_TIME_ZONE,
    previous: null,
    forceReconcile,
  });
  const scopes = reportScopes(plan, storeIds);
  for (const scope of scopes) {
    const scopePlan = planFor(scope, previousStates);
    scope.args = {
      ...scope.args,
      start_date: scopePlan.startDate,
      end_date: scopePlan.endDate,
    };
    await executeScope({ client, scope, previousStates, results });
  }
  return { ok: true, timeZone: ACCOUNT_TIME_ZONE, storeIds };
}

async function executeEntities({ client, previousStates, results }) {
  for (const scope of entityScopes()) {
    await executeScope({ client, scope, previousStates, results });
  }
}

async function executeIdentity({
  client,
  previousStates,
  results,
}) {
  const discovery = await paginate({
    client,
    toolName: 'identity_get',
    baseArgs: { advertiser_id: ADVERTISER_ID },
    pageSize: 100,
    rowNames: ['identity_list', 'list'],
    maxPages: maxPagesOverride ?? DEFAULT_MAX_PAGES,
  });
  if (!discovery.ok || !discovery.complete) {
    warnings.push(
      `identity_get discovery incomplete: ${
        discovery.error ?? 'unknown error'
      }`,
    );
    results.push({
      scopeKey: `identity_discovery:identity_get:${ADVERTISER_ID}`,
      toolName: 'identity_get',
      ok: discovery.ok,
      complete: discovery.complete,
      truncated: discovery.truncated,
      advanced: false,
      window: null,
      pagesFetched: discovery.pagesFetched,
      rows: discovery.rows.length,
      pagination: discovery.pagination ?? null,
      error: discovery.error ?? null,
    });
    return;
  }
  const identities = new Map();
  for (const row of discovery.rows) {
    const identityId = scalarId(row, 'identity_id');
    const identityType = scalarId(row, 'identity_type');
    if (!identityId || !identityType) {
      continue;
    }
    identities.set(`${identityId}:${identityType}`, {
      identityId,
      identityType,
      authorizedBcId: scalarId(row, 'identity_authorized_bc_id'),
    });
  }
  const pendingScopes = [];
  for (const identity of identities.values()) {
    for (const itemType of IDENTITY_ITEM_TYPES) {
      const scopeKey =
        `identity:identity_video_get:${ADVERTISER_ID}:` +
        `${identity.identityId}:${identity.identityType}` +
        (itemType === 'VIDEO' ? '' : `:${itemType}`);
      const scope = {
        scopeKey,
        toolName: 'identity_video_get',
        scope: {
          advertiserId: ADVERTISER_ID,
          identityId: identity.identityId,
          identityType: identity.identityType,
          identityAuthorizedBcId: identity.authorizedBcId,
          itemType,
        },
        baseArgs: {
          advertiser_id: ADVERTISER_ID,
          identity_id: identity.identityId,
          identity_type: identity.identityType,
          item_type: itemType,
          ...(identity.authorizedBcId
            ? { identity_authorized_bc_id: identity.authorizedBcId }
            : {}),
        },
      };
      const previous = previousStates.get(scope.scopeKey);
      const lastSuccess = previous?.lastSuccessAt
        ? new Date(previous.lastSuccessAt).getTime()
        : 0;
      const weeklyFresh =
        lastSuccess > 0 &&
        Date.now() - lastSuccess < 7 * 24 * 60 * 60 * 1000 &&
        !forceIdentity;
      if (weeklyFresh) {
        results.push({
          scopeKey: scope.scopeKey,
          toolName: scope.toolName,
          ok: true,
          complete: true,
          truncated: false,
          advanced: false,
          skipped: true,
          reason: 'successful_within_7_days',
          window: null,
          pagesFetched: 0,
          rows: 0,
          pagination: null,
          error: null,
        });
        continue;
      }
      pendingScopes.push(scope);
    }
  }

  const queuedResults = new Array(pendingScopes.length);
  let nextScopeIndex = 0;
  const collectIdentityScope = async (index) => {
    const scope = pendingScopes[index];
    const previous = previousStates.get(scope.scopeKey);
    const plan = planFor(scope, previousStates);
    const previousPagination = previous?.metadata?.lastFailedPagination ?? null;
    const resumeCheckpoint =
      previous?.metadata?.cursor_checkpoint ??
      (previousPagination?.lastReturnedCursor
        ? {
            next_cursor: previousPagination.lastReturnedCursor,
            pages_processed: 0,
            consecutive_empty_pages:
              previousPagination.consecutiveEmptyPages ?? 0,
            seen_cursors: previousPagination.lastReturnedCursor
              ? [previousPagination.lastReturnedCursor]
              : [],
            last_success_at: previous?.lastAttemptAt ?? null,
          }
        : null);
    await markAttempt(scope, plan);
    const result = await cursorPaginate({
      client,
      toolName: 'identity_video_get',
      baseArgs: scope.baseArgs,
      rowNames: ['video_list', 'item_list', 'list'],
      count: IDENTITY_VIDEO_PAGE_SIZE,
      maxPages: maxPagesOverride ?? IDENTITY_MAX_PAGES,
      identityType: scope.scope.identityType,
      checkpoint: resumeCheckpoint,
      onCheckpoint: (checkpoint) => markCheckpoint(scope, checkpoint),
    });
    const advance = shouldAdvanceSuccessWatermark({
      success: result.ok,
      complete: result.complete,
      truncated: result.truncated,
      failedScopes: result.ok && result.complete ? [] : [scope.scopeKey],
    });
    if (advance) {
      await markSuccess(scope, plan, result);
    } else {
      if (result.checkpoint) {
        await markCheckpoint(scope, result.checkpoint);
      }
      await markFailure(
        scope,
        plan,
        result.error ?? 'identity_video_get returned an incomplete result',
        result.pagination ?? null,
        result.pagination?.failureKind ?? null,
      );
    }
    const item = {
      scopeKey: scope.scopeKey,
      toolName: scope.toolName,
      ok: result.ok,
      complete: result.complete,
      truncated: result.truncated,
      advanced: advance,
      window: null,
      pagesFetched: result.pagesFetched,
      rows: result.rows.length,
      pagination: result.pagination ?? null,
      error: result.error ?? null,
    };
    queuedResults[index] = item;
    if (showProgress) {
      process.stderr.write(
        `${JSON.stringify({
          event: 'identity_scope_complete',
          completed: queuedResults.filter(Boolean).length,
          total: pendingScopes.length,
          ok: item.ok && item.complete,
          scopeKey: item.scopeKey,
          pagesFetched: item.pagesFetched,
          rows: item.rows,
        })}\n`,
      );
    }
  };
  const worker = async () => {
    while (nextScopeIndex < pendingScopes.length) {
      const index = nextScopeIndex;
      nextScopeIndex += 1;
      await collectIdentityScope(index);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(identityConcurrency, pendingScopes.length) },
      () => worker(),
    ),
  );
  results.push(...queuedResults);
}

async function finalizeToolRuns() {
  for (const [toolName, stats] of toolStats.entries()) {
    const status = classifyOfficialToolRun(stats);
    const metadata = {
      ...stats.metadata,
      incremental: true,
      requestOutcomes: {
        successCount: stats.successCount,
        errorCount: stats.errorCount,
        lastOk: stats.lastOk,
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
  const startedAt = fetchedAt();
  await startRun({
    runId,
    region: 'ZZ',
    command: `${baseCommand} --profile=${profile}`,
    metadata: {
      mode: 'official_read_only_mcp_incremental',
      write_operations_allowed: false,
      profile,
      identity_concurrency: identityConcurrency,
      advertiser_id: ADVERTISER_ID,
    },
  });
  currentRunStarted = true;
  const previousStates = await loadPreviousStates();
  const results = [];
  let reportContext = null;
  await withTikTokAdsMcp(async (client) => {
    let metadataOutputs = null;
    if (profile === 'metadata' || profile === 'all') {
      metadataOutputs = await executeMetadata({
        client,
        previousStates,
        results,
        onlyRequiredByReports: false,
      });
    }
    if (profile === 'reports' || profile === 'all') {
      reportContext = await executeReports({
        client,
        previousStates,
        results,
        metadataOutputs,
      });
    }
    if (profile === 'entities' || profile === 'all') {
      await executeEntities({ client, previousStates, results });
    }
    if (profile === 'identity') {
      await executeIdentity({ client, previousStates, results });
    }
    if (profile === 'all') {
      await executeIdentity({ client, previousStates, results });
    }
  });
  await finalizeToolRuns();
  const outcome = classifyIncrementalCollectionOutcome(results);
  const sourceScopeLimitations = outcome.sourceScopeLimitations.map(
    (item) => ({
      scopeKey: item.scopeKey,
      toolName: item.toolName,
      failureKind: item.pagination?.failureKind ?? null,
      error: item.error ?? null,
    }),
  );
  const collectorFailures = outcome.collectorFailures.map((item) => ({
    scopeKey: item.scopeKey,
    toolName: item.toolName,
    failureKind: item.pagination?.failureKind ?? null,
    error: item.error ?? null,
  }));
  const summary = {
    runId,
    mode: 'official_read_only_mcp_incremental',
    profile,
    forceReconcile,
    startedAt,
    finishedAt: fetchedAt(),
    reportContext,
    scopes: results,
    counts: {
      total: results.length,
      advanced: results.filter((item) => item.advanced).length,
      skipped: results.filter((item) => item.skipped).length,
      failed: outcome.incompleteScopes.length,
      sourceScopeLimitations: sourceScopeLimitations.length,
      collectorFailures: collectorFailures.length,
      warnings: warnings.length,
      calls: calls.length,
    },
    sourceScopeLimitations,
    collectorFailures,
    warnings,
    errors: calls
      .filter((call) => !call.ok)
      .map((call) => ({
        toolName: call.toolName,
        code: call.code ?? null,
        message: call.message ?? call.error ?? null,
      })),
  };
  await finishRun({
    runId,
    status: outcome.status,
    errorMessage: outcome.errorMessage,
    metadata: {
      mode: summary.mode,
      profile,
      identity_concurrency: identityConcurrency,
      write_operations_allowed: false,
      scopeCount: results.length,
      incompleteScopeCount: outcome.incompleteScopes.length,
      collectorFailureCount: outcome.collectorFailures.length,
      sourceScopeLimitationCount: sourceScopeLimitations.length,
      sourceScopeLimitations,
      collectorFailures,
      warningCount: warnings.length,
    },
  });
  const reportPath = path.join(
    projectRoot,
    'reports',
    `tiktok-ads-official-incremental-${runId}.json`,
  );
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(summary, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  return { summary, reportPath };
}

async function printPlan() {
  const previousStates = await loadPreviousStates();
  const storeIds = await loadKnownGmvStoreIds();
  const now = new Date();
  const metadata = metadataScopes().map((scope) => ({
    scopeKey: scope.scopeKey,
    toolName: scope.toolName,
    args: scope.args,
    plan: planFor(scope, previousStates, now),
  }));
  const entities = entityScopes().map((scope) => ({
    scopeKey: scope.scopeKey,
    toolName: scope.toolName,
    args: scope.args,
    plan: planFor(scope, previousStates, now),
  }));
  const reports = reportScopes(
    buildIncrementalPlan({
      now,
      timeZone: ACCOUNT_TIME_ZONE,
      previous: null,
      forceReconcile,
    }),
    storeIds,
  ).map((scope) => {
    const scopePlan = planFor(scope, previousStates, now);
    return {
      scopeKey: scope.scopeKey,
      toolName: scope.toolName,
      args: {
        ...scope.args,
        start_date: scopePlan.startDate,
        end_date: scopePlan.endDate,
      },
      plan: scopePlan,
    };
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        mode: 'plan_only_no_network_no_write',
        profile,
        forceReconcile,
        accountTimezone: ACCOUNT_TIME_ZONE,
        advertiserId: ADVERTISER_ID,
        knownGmvStoreIds: storeIds,
        gmvStoreDiscoveryRequiredAtRun: true,
        identityDiscoveryRequiredAtRun: profile === 'identity' || profile === 'all',
        scheduledRequestEstimate:
          (profile === 'metadata' || profile === 'all' ? metadata.length : 0) +
          (profile === 'reports' || profile === 'all'
            ? 2 + reports.length
            : 0) +
          (profile === 'entities' || profile === 'all' ? entities.length : 0),
        scopes: {
          metadata,
          entities,
          reports,
          identity:
            profile === 'identity' || profile === 'all'
              ? ['dynamic: identity_get -> identity_video_get per identity']
              : [],
        },
      },
      null,
      2,
    )}\n`,
  );
}

try {
  if (planOnly) {
    await printPlan();
  } else {
    const { summary, reportPath } = await runCollection();
    const collectorSucceeded = summary.counts.collectorFailures === 0;
    process.stdout.write(
      `${JSON.stringify({
        ok: collectorSucceeded,
        runId: summary.runId,
        profile: summary.profile,
        counts: summary.counts,
        reportContext: summary.reportContext,
        reportPath,
      })}\n`,
    );
    if (!collectorSucceeded) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  if (currentRunStarted) {
    try {
      await finishRun({
        runId,
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
        metadata: {
          mode: 'official_read_only_mcp_incremental',
          profile,
          write_operations_allowed: false,
        },
      });
    } catch {
      // Preserve the original failure as the command result.
    }
  }
  throw error;
} finally {
  await closePool();
}
