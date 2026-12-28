import fs from 'node:fs';
import path from 'node:path';
import { closePool, withTransaction } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';

const endpoints = process.argv.slice(2);

function shape(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const first = value.length > 0 ? shape(value[0], depth + 1) : null;
    return { array: value.length, first };
  }
  if (typeof value === 'object') {
    if (depth >= 8) return '{...}';
    const entries = Object.entries(value);
    if (entries.length > 20) {
      return {
        mapKeyCount: entries.length,
        firstValue: shape(entries[0]?.[1], depth + 1),
      };
    }
    return Object.fromEntries(
      entries.map(([key, child]) => [key, shape(child, depth + 1)]),
    );
  }
  return typeof value;
}

try {
  const runs = await withTransaction(async (client) =>
    client.query(
      `SELECT run_id::text
       FROM meta.ingestion_run
       WHERE command IN (
         'node scripts/collect-tiktok-ads-official.mjs',
         'node scripts/collect-tiktok-ads-official-supplement.mjs',
         'node scripts/collect-tiktok-ads-official-gaps.mjs'
       )
       ORDER BY started_at DESC`,
    ),
  );
  for (const endpoint of endpoints) {
    const full = endpoint.startsWith('mcp://')
      ? endpoint
      : `mcp://tiktok_ads/${endpoint}`;
    const responses = await withTransaction(async (client) =>
      client.query(
        `SELECT r.run_id::text, r.api_code, r.object_sha256, r.fetched_at,
                s.object_rel_path, r.query_params
         FROM meta.api_response r
         JOIN meta.source_object s ON s.sha256 = r.object_sha256
         WHERE r.endpoint = $1 AND r.run_id = ANY($2::uuid[])
           AND r.api_code = 0
         ORDER BY r.fetched_at DESC
         LIMIT 2`,
        [full, runs.rows.map((row) => row.run_id)],
      ),
    );
    if (responses.rows.length === 0) {
      process.stdout.write(`${full}: no success response\n`);
      continue;
    }
    for (const response of responses.rows) {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(platformRoot, response.object_rel_path), 'utf8'),
      );
      process.stdout.write(
        `${full} run=${response.run_id} sha=${response.object_sha256.slice(0, 12)} shape=${JSON.stringify(shape(parsed.data ?? null))}\n`,
      );
    }
  }
} finally {
  await closePool();
}
