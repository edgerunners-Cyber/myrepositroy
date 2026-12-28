import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  closePool,
  withTransaction,
} from '../lib/postgres.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { storeResponseObject } from '../lib/object-store.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { IDENTITY_VIDEO_PAGE_SIZE } from '../lib/tiktok-ads-cursor.mjs';
import { classifyOfficialToolRun } from '../lib/tiktok-ads-official-run.mjs';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';

const runId = crypto.randomUUID();
const fetchedAt = () => new Date().toISOString();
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
  for (const name of names) {
    if (Array.isArray(data[name])) {
      return data[name];
    }
  }
  return [];
}

function totalPages(data) {
  const candidates = [
    data?.page_info?.total_page,
    data?.pagination?.total_page,
    data?.total_page,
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
  const scalarFields = [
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
    'id',
  ];
  const parts = [];
  for (const field of scalarFields) {
    if (
      row &&
      typeof row === 'object' &&
      row[field] !== null &&
      row[field] !== undefined &&
      typeof row[field] !== 'object'
    ) {
      parts.push(`${field}:${String(row[field])}`);
    }
  }
  for (const field of ['stat_time_day', 'stat_time_hour', 'identity_type']) {
    if (
      row &&
      typeof row === 'object' &&
      row[field] !== null &&
      row[field] !== undefined &&
      typeof row[field] !== 'object'
    ) {
      parts.push(`${field}:${String(row[field])}`);
    }
  }
  if (parts.length > 0) {
    return parts.join('|');
  }
  return `sha256:${hashJson(row)}`;
}

async function indexRows({
  toolName,
  recordType,
  rows,
  storedObject,
}) {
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
  const batchSize = 100;
  let inserted = 0;
  for (let offset = 0; offset < values.length; offset += batchSize) {
    const batch = values.slice(offset, offset + batchSize);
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
  const stats = statsFor(toolName);
  stats.rowCount += rows.length;
  return inserted;
}

async function callAndStore({
  client,
  toolName,
  args = {},
  recordType = toolName,
  rows = null,
  expectApiResponse = true,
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
    calls.push({
      toolName,
      ok: false,
      error: errorMessage,
    });
    return {
      ok: false,
      error: errorMessage,
      parsed: null,
      data: null,
      rows: [],
    };
  }

  const text = mcpText(result);
  const bytes = Buffer.from(text, 'utf8');
  const { parsed, parseError } = parseTextJson(text);
  const apiCode =
    parsed && Object.hasOwn(parsed, 'code') ? parsed.code : null;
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
  const ok = expectApiResponse
    ? apiCode === 0
    : parsed !== null && parseError === null;
  stats.responseCount += 1;
  stats.lastApiCode = apiCode;
  stats.lastApiMessage = apiMessage;
  stats.lastFetchedAt = mcpFetchedAt;
  stats.hadSuccess ||= ok;
  stats.hadError ||= !ok;
  stats.successCount += ok ? 1 : 0;
  stats.errorCount += ok ? 0 : 1;
  stats.lastOk = ok;
  if (ok && !expectApiResponse) {
    stats.metadata.lastParseError = null;
  } else if (!ok) {
    stats.metadata.lastParseError = parseError;
  }

  let indexedRows = [];
  if (rows !== null && ok) {
    await indexRows({
      toolName,
      recordType,
      rows,
      storedObject,
    });
    indexedRows = rows;
  }
  calls.push({
    toolName,
    ok,
    code: apiCode,
    message: apiMessage,
    requestId,
    rowCount: rows?.length ?? null,
    objectSha256: storedObject.objectSha256,
  });
  return {
    ok,
    parsed,
    data: parsed?.data ?? null,
    rows: indexedRows,
    storedObject,
    text,
  };
}

async function callRows({
  client,
  toolName,
  args,
  recordType = toolName,
  rowNames = ['list'],
}) {
  const response = await callAndStore({
    client,
    toolName,
    args,
    recordType,
  });
  if (!response.ok) {
    return response;
  }
  const rows = extractRows(response.data, rowNames);
  if (rows.length > 0) {
    await indexRows({
      toolName,
      recordType,
      rows,
      storedObject: response.storedObject,
    });
  } else {
    statsFor(toolName).hadEmpty = true;
  }
  response.rows = rows;
  return response;
}

async function paginate({
  client,
  toolName,
  baseArgs,
  pageSize,
  recordType = toolName,
  rowNames = ['list'],
  maxPages = 100,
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
  return { ok: true, rows: allRows, pagesFetched };
}

function collectCandidateToolNames(value, target = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCandidateToolNames(item, target);
    }
    return target;
  }
  if (!value || typeof value !== 'object') {
    return target;
  }
  if (
    typeof value.tool_name === 'string' &&
    /^[a-z][a-z0-9_]{2,}$/.test(value.tool_name)
  ) {
    target.add(value.tool_name);
  }
  for (const child of Object.values(value)) {
    collectCandidateToolNames(child, target);
  }
  return target;
}

function reportMetricsFromSchema(schema) {
  const entries = schema?.properties?.metrics?.items?.enum;
  return Array.isArray(entries) ? entries : null;
}

function shiftDate(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateDiffDays(left, right) {
  const leftTime = Date.parse(`${left}T00:00:00.000Z`);
  const rightTime = Date.parse(`${right}T00:00:00.000Z`);
  return Math.floor((rightTime - leftTime) / 86_400_000);
}

function accountStartDate(account) {
  const value = account?.create_time;
  if (value === null || value === undefined) {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const milliseconds = numeric > 10_000_000_000 ? numeric : numeric * 1000;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString().slice(0, 10);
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
    command: 'node scripts/collect-tiktok-ads-official.mjs',
    metadata: {
      mode: 'official_read_only_mcp',
      write_operations_allowed: false,
    },
  });
  currentRunStarted = true;

  const summary = {
    runId,
    startedAt: fetchedAt(),
    finishedAt: null,
    account: null,
    toolDefinitions: {
      toolListArchived: false,
      toolDefinitionBatches: 0,
      discoveredNames: 0,
    },
    counts: {},
    errors: [],
    warnings,
  };

  await withTikTokAdsMcp(async (client) => {
    const nativeTools = client.listTools();
    const nativeByName = new Map(nativeTools.map((tool) => [tool.name, tool]));

    const toolListResponse = await callAndStore({
      client,
      toolName: 'tool_list',
      args: {},
      expectApiResponse: false,
    });
    summary.toolDefinitions.toolListArchived = toolListResponse.ok;
    const registry = toolListResponse.parsed ?? {};
    const discoveredNames = collectCandidateToolNames(registry);
    const candidateNames = [...discoveredNames].sort();
    summary.toolDefinitions.discoveredNames = candidateNames.length;

    for (let offset = 0; offset < candidateNames.length; offset += 20) {
      const batch = candidateNames.slice(offset, offset + 20);
      const response = await callAndStore({
        client,
        toolName: 'tool_get',
        args: { tool_name_list: batch },
        expectApiResponse: false,
      });
      if (response.ok) {
        summary.toolDefinitions.toolDefinitionBatches += 1;
      }
    }

    const authResponse = await callRows({
      client,
      toolName: 'auth_advertiser_get',
      args: {},
    });
    const advertiserIds = authResponse.rows
      .map((row) => String(row.advertiser_id ?? ''))
      .filter(Boolean);
    summary.counts.authAdvertisers = authResponse.rows.length;

    if (advertiserIds.length === 0) {
      throw new Error('auth_advertiser_get returned no advertiser accounts');
    }

    const accountResponse = await callRows({
      client,
      toolName: 'advertiser_info_get',
      args: { advertiser_ids: advertiserIds },
    });
    const accounts = accountResponse.rows;
    const countries = new Set(
      accounts
        .map((account) => String(account.country ?? '').toUpperCase())
        .filter((country) => /^[A-Z]{2}$/.test(country)),
    );
    if (countries.size === 1) {
      const [country] = countries;
      await withTransaction(async (transaction) =>
        transaction.query(
          'UPDATE meta.ingestion_run SET region = $2 WHERE run_id = $1::uuid',
          [runId, country],
        ),
      );
    }
    const firstAccount = accounts[0] ?? {};
    summary.account = {
      advertiser_id:
        firstAccount.advertiser_id === undefined
          ? null
          : String(firstAccount.advertiser_id),
      name: firstAccount.name ?? null,
      currency: firstAccount.currency ?? null,
      timezone: firstAccount.timezone ?? null,
      country: firstAccount.country ?? null,
      status: firstAccount.status ?? null,
      owner_bc_id:
        firstAccount.owner_bc_id === undefined
          ? null
          : String(firstAccount.owner_bc_id),
    };
    summary.counts.accounts = accounts.length;

    const bcResult = await paginate({
      client,
      toolName: 'bc_get',
      baseArgs: {},
      pageSize: 50,
      rowNames: ['list'],
    });
    const businessCenters = bcResult.rows;
    summary.counts.businessCenters = businessCenters.length;
    const bcIds = businessCenters
      .map((row) => String(row.bc_id ?? row.id ?? ''))
      .filter(Boolean);

    const smartCampaigns = new Map();
    const smartAdgroups = new Map();
    const smartAds = new Map();
    const identitiesByAdvertiser = new Map();

    for (const advertiserId of advertiserIds) {
      const campaignResult = await paginate({
        client,
        toolName: 'smart_plus_campaign_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 1000,
        rowNames: ['list'],
      });
      smartCampaigns.set(advertiserId, campaignResult.rows);

      const adgroupResult = await paginate({
        client,
        toolName: 'smart_plus_adgroup_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 1000,
        rowNames: ['list'],
      });
      smartAdgroups.set(advertiserId, adgroupResult.rows);

      const adResult = await paginate({
        client,
        toolName: 'smart_plus_ad_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 100,
        rowNames: ['list'],
      });
      smartAds.set(advertiserId, adResult.rows);

      await callAndStore({
        client,
        toolName: 'smart_plus_campaign_quota_get',
        args: { advertiser_id: advertiserId },
      });

      const campaignIds = campaignResult.rows
        .map((row) => String(row.campaign_id ?? ''))
        .filter(Boolean);
      for (let offset = 0; offset < campaignIds.length; offset += 50) {
        await callAndStore({
          client,
          toolName: 'review_smart_plus_campaign',
          args: {
            advertiser_id: advertiserId,
            campaign_ids: campaignIds.slice(offset, offset + 50),
          },
        });
      }

      for (const ad of adResult.rows) {
        const smartPlusAdId = String(ad.smart_plus_ad_id ?? '');
        if (!smartPlusAdId) {
          continue;
        }
        let cursor = null;
        const seenCursors = new Set();
        for (let page = 0; page < 1000; page += 1) {
          const args = {
            advertiser_id: advertiserId,
            smart_plus_ad_id: smartPlusAdId,
            count: 100,
          };
          if (cursor) {
            args.cursor = cursor;
          }
          const response = await callRows({
            client,
            toolName: 'smart_plus_ad_creative_get',
            args,
            rowNames: ['creative_list', 'list'],
          });
          if (!response.ok) {
            break;
          }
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
            break;
          }
          seenCursors.add(String(nextCursor));
          cursor = String(nextCursor);
        }
      }

      const identityResult = await paginate({
        client,
        toolName: 'identity_get',
        baseArgs: { advertiser_id: advertiserId },
        pageSize: 100,
        rowNames: ['identity_list', 'list'],
      });
      identitiesByAdvertiser.set(advertiserId, identityResult.rows);

      for (const identity of identityResult.rows) {
        const identityId = String(identity.identity_id ?? '');
        const identityType = String(identity.identity_type ?? '');
        if (!identityId || !identityType) {
          continue;
        }
        let cursor = null;
        const seenCursors = new Set();
        for (let page = 0; page < 1000; page += 1) {
          const args = {
            advertiser_id: advertiserId,
            identity_id: identityId,
            identity_type: identityType,
            count: IDENTITY_VIDEO_PAGE_SIZE,
          };
          if (identity.identity_authorized_bc_id) {
            args.identity_authorized_bc_id = String(
              identity.identity_authorized_bc_id,
            );
          }
          if (cursor) {
            args.cursor = String(cursor);
          }
          const response = await callRows({
            client,
            toolName: 'identity_video_get',
            args,
            rowNames: ['video_list', 'list'],
          });
          if (!response.ok) {
            break;
          }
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
            break;
          }
          seenCursors.add(String(nextCursor));
          cursor = String(nextCursor);
        }
      }
    }

    summary.counts.smartPlusCampaigns = [...smartCampaigns.values()].reduce(
      (sum, rows) => sum + rows.length,
      0,
    );
    summary.counts.smartPlusAdgroups = [...smartAdgroups.values()].reduce(
      (sum, rows) => sum + rows.length,
      0,
    );
    summary.counts.smartPlusAds = [...smartAds.values()].reduce(
      (sum, rows) => sum + rows.length,
      0,
    );
    summary.counts.identities = [...identitiesByAdvertiser.values()].reduce(
      (sum, rows) => sum + rows.length,
      0,
    );

    const catalogs = [];
    for (const bcId of bcIds) {
      const catalogResult = await paginate({
        client,
        toolName: 'catalog_get',
        baseArgs: { bc_id: bcId },
        pageSize: 1000,
        rowNames: ['list'],
      });
      catalogs.push(...catalogResult.rows);
      for (const catalog of catalogResult.rows) {
        const catalogId = String(catalog.catalog_id ?? '');
        if (!catalogId) {
          continue;
        }
        const productResult = await paginate({
          client,
          toolName: 'catalog_product_get',
          baseArgs: { bc_id: bcId, catalog_id: catalogId },
          pageSize: 500,
          rowNames: ['list'],
          maxPages: 20,
        });
        if (productResult.rows.length === 0) {
          continue;
        }
      }
    }
    summary.counts.catalogs = catalogs.length;

    const handled = new Set([
      'auth_advertiser_get',
      'advertiser_info_get',
      'bc_get',
      'catalog_get',
      'catalog_product_get',
      'identity_get',
      'identity_video_get',
      'report_integrated_get',
      'smart_plus_ad_creative_get',
      'smart_plus_ad_get',
      'smart_plus_adgroup_get',
      'smart_plus_campaign_get',
      'smart_plus_campaign_quota_get',
      'review_smart_plus_campaign',
      'tool_get',
      'tool_list',
    ]);
    for (const tool of nativeTools) {
      if (
        tool.annotations?.readOnlyHint !== true ||
        handled.has(tool.name) ||
        tool.name.endsWith('_ui') ||
        tool.name.endsWith('_agent')
      ) {
        continue;
      }
      const required = tool.inputSchema?.required ?? [];
      if (required.length === 0) {
        await callAndStore({ client, toolName: tool.name, args: {} });
      } else if (
        required.length === 1 &&
        required[0] === 'advertiser_id'
      ) {
        for (const advertiserId of advertiserIds) {
          await callAndStore({
            client,
            toolName: tool.name,
            args: { advertiser_id: advertiserId },
          });
        }
      } else {
        statsFor(tool.name).hadEmpty = true;
        statsFor(tool.name).metadata.skipReason =
          'Required parameters exceed the generic native read-only pass';
      }
    }

    const reportTool = nativeByName.get('report_integrated_get');
    const allMetrics = reportMetricsFromSchema(reportTool?.inputSchema);
    if (!allMetrics || allMetrics.length === 0) {
      warnings.push(
        'report_integrated_get official schema exposed no metrics enum; report skipped',
      );
    } else {
      const today = new Date().toISOString().slice(0, 10);
      for (const account of accounts) {
        const advertiserId = String(account.advertiser_id ?? '');
        if (!advertiserId) {
          continue;
        }
        const accountStart = accountStartDate(account);
        const earliest = accountStart
          ? accountStart
          : shiftDate(today, -364);
        const startFloor = shiftDate(today, -365);
        const effectiveStart = earliest < startFloor ? startFloor : earliest;
        let windowStart = effectiveStart;
        let windows = 0;
        while (windowStart <= today && windows < 24) {
          const candidateEnd = shiftDate(windowStart, 29);
          const windowEnd = candidateEnd > today ? today : candidateEnd;
          await paginate({
            client,
            toolName: 'report_integrated_get',
            baseArgs: {
              advertiser_id: advertiserId,
              report_type: 'BASIC',
              data_level: 'AUCTION_AD',
              dimensions: ['ad_id', 'stat_time_day'],
              metrics: allMetrics,
              start_date: windowStart,
              end_date: windowEnd,
              page_size: 1000,
            },
            pageSize: 1000,
            rowNames: ['list'],
            maxPages: 100,
          });
          windows += 1;
          windowStart = shiftDate(windowEnd, 1);
        }

        await paginate({
          client,
          toolName: 'report_integrated_get',
          baseArgs: {
            advertiser_id: advertiserId,
            report_type: 'BASIC',
            data_level: 'AUCTION_AD',
            dimensions: ['ad_id'],
            metrics: allMetrics,
            query_lifetime: true,
            page_size: 1000,
          },
          pageSize: 1000,
          rowNames: ['list'],
          maxPages: 100,
        });
      }
    }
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
    },
  });
  const reportPath = path.join(
    projectRoot,
    'reports',
    `tiktok-ads-official-collection-${runId}.json`,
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
      toolDefinitions: result.summary.toolDefinitions,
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
