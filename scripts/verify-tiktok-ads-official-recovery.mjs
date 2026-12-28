import crypto from 'node:crypto';
import { finishRun, registerResponseManifest, startRun } from '../lib/manifest-registry.mjs';
import { storeResponseObject } from '../lib/object-store.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  assertReadOnlyTool,
  withTikTokAdsMcp,
} from '../lib/tiktok-ads-mcp-client.mjs';

const defaultTools = [
  'report_integrated_get',
  'gmv_max_report_get',
  'creative_report_get',
  'identity_video_get',
];
const runRequested = process.argv.includes('--run');
const onlyFailures = process.argv.includes('--only-failures');
const toolArgument = process.argv.find((argument) => argument.startsWith('--tools='));
const tools = toolArgument
  ? toolArgument
      .slice('--tools='.length)
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
  : defaultTools;
const runId = crypto.randomUUID();

function mcpText(result) {
  return Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n')
    : '';
}

function parseResponse(text) {
  try {
    return { parsed: JSON.parse(text), parseError: null };
  } catch (error) {
    return {
      parsed: null,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

function countRows(data) {
  if (Array.isArray(data)) return data.length;
  if (!data || typeof data !== 'object') return 0;
  for (const key of ['list', 'items', 'videos', 'video_list', 'rows']) {
    if (Array.isArray(data[key])) return data[key].length;
  }
  let largest = 0;
  for (const value of Object.values(data)) {
    if (Array.isArray(value)) largest = Math.max(largest, value.length);
  }
  return largest;
}

function verificationArguments(toolName, sourceArguments) {
  const args = { ...sourceArguments };
  if (toolName !== 'identity_video_get' && Object.hasOwn(args, 'page')) {
    args.page = 1;
  }
  if (
    toolName === 'identity_video_get' &&
    Number.isFinite(Number(args.count)) &&
    Number(args.count) > 1
  ) {
    args.count = 1;
  }
  return args;
}

async function loadCandidates(pool) {
  if (tools.length === 0) return [];
  const sourceNames = tools.map((toolName) => `tiktok_ads_official_mcp:${toolName}`);
  const result = await pool.query(
    `WITH ranked AS (
       SELECT endpoint,
              run_id,
              api_code,
              api_message,
              query_params,
              fetched_at,
              api_code = 0 AS prior_success,
              row_number() OVER (
                PARTITION BY endpoint, api_code = 0
                ORDER BY fetched_at DESC
              ) AS rn
         FROM meta.api_response
        WHERE source_name = ANY($1::text[])
          AND jsonb_typeof(query_params) = 'object'
     )
     SELECT endpoint, run_id::text AS run_id, api_code, api_message,
            query_params, fetched_at, prior_success
       FROM ranked
      WHERE rn = 1
      ORDER BY endpoint, prior_success DESC`,
    [sourceNames],
  );
  const byTool = new Map();
  for (const row of result.rows) {
    const toolName = row.endpoint.split('/').at(-1);
    if (!byTool.has(toolName) || row.prior_success) {
      byTool.set(toolName, row);
    }
  }
  return tools.map((toolName) => {
    const row = byTool.get(toolName);
    if (!row) {
      return {
        toolName,
        source: 'generated_minimal_request',
        sourceRunId: null,
        sourceFetchedAt: null,
        sourceApiCode: null,
        args: {},
      };
    }
    return {
      toolName,
      source: row.prior_success
        ? 'official_success_replay'
        : 'official_error_retry',
      sourceRunId: row.run_id,
      sourceFetchedAt: row.fetched_at,
      sourceApiCode: row.api_code,
      args: verificationArguments(toolName, row.query_params),
    };
  });
}

async function loadFailedTools(pool) {
  if (tools.length === 0) return new Set();
  const result = await pool.query(
    `SELECT DISTINCT ON (t.tool_name)
            t.tool_name,
            t.status
       FROM ads.official_tool_run t
       JOIN meta.ingestion_run r ON r.run_id = t.run_id
      WHERE t.tool_name = ANY($1::text[])
      ORDER BY t.tool_name,
               r.started_at DESC,
               r.completed_at DESC NULLS LAST,
               t.latest_fetched_at DESC NULLS LAST,
               r.run_id::text DESC`,
    [tools],
  );
  return new Set(
    result.rows
      .filter((row) => row.status === 'error')
      .map((row) => row.tool_name),
  );
}

async function recordToolRun({
  toolName,
  status,
  requestCount,
  responseCount,
  rowCount,
  lastApiCode,
  lastApiMessage,
  latestFetchedAt,
  metadata,
}) {
  await withTransaction(async (client) =>
    client.query(
      `INSERT INTO ads.official_tool_run
         (run_id, tool_name, status, request_count, response_count, row_count,
          last_api_code, last_api_message, latest_fetched_at, metadata)
       VALUES
         ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::jsonb)`,
      [
        runId,
        toolName,
        status,
        requestCount,
        responseCount,
        rowCount,
        lastApiCode,
        lastApiMessage,
        latestFetchedAt,
        JSON.stringify(metadata),
      ],
    ),
  );
}

const pool = getPool();
let overallStatus = 'succeeded';
try {
  const failedTools = onlyFailures ? await loadFailedTools(pool) : null;
  const candidates = (await loadCandidates(pool)).filter(
    (candidate) => failedTools === null || failedTools.has(candidate.toolName),
  );
  if (candidates.length === 0) {
    process.stdout.write(
      `${JSON.stringify({
        mode: runRequested ? 'run' : 'plan',
        requests: 0,
        skipped: true,
        reason: onlyFailures ? 'no_failed_official_ads_tools' : 'no_candidates',
      })}\n`,
    );
  } else if (!runRequested) {
    process.stdout.write(
      `${JSON.stringify({
        mode: 'plan',
        requests: candidates.length,
        candidates: candidates.map((candidate) => ({
          toolName: candidate.toolName,
          source: candidate.source,
          sourceRunId: candidate.sourceRunId,
          sourceApiCode: candidate.sourceApiCode,
          page: candidate.args.page ?? null,
          pageSize: candidate.args.page_size ?? null,
          count: candidate.args.count ?? null,
        })),
      })}\n`,
    );
  } else {
    for (const candidate of candidates) assertReadOnlyTool(candidate.toolName);
    await startRun({
      runId,
      region: 'SG',
      command: 'node scripts/verify-tiktok-ads-official-recovery.mjs --run',
      metadata: {
        verificationOnly: true,
        purpose: 'verify_official_ads_tool_recovery',
        tools,
      },
    });

    const results = [];
    await withTikTokAdsMcp(async (client) => {
      for (const candidate of candidates) {
        const startedAt = Date.now();
        let result;
        try {
          result = await client.callTool(candidate.toolName, candidate.args);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const fetchedAt = new Date().toISOString();
          await recordToolRun({
            toolName: candidate.toolName,
            status: 'error',
            requestCount: 1,
            responseCount: 0,
            rowCount: 0,
            lastApiCode: null,
            lastApiMessage: message,
            latestFetchedAt: fetchedAt,
            metadata: {
              purpose: 'official_recovery_verification',
              verificationOnly: true,
              source: candidate.source,
              sourceRunId: candidate.sourceRunId,
              sourceFetchedAt: candidate.sourceFetchedAt,
              sourceApiCode: candidate.sourceApiCode,
            },
          });
          results.push({
            toolName: candidate.toolName,
            ok: false,
            apiCode: null,
            apiMessage: message,
            rows: 0,
          });
          continue;
        }

        const text = mcpText(result);
        const bytes = Buffer.from(text, 'utf8');
        const { parsed, parseError } = parseResponse(text);
        const apiCode =
          parsed && Object.hasOwn(parsed, 'code') ? parsed.code : null;
        const apiMessage =
          parsed && typeof parsed.message === 'string'
            ? parsed.message
            : parseError;
        const requestId =
          parsed && typeof parsed.request_id === 'string'
            ? parsed.request_id
            : null;
        const fetchedAt = new Date().toISOString();
        const storedObject = storeResponseObject({
          bytes,
          endpoint: `mcp://tiktok_ads/${candidate.toolName}`,
          method: 'GET',
          query: candidate.args,
          body: null,
          httpStatus: 200,
          apiCode,
          apiMessage,
          requestId,
          fetchedAtUtc: fetchedAt,
          durationMs: Date.now() - startedAt,
          attempt: 1,
          runId,
          region: null,
          shopId: null,
          source: `tiktok_ads_official_mcp:${candidate.toolName}`,
        });
        await registerResponseManifest(storedObject);
        const ok = parsed !== null && parseError === null && apiCode === 0;
        const rowCount = ok ? countRows(parsed?.data) : 0;
        await recordToolRun({
          toolName: candidate.toolName,
          status: ok ? 'succeeded' : 'error',
          requestCount: 1,
          responseCount: 1,
          rowCount,
          lastApiCode: apiCode,
          lastApiMessage: apiMessage,
          latestFetchedAt: fetchedAt,
          metadata: {
            purpose: 'official_recovery_verification',
            verificationOnly: true,
            source: candidate.source,
            sourceRunId: candidate.sourceRunId,
            sourceFetchedAt: candidate.sourceFetchedAt,
            sourceApiCode: candidate.sourceApiCode,
            requestOutcomes: {
              successCount: ok ? 1 : 0,
              errorCount: ok ? 0 : 1,
              lastOk: ok,
            },
          },
        });
        results.push({
          toolName: candidate.toolName,
          ok,
          apiCode,
          apiMessage,
          rows: rowCount,
        });
      }
    });

    const failed = results.filter((result) => !result.ok).length;
    overallStatus =
      failed === 0 ? 'succeeded' : failed === results.length ? 'failed' : 'partial';
    await finishRun({
      runId,
      status: overallStatus,
      errorMessage:
        failed === 0
          ? null
          : `${failed} official Ads recovery verification request(s) failed`,
      metadata: {
        verificationOnly: true,
        verified: results.length - failed,
        failed,
      },
    });
    process.stdout.write(
      `${JSON.stringify({
        mode: 'run',
        runId,
        status: overallStatus,
        results,
      })}\n`,
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (runRequested) {
    await finishRun({
      runId,
      status: 'failed',
      errorMessage: message,
      metadata: { verificationOnly: true },
    });
  }
  throw error;
} finally {
  await closePool();
}
