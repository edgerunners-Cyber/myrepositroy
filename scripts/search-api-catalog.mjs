import { closePool, getPool } from '../lib/postgres.mjs';

const patterns = process.argv.slice(2);
if (patterns.length === 0) {
  throw new Error('Usage: search-api-catalog.mjs <regex> [regex ...]');
}
const regexes = patterns.map((pattern) => new RegExp(pattern, 'i'));
const pool = getPool();

try {
  const result = await pool.query(
    `SELECT document_id, title, api_path, http_method,
            read_only_candidate, approved_for_collection
     FROM meta.api_document
     WHERE api_path IS NOT NULL
     ORDER BY api_path`,
  );
  const matches = result.rows.filter((row) =>
    regexes.some((regex) => regex.test(row.api_path)),
  );
  console.log(JSON.stringify(matches));
} finally {
  await closePool();
}
