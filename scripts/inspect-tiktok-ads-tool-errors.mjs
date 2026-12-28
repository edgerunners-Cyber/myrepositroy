import { closePool, getPool } from '../lib/postgres.mjs';

try {
  const result = await getPool().query(
    `SELECT DISTINCT ON (tool_name)
            tool_name, status, request_count, response_count, row_count,
            last_api_code, last_api_message, latest_fetched_at, metadata
       FROM ads.official_tool_run
      ORDER BY tool_name, latest_fetched_at DESC NULLS LAST`,
  );
  process.stdout.write(
    `${JSON.stringify(
      result.rows.filter((row) => row.status === 'error'),
      null,
      2,
    )}\n`,
  );
} finally {
  await closePool();
}
