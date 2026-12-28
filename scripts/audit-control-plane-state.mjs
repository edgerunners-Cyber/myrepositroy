import { closePool, getPool } from '../lib/postgres.mjs';

let exitCode = 0;
try {
  const pool = getPool();
  const [runGroups, runningRuns, recentRuns, scopedRunHealth, workOrders, openCases] = await Promise.all([
    pool.query(
      `SELECT command, status, count(*)::int AS runs,
              min(started_at) AS first_started_at,
              max(completed_at) AS last_completed_at
         FROM meta.ingestion_run
        WHERE started_at > now() - interval '14 days'
        GROUP BY command, status
        ORDER BY last_completed_at DESC NULLS LAST, command`,
    ),
    pool.query(
      `SELECT run_id, region, command, status, started_at,
              metadata->>'profile' AS profile,
              metadata->>'shopId' AS shop_id,
              coalesce(
                metadata->>'advertiser_id',
                metadata#>>'{account,advertiser_id}'
              ) AS advertiser_id
         FROM meta.ingestion_run
        WHERE status = 'running'
        ORDER BY started_at`,
    ),
    pool.query(
      `SELECT run_id, region, command, status, started_at, completed_at,
              metadata->>'profile' AS profile,
              metadata->>'shopId' AS shop_id,
              coalesce(
                metadata->>'advertiser_id',
                metadata#>>'{account,advertiser_id}'
              ) AS advertiser_id,
              error_message
         FROM meta.ingestion_run
        WHERE status IN ('failed', 'partial')
          AND started_at > now() - interval '14 days'
        ORDER BY started_at DESC
        LIMIT 120`,
    ),
    pool.query(
      `WITH scoped AS (
         SELECT run_id, command, region, status, started_at, completed_at,
                metadata->>'profile' AS profile,
                metadata->>'shopId' AS shop_id,
                coalesce(
                  metadata->>'advertiser_id',
                  metadata#>>'{account,advertiser_id}'
                ) AS advertiser_id
           FROM meta.ingestion_run
          WHERE status IN ('succeeded', 'failed', 'partial')
            AND started_at > now() - interval '14 days'
       ),
       ranked AS (
         SELECT *,
                row_number() OVER (
                  PARTITION BY command, region,
                               coalesce(profile, ''),
                               coalesce(shop_id, ''),
                               coalesce(advertiser_id, '')
                  ORDER BY completed_at DESC NULLS LAST,
                           started_at DESC,
                           run_id DESC
                ) AS rank
           FROM scoped
       )
       SELECT run_id, command, region, profile, shop_id, advertiser_id,
              status, started_at, completed_at
         FROM ranked
        WHERE rank = 1 AND status IN ('failed', 'partial')
        ORDER BY completed_at`,
    ),
    pool.query(
      `SELECT work_order_id::text AS work_order_id, dedupe_key, severity,
              category, stream_key, status, title, summary, evidence,
              detected_at, last_seen_at, occurrence_count
         FROM ops.work_order
        WHERE status NOT IN ('resolved', 'closed')
        ORDER BY severity, detected_at`,
    ),
    pool.query(
      `SELECT c.case_id, c.status, c.resolution_code, c.created_at,
              s.category, s.idempotency_key, s.observed_at
         FROM operations.case_file c
         JOIN operations.signal s ON s.signal_id = c.signal_id
        WHERE c.status NOT IN ('resolved', 'closed')
        ORDER BY c.created_at, c.case_id`,
    ),
  ]);
  process.stdout.write(`${JSON.stringify({
    runGroups: runGroups.rows,
    runningRuns: runningRuns.rows,
    recentRuns: recentRuns.rows,
    scopedRunHealth: scopedRunHealth.rows,
    workOrders: workOrders.rows,
    openCases: openCases.rows,
  })}\n`);
} catch (error) {
  exitCode = 1;
  process.stderr.write(`${error?.stack ?? error}\n`);
} finally {
  await closePool();
}
process.exitCode = exitCode;
