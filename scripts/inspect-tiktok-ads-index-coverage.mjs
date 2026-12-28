import { closePool, withTransaction } from '../lib/postgres.mjs';

try {
  const result = await withTransaction(async (client) =>
    client.query(
      `WITH responses AS (
         SELECT regexp_replace(endpoint, '^.*/', '') AS tool_name,
                run_id,
                count(DISTINCT event_id)::int AS successful_responses
         FROM meta.api_response
         WHERE source_name LIKE 'tiktok_ads_official_mcp:%'
           AND api_code = 0
         GROUP BY 1, 2
       ),
       indexed AS (
         SELECT tool_name,
                run_id,
                count(DISTINCT record_hash)::int AS distinct_records
         FROM ads.official_record_version
         GROUP BY 1, 2
       )
       SELECT coalesce(r.tool_name, i.tool_name) AS tool_name,
              coalesce(r.run_id, i.run_id)::text AS run_id,
              coalesce(r.successful_responses, 0) AS successful_responses,
              coalesce(i.distinct_records, 0) AS distinct_records
       FROM responses r
       FULL JOIN indexed i
         ON i.run_id = r.run_id
        AND i.tool_name = r.tool_name
       ORDER BY 1, 2`,
    ),
  );
  process.stdout.write(`${JSON.stringify(result.rows)}\n`);
} finally {
  await closePool();
}
