import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { finishRun, startRun } from '../lib/manifest-registry.mjs';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { platformRoot, projectRoot } from '../lib/runtime.mjs';
import { recordHash } from '../lib/transform.mjs';

const runId = crypto.randomUUID();
const startedAt = new Date().toISOString();
const command = 'node scripts/reindex-tiktok-ads-official.mjs';
let runStarted = false;

const targets = new Map([
  [
    'mcp://tiktok_ads/ad_review_info_get',
    [
      {
        path: ['ad_review_map'],
        selector: 'map_values',
        recordType: 'ad_review_info_get:ad_review_map',
      },
    ],
  ],
  [
    'mcp://tiktok_ads/adgroup_review_info_get',
    [
      {
        path: ['ad_group_review_map'],
        selector: 'map_values',
        recordType: 'adgroup_review_info_get:ad_group_review_map',
      },
      {
        path: ['ad_review_map'],
        selector: 'nested_map_values',
        recordType: 'adgroup_review_info_get:ad_review_map',
      },
    ],
  ],
  [
    'mcp://tiktok_ads/campaign_gmv_max_info_get',
    [{ path: [], selector: 'root', recordType: 'campaign_gmv_max_info_get' }],
  ],
  [
    'mcp://tiktok_ads/store_list_get',
    [{ path: ['stores'], selector: 'array', recordType: 'store_list_get' }],
  ],
  [
    'mcp://tiktok_ads/bc_balance_get',
    [{ path: [], selector: 'root', recordType: 'bc_balance_get' }],
  ],
  [
    'mcp://tiktok_ads/creative_portfolio_list_get',
    [
      {
        path: ['creative_portfolios'],
        selector: 'array',
        recordType: 'creative_portfolio_list_get',
      },
    ],
  ],
  [
    'mcp://tiktok_ads/dmp_custom_audience_list_get',
    [{ path: ['list'], selector: 'array', recordType: 'dmp_custom_audience_list_get' }],
  ],
  [
    'mcp://tiktok_ads/file_music_get',
    [{ path: ['musics'], selector: 'array', recordType: 'file_music_get' }],
  ],
  [
    'mcp://tiktok_ads/pixel_list_get',
    [{ path: ['pixels'], selector: 'array', recordType: 'pixel_list_get' }],
  ],
  [
    'mcp://tiktok_ads/smart_plus_campaign_quota_get',
    [{ path: [], selector: 'root', recordType: 'smart_plus_campaign_quota_get' }],
  ],
  [
    'mcp://tiktok_ads/app_list_get',
    [{ path: ['apps'], selector: 'array', recordType: 'app_list_get' }],
  ],
  [
    'mcp://tiktok_ads/dmp_saved_audience_list_get',
    [
      {
        path: ['saved_audiences'],
        selector: 'array',
        recordType: 'dmp_saved_audience_list_get',
      },
    ],
  ],
  [
    'mcp://tiktok_ads/file_image_ad_search',
    [{ path: ['list'], selector: 'array', recordType: 'file_image_ad_search' }],
  ],
  [
    'mcp://tiktok_ads/smart_plus_ad_get',
    [{ path: ['list'], selector: 'array', recordType: 'smart_plus_ad_get' }],
  ],
  [
    'mcp://tiktok_ads/smart_plus_adgroup_get',
    [{ path: ['list'], selector: 'array', recordType: 'smart_plus_adgroup_get' }],
  ],
  [
    'mcp://tiktok_ads/smart_plus_campaign_get',
    [{ path: ['list'], selector: 'array', recordType: 'smart_plus_campaign_get' }],
  ],
]);

function valueAtPath(data, segments) {
  let value = data;
  for (const segment of segments) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    value = value[segment];
  }
  return value;
}

