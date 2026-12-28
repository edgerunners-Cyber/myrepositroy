import { closePool, withTransaction } from '../lib/postgres.mjs';

const runId = process.argv[2];
if (!runId) {
  throw new Error('usage: node scripts/inspect-tiktok-ads-failures.mjs <run_id>');
}

try {
  const grouped = await withTransaction(async (client) =>
    client.query(
      `SELECT endpoint, api_code, api_message, count(*)::int AS responses,
              min(fetched_at) AS first_at, max(fetched_at) AS last_at
       FROM meta.api_response
       WHERE run_id = $1::uuid
       GROUP BY endpoint, api_code, api_message
       ORDER BY endpoint, api_code`,
      [runId],
    ),
  );
  for (const row of grouped.rows) {
    process.stdout.write(
      `${row.endpoint} code=${row.api_code} count=${row.responses} message=${JSON.stringify(row.api_message)}\n`,
    );
  }
  const samples = await withTransaction(async (client) =>
    client.query(
      `SELECT DISTINCT ON (endpoint, api_code)
              endpoint, api_code, query_params
       FROM meta.api_response
       WHERE run_id = $1::uuid AND api_code <> 0
       ORDER BY endpoint, api_code, fetched_at`,
      [runId],
    ),
  );
  for (const row of samples.rows) {
    process.stdout.write(
      `SAMPLE_ERROR ${row.endpoint} code=${row.api_code} query=${JSON.stringify(row.query_params)}\n`,
    );
  }
} finally {
  await closePool();
}
