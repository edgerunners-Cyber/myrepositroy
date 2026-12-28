import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';
import { SG_ADS_ADVERTISER_ID } from '../lib/tiktok-ads-target.mjs';

const MAX_RESPONSES_PER_SCOPE = 12;

function rowList(data) {
  for (const key of ['video_list', 'list', 'videos', 'items', 'rows']) {
    if (Array.isArray(data?.[key])) {
      return data[key];
    }
  }
  return [];
}

function readResponse(response) {
  const absolutePath = path.resolve(platformRoot, response.object_rel_path);
  if (!absolutePath.startsWith(`${platformRoot}${path.sep}`)) {
    throw new Error(
      `Object path escapes platform root: ${response.object_rel_path}`,
    );
  }
  const text = fs.readFileSync(absolutePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      runId: response.run_id,
      fetchedAt: response.fetched_at,
      apiCode: response.api_code,
      apiMessage: response.api_message,
      itemType: response.query_params?.item_type ?? 'VIDEO',
      requestedCursor: response.query_params?.cursor ?? null,
      returnedCursor: null,
      hasMore: null,
      rowCount: 0,
      itemIds: [],
      responseFormat: /rate limit exceeded|too many requests/i.test(text)
        ? 'official_rate_limit_text'
        : 'non_json_text',
    };
  }
  const data = parsed?.data ?? parsed?.result?.data ?? {};
  const rows = rowList(data);
  return {
    runId: response.run_id,
    fetchedAt: response.fetched_at,
    apiCode: response.api_code,
    apiMessage: response.api_message,
    itemType: response.query_params?.item_type ?? 'VIDEO',
    requestedCursor: response.query_params?.cursor ?? null,
    returnedCursor: data.cursor ?? data.next_cursor ?? null,
    hasMore:
      typeof data.has_more === 'boolean'
        ? data.has_more
        : data.page_info?.has_more ?? null,
    rowCount: rows.length,
    itemIds: rows
      .slice(0, 3)
      .map((row) => String(row.item_id ?? row.video_id ?? row.id ?? '')),
  };
}

const pool = getPool();
try {
  const [states, responses] = await Promise.all([
    pool.query(
      `SELECT scope_key, scope, last_attempt_at, last_success_at,
              consecutive_failures, last_error, metadata
         FROM ads.incremental_collection_state
        WHERE advertiser_id = $1
          AND tool_name = 'identity_video_get'
        ORDER BY consecutive_failures DESC, last_attempt_at DESC`,
      [SG_ADS_ADVERTISER_ID],
    ),
    pool.query(
      `WITH ranked AS (
         SELECT r.run_id, r.query_params, r.api_code, r.api_message,
                r.fetched_at, s.object_rel_path,
                row_number() OVER (
                  PARTITION BY
                    r.query_params->>'identity_id',
                    r.query_params->>'identity_type',
                    coalesce(r.query_params->>'item_type', 'VIDEO')
                  ORDER BY r.fetched_at DESC
                ) AS rn
           FROM meta.api_response r
           JOIN meta.source_object s ON s.sha256 = r.object_sha256
          WHERE r.source_name LIKE
                'tiktok_ads_official_mcp:identity_video_get%'
            AND r.query_params->>'advertiser_id' = $1
       )
       SELECT run_id::text, query_params, api_code, api_message,
              fetched_at, object_rel_path
         FROM ranked
        WHERE rn <= $2
        ORDER BY query_params->>'identity_id', fetched_at DESC`,
      [SG_ADS_ADVERTISER_ID, MAX_RESPONSES_PER_SCOPE],
    ),
  ]);

  const byScope = new Map();
  for (const response of responses.rows) {
    const key =
      `${response.query_params?.identity_id ?? 'unknown'}:` +
      `${response.query_params?.identity_type ?? 'unknown'}:` +
      `${response.query_params?.item_type ?? 'VIDEO'}`;
    if (!byScope.has(key)) {
      byScope.set(key, []);
    }
    byScope.get(key).push(readResponse(response));
  }

  const scopes = states.rows.map((state) => ({
    scopeKey: state.scope_key,
    identityId: state.scope?.identityId ?? null,
    identityType: state.scope?.identityType ?? null,
    itemType: state.scope?.itemType ?? 'VIDEO',
    consecutiveFailures: state.consecutive_failures,
    lastAttemptAt: state.last_attempt_at,
    lastSuccessAt: state.last_success_at,
    lastError: state.last_error,
    checkpoint: state.metadata?.cursor_checkpoint ?? null,
    identityAvailability: state.metadata?.identityAvailability ?? null,
    recentResponses:
      byScope.get(
        `${state.scope?.identityId}:${state.scope?.identityType}:` +
        `${state.scope?.itemType ?? 'VIDEO'}`,
      ) ?? [],
  }));

  const suspiciousEmptyTimeCursor = scopes.flatMap((scope) =>
    scope.recentResponses
      .filter(
        (response) =>
          ['BC_AUTH_TT', 'TT_USER'].includes(scope.identityType) &&
          response.rowCount === 0 &&
          response.hasMore === true,
      )
      .map((response) => ({
        scopeKey: scope.scopeKey,
        itemType: scope.itemType,
        runId: response.runId,
        fetchedAt: response.fetchedAt,
        requestedCursor: response.requestedCursor,
        returnedCursor: response.returnedCursor,
      })),
  );

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      readOnly: true,
      advertiserId: SG_ADS_ADVERTISER_ID,
      contract:
        'BC_AUTH_TT/TT_USER cursor is the last returned item time; ' +
        'AUTH_CODE cursor is the next-page token; VIDEO and CAROUSEL are ' +
        'independent scopes',
      suspiciousEmptyTimeCursorCount: suspiciousEmptyTimeCursor.length,
      suspiciousEmptyTimeCursor,
      scopes,
    }, null, 2)}\n`,
  );
} finally {
  await closePool();
}
