import { closePool, getPool } from '../lib/postgres.mjs';

const runId = process.argv[2] ?? null;
let exitCode = 0;

try {
  const pool = getPool();
  const runResult = await pool.query(
    `SELECT run_id, region, command, status, started_at, completed_at,
            metadata->>'profile' AS profile, error_message, metadata
     FROM meta.ingestion_run
     WHERE ($1::uuid IS NULL OR run_id = $1::uuid)
     ORDER BY started_at DESC
     LIMIT 1`,
    [runId],
  );
  if (runResult.rowCount !== 1) {
    throw new Error(runId ? `Ingestion run not found: ${runId}` : 'No runs found');
  }

  const run = runResult.rows[0];
  const scopeProgress = await pool.query(
    `SELECT count(*)::int AS attempted,
            count(*) FILTER (WHERE last_error IS NULL)::int AS succeeded,
            count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failed,
            max(last_attempt_at) AS last_attempt_at,
            max(last_success_at) AS last_success_at
     FROM ads.incremental_collection_state
     WHERE last_run_id = $1`,
    [run.run_id],
  );
  const callProgress = await pool.query(
    `SELECT count(*)::int AS calls,
            count(DISTINCT endpoint)::int AS endpoints,
            min(fetched_at) AS first_call_at,
            max(fetched_at) AS last_call_at
     FROM meta.api_response
     WHERE run_id = $1
       AND source_name LIKE 'tiktok_ads_official_mcp:%'`,
    [run.run_id],
  );
  const failures = await pool.query(
    `SELECT scope_key, last_error, last_attempt_at
     FROM ads.incremental_collection_state
     WHERE last_run_id = $1
       AND last_error IS NOT NULL
     ORDER BY last_attempt_at DESC
     LIMIT 10`,
    [run.run_id],
  );
  const latestCall = await pool.query(
    `SELECT endpoint, query_params->>'identity_id' AS identity_id,
            query_params->>'identity_type' AS identity_type,
            query_params->>'cursor' AS cursor, fetched_at
     FROM meta.api_response
     WHERE run_id = $1
       AND source_name LIKE 'tiktok_ads_official_mcp:%'
     ORDER BY fetched_at DESC
     LIMIT 1`,
    [run.run_id],
  );

  process.stdout.write(`${JSON.stringify({
    run: {
      run_id: run.run_id,
      command: run.command,
      profile: run.profile,
      status: run.status,
      started_at: run.started_at,
      completed_at: run.completed_at,
      error_message: run.error_message,
      metadata: run.metadata,
    },
    scopeProgress: scopeProgress.rows[0],
    callProgress: callProgress.rows[0],
    latestCall: latestCall.rows[0] ?? null,
    failures: failures.rows,
  })}\n`);
} catch (error) {
  exitCode = 1;
  process.stderr.write(`${error?.message ?? error}\n`);
} finally {
  await closePool();
}
process.exitCode = exitCode;
