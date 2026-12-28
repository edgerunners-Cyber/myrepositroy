import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';
import { recordHash } from '../lib/transform.mjs';

const pool = getPool();
const credentialKeyPattern =
  /(?:^|_)(access_token|refresh_token|id_token|client_secret|app_secret|api_secret|password|authorization|cookie)(?:_|$)/i;
const credentialValuePattern =
  /(?:^|[?&;,\s])(access_token|refresh_token|id_token|client_secret|app_secret|api_secret|password|authorization|cookie)=/gi;

function scanCredentials(
  value,
  target = new Set(),
  {
    scanKeys = true,
    mediaSignatureParameters = new Set(),
    fieldName = null,
  } = {},
) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(credentialValuePattern)) {
      const name = match[1].toLowerCase();
      const isOfficialMediaSignatureParameter =
        name === 'refresh_token' &&
        (fieldName === 'profile_image' ||
          fieldName === 'poster_url' ||
          fieldName === 'video_cover_url') &&
        /^https?:\/\//i.test(value);
      const destination = isOfficialMediaSignatureParameter
        ? mediaSignatureParameters
        : target;
      destination.add(name);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      scanCredentials(item, target, {
        scanKeys,
        mediaSignatureParameters,
        fieldName,
      });
    }
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (scanKeys) {
      const match = credentialKeyPattern.exec(key);
      if (match) {
        target.add(match[1].toLowerCase());
      }
    }
    scanCredentials(child, target, {
      scanKeys,
      mediaSignatureParameters,
      fieldName: key,
    });
  }
}

const latestRunResult = await pool.query(
  `SELECT run_id, status, started_at, completed_at, metadata
   FROM meta.ingestion_run
   WHERE command IN (
     'node scripts/collect-tiktok-ads-official.mjs',
    'node scripts/collect-tiktok-ads-official-supplement.mjs',
    'node scripts/collect-tiktok-ads-official-gaps.mjs',
    'node scripts/verify-tiktok-ads-official-recovery.mjs --run'
   )
   ORDER BY started_at DESC
   LIMIT 1`,
);
const latestRun = latestRunResult.rows[0] ?? null;

const totalsResult = await pool.query(
  `SELECT
     (SELECT count(*)::int FROM ads.official_tool_run) AS tool_runs,
     (SELECT count(*)::int FROM ads.official_record_version) AS record_versions,
     (SELECT count(DISTINCT tool_name)::int
        FROM ads.official_tool_run) AS distinct_tools,
     (SELECT count(*)::int
        FROM meta.api_response
       WHERE source_name LIKE 'tiktok_ads_official_mcp:%') AS official_responses,
     (SELECT count(DISTINCT object_sha256)::int
        FROM meta.api_response
       WHERE source_name LIKE 'tiktok_ads_official_mcp:%') AS official_objects,
     (SELECT count(*)::int
        FROM ads.official_tool_run
       WHERE status = 'error') AS errored_tool_runs,
     (SELECT count(*)::int
        FROM ads.official_tool_run
       WHERE status = 'empty') AS empty_tool_runs`,
);
const totals = totalsResult.rows[0];

const recordRows = await pool.query(
  `SELECT run_id, tool_name, record_type, record_key, record_hash,
          source_object_sha256, payload
   FROM ads.official_record_version`,
);
let recordHashMismatches = 0;
let orphanRecordObjects = 0;
let recordsWithoutSameRunManifest = 0;
const credentialIndicators = new Set();
const mediaSignatureParameters = new Set();

for (const row of recordRows.rows) {
  if (recordHash(row.payload) !== row.record_hash) {
    recordHashMismatches += 1;
  }
  if (!/^[0-9a-f]{64}$/.test(row.source_object_sha256)) {
    orphanRecordObjects += 1;
  }
  const definitionOnly =
    row.tool_name === 'tool_get' || row.tool_name === 'tool_list';
  scanCredentials(row.payload, credentialIndicators, {
    scanKeys: !definitionOnly,
    mediaSignatureParameters,
  });
}

const recordLinkResult = await pool.query(
  `SELECT
     count(*) FILTER (
       WHERE NOT EXISTS (
         SELECT 1
         FROM meta.source_object o
         WHERE o.sha256 = r.source_object_sha256
       )
     )::int AS orphan_record_objects,
     count(*) FILTER (
       WHERE NOT EXISTS (
         SELECT 1
         FROM meta.api_response a
         WHERE a.run_id = r.run_id
           AND a.object_sha256 = r.source_object_sha256
           AND a.source_name = 'tiktok_ads_official_mcp:' || r.tool_name
       )
     )::int AS records_without_same_run_manifest
   FROM ads.official_record_version r`,
);
orphanRecordObjects = recordLinkResult.rows[0].orphan_record_objects;
recordsWithoutSameRunManifest =
  recordLinkResult.rows[0].records_without_same_run_manifest;