function extractRows(data, target) {
  const value = valueAtPath(data, target.path);
  if (target.selector === 'root') {
    return value && typeof value === 'object' && !Array.isArray(value) ? [value] : [];
  }
  if (target.selector === 'array') {
    return Array.isArray(value) ? value : [];
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }
  if (target.selector === 'map_values') {
    return Object.values(value).filter(
      (item) => item && typeof item === 'object' && !Array.isArray(item),
    );
  }
  if (target.selector === 'nested_map_values') {
    const rows = [];
    for (const nested of Object.values(value)) {
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
        continue;
      }
      for (const row of Object.values(nested)) {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          rows.push(row);
        }
      }
    }
    return rows;
  }
  throw new Error(`Unsupported selector: ${target.selector}`);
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
  return parts.length > 0 ? parts.join('|') : `sha256:${recordHash(row)}`;
}

function uniqueRows(rows) {
  const unique = new Map();
  for (const row of rows) {
    const recordKey = recordKeyFor(row);
    const hash = recordHash(row);
    unique.set(`${recordKey}|${hash}`, { recordKey, hash, row });
  }
  return [...unique.values()];
}

async function insertRows({
  sourceRunId,
  toolName,
  recordType,
  rows,
  sourceObjectSha256,
  fetchedAt,
}) {
  const values = uniqueRows(rows);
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
        sourceRunId,
        toolName,
        recordType,
        item.recordKey,
        item.hash,
        sourceObjectSha256,
        fetchedAt,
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
  return { rows: values.length, inserted, alreadyPresent: values.length - inserted };
}

function pageInfoFor(data) {
  const info = data?.page_info;
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    return null;
  }
  return {
    page: info.page ?? null,
    pageSize: info.page_size ?? null,
    totalPage: info.total_page ?? null,
    totalNumber: info.total_number ?? null,
  };
}

