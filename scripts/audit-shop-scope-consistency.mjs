import { closePool, getPool } from '../lib/postgres.mjs';

const scopeQueries = {
  dispatch_inbox_vs_business_dispatch: {
    sql: `SELECT count(*)::int AS total_rows,
                 count(*) FILTER (WHERE i.shop_id IS NOT NULL)::int AS scoped_rows,
                 count(*) FILTER (
                   WHERE (i.shop_id IS NOT NULL OR d.shop_id IS NOT NULL)
                     AND i.shop_id IS DISTINCT FROM d.shop_id
                 )::int AS mismatched_rows
            FROM tool_factory.dispatch_inbox i
            LEFT JOIN business_platform.dispatch_outbox d
              ON d.dispatch_id = i.dispatch_id`,
  },
  execution_job_vs_inbox: {
    sql: `SELECT count(*)::int AS total_rows,
                 count(*) FILTER (WHERE j.shop_id IS NOT NULL)::int AS scoped_rows,
                 count(*) FILTER (
                   WHERE (j.shop_id IS NOT NULL OR i.shop_id IS NOT NULL)
                     AND j.shop_id IS DISTINCT FROM i.shop_id
                 )::int AS mismatched_rows
            FROM tool_factory.execution_job j
            LEFT JOIN tool_factory.dispatch_inbox i
              ON i.inbox_id = j.inbox_id`,
  },
  execution_ledger_vs_job: {
    sql: `SELECT count(*)::int AS total_rows,
                 count(*) FILTER (WHERE l.shop_id IS NOT NULL)::int AS scoped_rows,
                 count(*) FILTER (
                   WHERE (l.shop_id IS NOT NULL OR j.shop_id IS NOT NULL)
                     AND l.shop_id IS DISTINCT FROM j.shop_id
                 )::int AS mismatched_rows
            FROM tool_factory.execution_ledger l
            LEFT JOIN tool_factory.execution_job j
              ON j.job_id = l.job_id`,
  },
  result_outbox_vs_inbox: {
    sql: `SELECT count(*)::int AS total_rows,
                 count(*) FILTER (WHERE r.shop_id IS NOT NULL)::int AS scoped_rows,
                 count(*) FILTER (
                   WHERE (r.shop_id IS NOT NULL OR i.shop_id IS NOT NULL)
                     AND r.shop_id IS DISTINCT FROM i.shop_id
                 )::int AS mismatched_rows
            FROM tool_factory.result_outbox r
            LEFT JOIN tool_factory.dispatch_inbox i
              ON i.dispatch_id = r.dispatch_id`,
  },
  operations_case_vs_signal: {
    sql: `SELECT count(*)::int AS total_rows,
                 count(*) FILTER (WHERE c.shop_id IS NOT NULL)::int AS scoped_rows,
                 count(*) FILTER (
                   WHERE (c.shop_id IS NOT NULL OR s.shop_id IS NOT NULL)
                     AND c.shop_id IS DISTINCT FROM s.shop_id
                 )::int AS mismatched_rows
            FROM operations.case_file c
            LEFT JOIN operations.signal s
              ON s.signal_id = c.signal_id`,
  },
};

async function main() {
  const pool = getPool();
  try {
    const entries = Object.entries(scopeQueries);
    const results = await Promise.all(entries.map(([, query]) => pool.query(query.sql)));
    const scopes = Object.fromEntries(
      entries.map(([name], index) => [name, results[index].rows[0]]),
    );

    const [openCases, openWorkOrders] = await Promise.all([
      pool.query(
        `SELECT c.case_id::text, c.status, c.shop_id,
                s.signal_id::text, s.shop_id AS signal_shop_id,
                s.category, s.idempotency_key, s.observed_at
           FROM operations.case_file c
           JOIN operations.signal s ON s.signal_id = c.signal_id
          WHERE c.status NOT IN ('resolved', 'closed')
          ORDER BY c.created_at, c.case_id`,
      ),
      pool.query(
        `SELECT work_order_id::text, dedupe_key, severity, category,
                stream_key, status, detected_at, occurrence_count
           FROM ops.work_order
          WHERE status NOT IN ('resolved', 'closed')
          ORDER BY severity, detected_at`,
      ),
    ]);

    const mismatches = Object.entries(scopes)
      .filter(([, result]) => result.mismatched_rows !== 0)
      .map(([name, result]) => ({ name, ...result }));

    process.stdout.write(`${JSON.stringify({
      ok: mismatches.length === 0,
      checked_at: new Date().toISOString(),
      read_only: true,
      scopes,
      mismatches,
      open_cases: openCases.rows,
      open_work_orders: openWorkOrders.rows,
    })}\n`);
    if (mismatches.length !== 0) {
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.stack ?? error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