const toolCoverageResult = await pool.query(
  `WITH actual AS (
     SELECT run_id,
            split_part(endpoint, '/', -1) AS tool_name,
            count(*)::int AS response_count
     FROM meta.api_response
     WHERE source_name LIKE 'tiktok_ads_official_mcp:%'
     GROUP BY run_id, split_part(endpoint, '/', -1)
   ), active_run AS (
     SELECT run_id
     FROM meta.ingestion_run
     WHERE status = 'running'
   )
   SELECT count(*) FILTER (
            WHERE active_run.run_id IS NULL
          )::int AS response_count_mismatches,
          count(*) FILTER (
            WHERE active_run.run_id IS NOT NULL
          )::int AS active_run_response_count_gaps
   FROM ads.official_tool_run t
   FULL JOIN actual a
     ON a.run_id = t.run_id AND a.tool_name = t.tool_name
   LEFT JOIN active_run
     ON active_run.run_id = coalesce(t.run_id, a.run_id)
   WHERE coalesce(a.response_count, 0) <> coalesce(t.response_count, 0)`,
);

const objectRows = await pool.query(
  `SELECT o.sha256, o.object_rel_path, o.byte_size,
          string_agg(DISTINCT a.source_name, ',') AS source_names
   FROM meta.source_object o
   JOIN meta.api_response a ON a.object_sha256 = o.sha256
   WHERE a.source_name LIKE 'tiktok_ads_official_mcp:%'
   GROUP BY o.sha256, o.object_rel_path, o.byte_size`,
);
let objectHashMismatches = 0;
let objectSizeMismatches = 0;
for (const row of objectRows.rows) {
  const absolutePath = path.resolve(platformRoot, row.object_rel_path);
  if (!absolutePath.startsWith(`${platformRoot}${path.sep}`)) {
    objectHashMismatches += 1;
    continue;
  }
  const bytes = fs.readFileSync(absolutePath);
  const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== row.sha256) {
    objectHashMismatches += 1;
  }
  if (Number(row.byte_size) !== bytes.length) {
    objectSizeMismatches += 1;
  }
  const parsed = JSON.parse(bytes.toString('utf8'));
  const sourceNames = new Set(String(row.source_names).split(','));
  const definitionOnly =
    sourceNames.has('tiktok_ads_official_mcp:tool_get') ||
    sourceNames.has('tiktok_ads_official_mcp:tool_list');
  scanCredentials(parsed, credentialIndicators, {
    scanKeys: !definitionOnly,
    mediaSignatureParameters,
  });
}

const toolRunRows = await pool.query(
  `SELECT tool_name, status, request_count, response_count, row_count,
          last_api_code, last_api_message
   FROM ads.official_tool_run
   WHERE run_id = $1
   ORDER BY tool_name`,
  [latestRun?.run_id ?? null],
);

const ok =
  recordHashMismatches === 0 &&
  orphanRecordObjects === 0 &&
  recordsWithoutSameRunManifest === 0 &&
  toolCoverageResult.rows[0].response_count_mismatches === 0 &&
  objectHashMismatches === 0 &&
  objectSizeMismatches === 0 &&
  credentialIndicators.size === 0;

console.log(
  JSON.stringify({
    ok,
    latestRun: latestRun
      ? {
          runId: latestRun.run_id,
          status: latestRun.status,
          startedAt: latestRun.started_at,
          completedAt: latestRun.completed_at,
        }
      : null,
    totals,
    audit: {
      recordsChecked: recordRows.rowCount,
      recordHashMismatches,
      orphanRecordObjects,
      recordsWithoutSameRunManifest,
      responseCountMismatches:
        toolCoverageResult.rows[0].response_count_mismatches,
      activeRunResponseCountGaps:
        toolCoverageResult.rows[0].active_run_response_count_gaps,
      objectsChecked: objectRows.rowCount,
      objectHashMismatches,
      objectSizeMismatches,
      credentialIndicators: [...credentialIndicators].sort(),
      officialMediaSignatureParameters: [...mediaSignatureParameters].sort(),
    },
    latestToolRuns: toolRunRows.rows.map((row) => ({
      toolName: row.tool_name,
      status: row.status,
      requests: row.request_count,
      responses: row.response_count,
      rows: row.row_count,
      lastApiCode: row.last_api_code,
    })),
  }),
);
if (!ok) {
  process.exitCode = 1;
}
await closePool();
