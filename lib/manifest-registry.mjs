import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withTransaction } from './postgres.mjs';
import { platformRoot } from './runtime.mjs';

function sanitizeQuery(query) {
  const safe = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (/token|sign|secret|password|authorization|cookie/i.test(key)) {
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

export async function registerResponseManifest(manifest) {
  const absoluteObjectPath = path.resolve(platformRoot, manifest.objectPath);
  if (!absoluteObjectPath.startsWith(`${platformRoot}${path.sep}`)) {
    throw new Error(`Object path escapes platform root: ${manifest.objectPath}`);
  }
  const bytes = fs.readFileSync(absoluteObjectPath);
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== manifest.objectSha256 || bytes.length !== manifest.byteSize) {
    throw new Error(`Immutable object verification failed: ${manifest.objectSha256}`);
  }
  const objectRelPath = path
    .relative(platformRoot, absoluteObjectPath)
    .split(path.sep)
    .join('/');

  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO meta.source_object
         (sha256, object_rel_path, byte_size, content_type)
       VALUES ($1, $2, $3, 'application/json')
       ON CONFLICT (sha256) DO NOTHING`,
      [manifest.objectSha256, objectRelPath, manifest.byteSize],
    );
    const result = await client.query(
      `INSERT INTO meta.api_response
         (event_id, object_sha256, run_id, region, shop_id, source_name,
          request_method, endpoint, query_params, request_body, fetched_at,
          duration_ms, attempt, http_status, api_code, api_message, request_id)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11,
          $12, $13, $14, $15, $16, $17)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [
        manifest.eventId,
        manifest.objectSha256,
        manifest.runId ?? null,
        manifest.region ?? null,
        manifest.shopId ?? null,
        manifest.source ?? null,
        manifest.request?.method ?? 'GET',
        manifest.request?.endpoint ?? '',
        JSON.stringify(sanitizeQuery(manifest.request?.query)),
        manifest.request?.body === null || manifest.request?.body === undefined
          ? null
          : JSON.stringify(manifest.request.body),
        new Date(manifest.fetchedAtUtc),
        manifest.durationMs ?? null,
        manifest.attempt ?? null,
        manifest.response?.httpStatus ?? 0,
        manifest.response?.apiCode ?? null,
        manifest.response?.apiMessage ?? null,
        manifest.response?.requestId ?? null,
      ],
    );
    if (manifest.runId) {
      await client.query(
        `UPDATE meta.ingestion_run
            SET metadata = metadata || jsonb_build_object(
                  'heartbeat_at', $2::text,
                  'last_api_at', $2::text,
                  'last_api_endpoint', $3::text,
                  'last_api_http_status', $4::int,
                  'last_api_code', $5::text
                )
          WHERE run_id = $1::uuid
            AND status = 'running'`,
        [
          manifest.runId,
          manifest.fetchedAtUtc,
          manifest.request?.endpoint ?? '',
          manifest.response?.httpStatus ?? 0,
          manifest.response?.apiCode === null ||
          manifest.response?.apiCode === undefined
            ? null
            : String(manifest.response.apiCode),
        ],
      );
    }
    return result.rowCount === 1;
  });
}

export async function startRun({ runId, region, command, metadata = {} }) {
  const runMetadata = {
    pid: process.pid,
    heartbeat_at: new Date().toISOString(),
    ...metadata,
  };
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO meta.ingestion_run
         (run_id, region, command, status, started_at, metadata)
       VALUES ($1, $2, $3, 'running', now(), $4::jsonb)`,
      [runId, region, command, JSON.stringify(runMetadata)],
    );
  });
}

export async function finishRun({ runId, status, errorMessage = null, metadata }) {
  const finalMetadata = {
    ...(metadata ?? {}),
    heartbeat_at: new Date().toISOString(),
  };
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE meta.ingestion_run
       SET status = $2,
           completed_at = now(),
           error_message = $3,
           metadata = CASE
             WHEN $4::jsonb IS NULL THEN metadata
             ELSE metadata || $4::jsonb
           END
       WHERE run_id = $1`,
      [
        runId,
        status,
        errorMessage,
        JSON.stringify(finalMetadata),
      ],
    );
  });
}
