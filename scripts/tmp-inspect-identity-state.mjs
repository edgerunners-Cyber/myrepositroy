import { closePool, getPool } from '../lib/postgres.mjs';

const pool = getPool();
try {
  const states = await pool.query(
    `SELECT scope_key, last_attempt_at, last_success_at, consecutive_failures,
            left(last_error, 180) AS err, metadata
       FROM ads.incremental_collection_state
      WHERE tool_name = 'identity_video_get'
      ORDER BY consecutive_failures DESC, last_success_at NULLS FIRST
      LIMIT 20`,
  );
  process.stdout.write(`${JSON.stringify(states.rows, null, 1)}\n`);
  const calls = await pool.query(
    `SELECT r.run_id::text, r.query_params, r.api_code, r.api_message,
            r.fetched_at, so.object_rel_path
       FROM meta.api_response r
       JOIN meta.source_object so ON so.sha256 = r.object_sha256
      WHERE r.source_name LIKE 'tiktok_ads_official_mcp:identity_video_get%'
        AND r.query_params->>'identity_id' = 'a57b703e-cc24-5d0a-9e35-502fc59e2fc1'
      ORDER BY r.fetched_at DESC
      LIMIT 10`,
  );
  process.stdout.write(`CALLS ${JSON.stringify(calls.rows, null, 1)}\n`);
} finally {
  await closePool();
}