try {
  await startRun({
    runId,
    region: 'ZZ',
    command,
    metadata: {
      mode: 'offline_official_response_reindex',
      api_requests_made: 0,
      write_operations_allowed: false,
    },
  });
  runStarted = true;

  const responsesResult = await withTransaction(async (client) =>
    client.query(
      `SELECT r.event_id,
              r.run_id::text,
              r.endpoint,
              r.api_code,
              r.object_sha256,
              r.fetched_at,
              s.object_rel_path
       FROM meta.api_response r
       JOIN meta.source_object s ON s.sha256 = r.object_sha256
       JOIN meta.ingestion_run i ON i.run_id = r.run_id
       WHERE r.source_name LIKE 'tiktok_ads_official_mcp:%'
         AND r.api_code = 0
         AND i.command IN (
           'node scripts/collect-tiktok-ads-official.mjs',
           'node scripts/collect-tiktok-ads-official-supplement.mjs'
         )
       ORDER BY r.fetched_at, r.event_id`,
    ),
  );

  const byEndpointRun = new Map();
  let responsesScanned = 0;
  let configuredResponses = 0;

  for (const response of responsesResult.rows) {
    responsesScanned += 1;
    const endpointTargets = targets.get(response.endpoint);
    if (!endpointTargets) {
      continue;
    }
    configuredResponses += 1;

    const absolutePath = path.resolve(platformRoot, response.object_rel_path);
    if (!absolutePath.startsWith(`${platformRoot}${path.sep}`)) {
      throw new Error(`Object path escapes platform root: ${response.object_rel_path}`);
    }
    const bytes = fs.readFileSync(absolutePath);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== response.object_sha256) {
      throw new Error(`Immutable object hash mismatch: ${response.object_sha256}`);
    }
    const parsed = JSON.parse(bytes.toString('utf8'));
    const data = parsed.data ?? null;

    for (const target of endpointTargets) {
      const rows = extractRows(data, target);
      const toolName = response.endpoint.replace('mcp://tiktok_ads/', '');
      const key = [
        response.run_id,
        response.endpoint,
        response.api_code,
        target.recordType,
        target.selector,
        target.path.join('.'),
      ].join('|');
      if (!byEndpointRun.has(key)) {
        byEndpointRun.set(key, {
          sourceRunId: response.run_id,
          endpoint: response.endpoint,
          toolName,
          recordType: target.recordType,
          selector: target.selector,
          path: target.path,
          successResponses: 0,
          rowsExtracted: 0,
          recordsInserted: 0,
          recordsAlreadyPresent: 0,
          pageInfo: [],
        });
      }
      const summary = byEndpointRun.get(key);
      summary.successResponses += 1;
      if (summary.pageInfo.length < 20) {
        const pageInfo = pageInfoFor(data);
        if (pageInfo) {
          summary.pageInfo.push(pageInfo);
        }
      }
      if (rows.length === 0) {
        continue;
      }
      const result = await insertRows({
        sourceRunId: response.run_id,
        toolName,
        recordType: target.recordType,
        rows,
        sourceObjectSha256: response.object_sha256,
        fetchedAt: response.fetched_at,
      });
      summary.rowsExtracted += result.rows;
      summary.recordsInserted += result.inserted;
      summary.recordsAlreadyPresent += result.alreadyPresent;
    }
  }

  const targetsSummary = [...byEndpointRun.values()]
    .map((item) => ({
      ...item,
      pageInfo:
        item.pageInfo.length === 0
          ? []
          : [
              {
                responsesWithPageInfo: item.pageInfo.length,
                pages: [...new Set(item.pageInfo.map((info) => info.page))],
                pageSizes: [...new Set(item.pageInfo.map((info) => info.pageSize))],
                totalPages: [...new Set(item.pageInfo.map((info) => info.totalPage))],
                totalNumbers: [...new Set(item.pageInfo.map((info) => info.totalNumber))],
              },
            ],
    }))
    .sort((left, right) =>
      `${left.endpoint}|${left.recordType}`.localeCompare(
        `${right.endpoint}|${right.recordType}`,
      ),
    );
  const totals = targetsSummary.reduce(
    (summary, item) => ({
      rowsExtracted: summary.rowsExtracted + item.rowsExtracted,
      recordsInserted: summary.recordsInserted + item.recordsInserted,
      recordsAlreadyPresent:
        summary.recordsAlreadyPresent + item.recordsAlreadyPresent,
    }),
    { rowsExtracted: 0, recordsInserted: 0, recordsAlreadyPresent: 0 },
  );
  const sourceRunIds = [...new Set(responsesResult.rows.map((row) => row.run_id))].sort();
  const report = {
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    command,
    mode: 'offline_official_response_reindex',
    apiRequestsMade: 0,
    writeOperationsAllowed: false,
    sourceRunIds,
    responsesScanned,
    configuredResponses,
    totals,
    targets: targetsSummary,
  };
  const reportPath = path.join(
    projectRoot,
    'reports',
    `tiktok-ads-official-index-repair-${runId}.json`,
  );
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: {
      mode: 'offline_official_response_reindex',
      api_requests_made: 0,
      responses_scanned: responsesScanned,
      configured_responses: configuredResponses,
      ...totals,
      report_rel_path: path
        .relative(projectRoot, reportPath)
        .split(path.sep)
        .join('/'),
    },
  });
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      runId,
      report: path.relative(projectRoot, reportPath).split(path.sep).join('/'),
      apiRequestsMade: 0,
      responsesScanned,
      configuredResponses,
      totals,
      targets: targetsSummary.map((item) => ({
        toolName: item.toolName,
        recordType: item.recordType,
        successResponses: item.successResponses,
        rowsExtracted: item.rowsExtracted,
        recordsInserted: item.recordsInserted,
        recordsAlreadyPresent: item.recordsAlreadyPresent,
        pageInfo: item.pageInfo,
      })),
    })}\n`,
  );
} catch (error) {
  if (runStarted) {
    await finishRun({
      runId,
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
      metadata: {
        mode: 'offline_official_response_reindex',
        api_requests_made: 0,
      },
    });
  }
  process.stderr.write(
    `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
