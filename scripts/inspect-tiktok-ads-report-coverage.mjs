import { closePool, withTransaction } from '../lib/postgres.mjs';

const runId = '4ebc1187-cd6a-4f2b-94c5-bb12c60e265b';

try {
  for (const tool of ['report_integrated_get', 'gmv_max_report_get']) {
    const rows = await withTransaction(async (client) =>
      client.query(
        `SELECT r.object_sha256, r.query_params, r.api_code,
                (SELECT count(*)::int FROM ads.official_record_version v
                 WHERE v.run_id = r.run_id AND v.source_object_sha256 = r.object_sha256) AS indexed_rows
         FROM meta.api_response r
         WHERE r.run_id = $1::uuid
           AND r.endpoint = $2
           AND r.api_code = 0
         ORDER BY r.fetched_at`,
        [runId, `mcp://tiktok_ads/${tool}`],
      ),
    );
    process.stdout.write(`TOOL ${tool} success_responses=${rows.rowCount}\n`);
    for (const row of rows.rows) {
      const q = row.query_params;
      process.stdout.write(
        `${JSON.stringify({
          start: q.start_date ?? null,
          end: q.end_date ?? null,
          page: q.page ?? null,
          lifetime: q.query_lifetime ?? null,
          filtering: q.filtering ?? null,
          rows: row.indexed_rows,
        })}\n`,
      );
    }
  }
} finally {
  await closePool();
}
