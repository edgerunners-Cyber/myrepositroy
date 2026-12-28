import { closePool, withTransaction } from '../lib/postgres.mjs';

function print(title, rows) {
  process.stdout.write(`${title}\n`);
  for (const row of rows) {
    process.stdout.write(`${JSON.stringify(row)}\n`);
  }
}

try {
  const requestedRunId = process.argv[2] ?? null;
  const runs = await withTransaction(async (client) =>
    client.query(
      `SELECT run_id::text, command, status, started_at, completed_at
       FROM meta.ingestion_run
       WHERE command IN (
         'node scripts/collect-tiktok-ads-official.mjs',
         'node scripts/collect-tiktok-ads-official-supplement.mjs',
         'node scripts/repair-tiktok-ads-official.mjs'
       )
       ORDER BY started_at DESC
       LIMIT 8`,
    ),
  );
  print('RUNS', runs.rows);

  const latestSupplement = requestedRunId
    ? { run_id: requestedRunId }
    : runs.rows.find((row) =>
        row.command.includes('collect-tiktok-ads-official-supplement'),
      );
  if (!latestSupplement) {
    process.stdout.write('NO_SUPPLEMENT_RUN\n');
  } else {
    const toolRuns = await withTransaction(async (client) =>
      client.query(
        `SELECT tool_name, status, request_count, response_count, row_count,
                last_api_code
         FROM ads.official_tool_run
         WHERE run_id = $1::uuid
         ORDER BY tool_name`,
        [latestSupplement.run_id],
      ),
    );
    print(`TOOL_RUNS ${latestSupplement.run_id}`, toolRuns.rows);

    const raw = await withTransaction(async (client) =>
      client.query(
        `SELECT endpoint, api_code, count(*)::int AS responses
         FROM meta.api_response
         WHERE run_id = $1::uuid
         GROUP BY endpoint, api_code
         ORDER BY endpoint, api_code`,
        [latestSupplement.run_id],
      ),
    );
    print(`RAW_RESPONSES ${latestSupplement.run_id}`, raw.rows);

    const indexed = await withTransaction(async (client) =>
      client.query(
        `SELECT tool_name, count(*)::int AS rows
         FROM ads.official_record_version
         WHERE run_id = $1::uuid
         GROUP BY tool_name
         ORDER BY tool_name`,
        [latestSupplement.run_id],
      ),
    );
    print(`INDEXED_ROWS ${latestSupplement.run_id}`, indexed.rows);
  }
} finally {
  await closePool();
}
