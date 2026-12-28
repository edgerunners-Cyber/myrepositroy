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
import { projectRoot } from '../lib/runtime.mjs';
import { classifyOfficialToolRun } from '../lib/tiktok-ads-official-run.mjs';
import { recordHash } from '../lib/transform.mjs';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';
import { SG_ADS_ADVERTISER_ID } from '../lib/tiktok-ads-target.mjs';

const command = 'node scripts/collect-tiktok-ads-official-gaps.mjs';
const runId = crypto.randomUUID();
const creativeOnly = process.argv.includes('--creative-only');
const fetchedAt = () => new Date().toISOString();
const toolStats = new Map();
const calls = [];
const warnings = [];
let currentRunStarted = false;

const videoMetrics = [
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
  'app_install',
  'cost_per_app_install',
  'registration',
  'cost_per_registration',
  'purchase',
  'cost_per_purchase',
];

const videoInfoFields = [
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

function extractRows(data, names) {
  if (Array.isArray(data)) {
    return data;
  }
  if (!data || typeof data !== 'object') {
    return [];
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
    'campaign_id',
    'adgroup_id',
    'ad_id',
    'identity_id',
    'video_id',
    'material_id',
    'item_id',
    'page_id',
    'music_id',
    'creative_portfolio_id',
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
  return parts.length > 0
    ? parts.join('|')
    : `sha256:${recordHash(row)}`;
}

async function indexRows({ toolName, rows, storedObject }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }
  const uniqueRows = new Map();
  for (const row of rows) {
    const hash = recordHash(row);
    uniqueRows.set(hash, {
      recordKey: recordKeyFor(row),
      recordHash: hash,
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
  statsFor(toolName).rowCount += rows.length;
  return inserted;
}

async function callAndStore({
  client,
  toolName,
  args,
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
    const message = error instanceof Error ? error.message : String(error);
    stats.hadError = true;
    stats.errorCount += 1;
    stats.lastOk = false;
    stats.lastApiMessage = message;
    calls.push({ toolName, ok: false, code: null, message });
    return { ok: false, error: message, parsed: null, data: null, rows: [] };
  }

  const text = mcpText(result);
  const bytes = Buffer.from(text, 'utf8');
  const { parsed, parseError } = parseTextJson(text);
  const apiCode = parsed && Object.hasOwn(parsed, 'code') ? parsed.code : null;
  const apiMessage =
    parsed && typeof parsed.message === 'string' ? parsed.message : parseError;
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
  calls.push({
    toolName,
    ok,
    code: apiCode,
    message: apiMessage,
    requestId,
  });
  const rows = ok && Array.isArray(rowNames)
    ? extractRows(parsed?.data ?? null, rowNames)
    : [];
  if (ok && Array.isArray(rowNames)) {
    if (rows.length === 0) {
      stats.hadEmpty = true;
    } else {
      await indexRows({ toolName, rows, storedObject });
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

function shiftDate(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function dateWindows(startDate, endDate, maximumDays) {
  const windows = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    const candidate = shiftDate(cursor, maximumDays - 1);
    const end = candidate < endDate ? candidate : endDate;
    windows.push({ start: cursor, end });
    cursor = shiftDate(end, 1);
  }
  return windows;
}

function accountStartDate(account, timeZone) {
  const createTime = Number(account?.create_time);
  if (!Number.isFinite(createTime) || createTime <= 0 || !timeZone) {
    return null;
  }
  return dateInTimeZone(new Date(createTime * 1000), timeZone);
}

async function collectCreativeReport({
  client,
  advertiserId,
  startDate,
  endDate,
}) {
  const windows = dateWindows(startDate, endDate, 30);
  const result = {
    toolName: 'creative_report_get',
    windows: windows.length,
    completedWindows: 0,
    requests: 0,
    rows: 0,
    acceptedMetrics: [],
    rejectedMetrics: [],
    failedWindow: null,
    officialError: null,
  };
  const acceptedMetrics = [...videoMetrics];
  result.acceptedMetrics = acceptedMetrics;
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index];
    let windowComplete = false;
    let page = 1;
    while (page <= 200) {
      const response = await callAndStore({
        client,
        toolName: 'creative_report_get',
        args: {
          advertiser_id: advertiserId,
          report_type: 'VIDEO_INSIGHT',
          lifetime: false,
          start_date: window.start,
          end_date: window.end,
          material_type: 'VIDEO',
          info_fields: videoInfoFields,
          metrics_fields: acceptedMetrics,
          page,
          page_size: 1000,
        },
        rowNames: ['list'],
      });
      result.requests += 1;
      if (!response.ok) {
        const message =
          typeof calls.at(-1)?.message === 'string'
            ? calls.at(-1).message
            : '';
        const match = message.match(
          /Invalid value for 'metrics_fields': '([^']+)' is not supported\./,
        );
        if (match && acceptedMetrics.includes(match[1])) {
          acceptedMetrics.splice(acceptedMetrics.indexOf(match[1]), 1);
          result.rejectedMetrics.push(match[1]);
          continue;
        }
        result.failedWindow = window;
        result.officialError = calls.at(-1);
        return result;
      }
      result.rows += response.rows.length;
      const pages = totalPages(response.data);
      if (
        response.rows.length === 0 ||
        (pages !== null && page >= pages) ||
        (pages === null && response.rows.length < 1000)
      ) {
        windowComplete = true;
        break;
      }
      page += 1;
    }
    if (!windowComplete) {
      result.failedWindow = window;
      warnings.push(
        `creative_report_get exceeded page limit for ${window.start}..${window.end}`,
      );
      return result;
    }
    result.completedWindows += 1;
    if (index === 0 && result.rows === 0) {
      warnings.push(
        `creative_report_get first window accepted with zero rows; continued for ${window.start}..${window.end}`,
      );
    }
  }
  return result;
}

async function runGap(name, action) {
  try {
    const details = await action();
    return { gap: name, completed: true, ...details };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`${name} stopped: ${message}`);
    return { gap: name, completed: false, error: message };
  }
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
    command,
    metadata: {
      mode: 'official_read_only_mcp_targeted_gaps',
      write_operations_allowed: false,
      requested_scope: [
        'creative_report_get',
        'page_get',
        'identity_video_get',
        'creative_portfolio_list_get',
        'file_music_get',
      ],
    },
  });
  currentRunStarted = true;
  const summary = {
    runId,
    startedAt: fetchedAt(),
    finishedAt: null,
    account: null,
    gaps: [],
    toolCounts: {},
    errors: [],
    warnings,
  };

  await withTikTokAdsMcp(async (client) => {
    const advertiserId = SG_ADS_ADVERTISER_ID;
    const accountResponse = await callAndStore({
      client,
      toolName: 'advertiser_info_get',
      args: { advertiser_ids: [advertiserId] },
      rowNames: ['list'],
    });
    if (!accountResponse.ok) {
      throw new Error(
        `advertiser_info_get failed: ${JSON.stringify(calls.at(-1))}`,
      );
    }
    const account = accountResponse.rows[0] ?? {};
    const timeZone =
      typeof account.timezone === 'string' ? account.timezone : null;
    const startDate = accountStartDate(account, timeZone);
    const today = timeZone
      ? dateInTimeZone(new Date(), timeZone)
      : new Date().toISOString().slice(0, 10);
    summary.account = {
      advertiser_id: advertiserId,
      timezone: timeZone,
      currency: account.currency ?? null,
      create_time: account.create_time ?? null,
      derived_start_date: startDate,
      report_end_date: today,
    };

    summary.gaps.push(
      await runGap('creative_report_get', async () => {
        if (!startDate) {
          throw new Error('Cannot derive account start date from official account');
        }
        return collectCreativeReport({
          client,
          advertiserId,
          startDate,
          endDate: today,
        });
      }),
    );

    if (creativeOnly) {
      return;
    }

    summary.gaps.push(
      await runGap('page_get', async () => {
        const result = {
          toolName: 'page_get',
          pagesFetched: 0,
          rows: 0,
          totalPage: null,
        };
        for (let page = 1; page <= 200; page += 1) {
          const response = await callAndStore({
            client,
            toolName: 'page_get',
            args: { advertiser_id: advertiserId, page, page_size: 100 },
            rowNames: ['list', 'page_list'],
          });
          result.pagesFetched += 1;
          if (!response.ok) {
            result.officialError = calls.at(-1);
            break;
          }
          result.rows += response.rows.length;
          const pages = totalPages(response.data);
          result.totalPage = pages;
          if (
            response.rows.length === 0 ||
            (pages !== null && page >= pages) ||
            (pages === null && response.rows.length < 100)
          ) {
            break;
          }
        }
        return result;
      }),
    );

    summary.gaps.push(
      await runGap('identity_video_get', async () => {
        const response = await callAndStore({
          client,
          toolName: 'identity_video_get',
          args: {
            advertiser_id: advertiserId,
            identity_id: '5eddbd96-be74-5c3b-9721-21aa4682a65e',
            identity_type: 'BC_AUTH_TT',
            identity_authorized_bc_id: '7296330014092607489',
            count: 20,
          },
          rowNames: ['video_list', 'list'],
        });
        return {
          toolName: 'identity_video_get',
          requests: 1,
          rows: response.rows.length,
          officialError: response.ok ? null : calls.at(-1),
        };
      }),
    );

    summary.gaps.push(
      await runGap('creative_portfolio_list_get:page2', async () => {
        const response = await callAndStore({
          client,
          toolName: 'creative_portfolio_list_get',
          args: { advertiser_id: advertiserId, page: 2 },
          rowNames: ['creative_portfolios'],
        });
        return {
          toolName: 'creative_portfolio_list_get',
          page: 2,
          requests: 1,
          rows: response.rows.length,
          officialError: response.ok ? null : calls.at(-1),
        };
      }),
    );

    summary.gaps.push(
      await runGap('file_music_get:pages2-8', async () => {
        const result = {
          toolName: 'file_music_get',
          requestedPages: [2, 3, 4, 5, 6, 7, 8],
          completedPages: [],
          rows: 0,
          officialError: null,
        };
        for (const page of result.requestedPages) {
          const response = await callAndStore({
            client,
            toolName: 'file_music_get',
            args: { advertiser_id: advertiserId, page },
            rowNames: ['musics'],
          });
          if (!response.ok) {
            result.officialError = calls.at(-1);
            break;
          }
          result.completedPages.push(page);
          result.rows += response.rows.length;
        }
        return result;
      }),
    );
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
      gapCount: summary.gaps.length,
      warningCount: warnings.length,
      errorCount: summary.errors.length,
      mode: 'official_read_only_mcp_targeted_gaps',
    },
  });
  const reportPath = path.join(
    projectRoot,
    'reports',
    `tiktok-ads-official-gaps-${runId}.json`,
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
      gaps: result.summary.gaps,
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
      // Preserve primary collection error below.
    }
  }
  process.stderr.write(
    `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
