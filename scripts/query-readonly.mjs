import { closePool, getPool } from '../lib/postgres.mjs';

const maxRowsArgument = process.argv
  .slice(2)
  .find((argument) => argument.startsWith('--max-rows='));
const maxRows = maxRowsArgument
  ? Number(maxRowsArgument.slice('--max-rows='.length))
  : 1000;

if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 10_000) {
  throw new Error('--max-rows must be an integer from 1 to 10000');
}

const encodedArgument = process.argv
  .slice(2)
  .find((argument) => argument.startsWith('--sql-base64='));
let sql;
if (encodedArgument) {
  sql = Buffer.from(
    encodedArgument.slice('--sql-base64='.length),
    'base64',
  )
    .toString('utf8')
    .trim();
} else {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  sql = Buffer.concat(chunks).toString('utf8').trim();
}
if (!sql) {
  throw new Error('Provide one read-only SQL statement on standard input');
}
if (!/^(?:select|with|show|explain)\b/i.test(sql)) {
  throw new Error('Only SELECT, WITH, SHOW, or EXPLAIN statements are allowed');
}
if (sql.replace(/;+\s*$/, '').includes(';')) {
  throw new Error('Only one SQL statement is allowed');
}

const client = await getPool().connect();
try {
  await client.query('BEGIN READ ONLY');
  const result = await client.query(sql);
  await client.query('ROLLBACK');
  const rows = result.rows.slice(0, maxRows);
  process.stdout.write(
    `${JSON.stringify({
      command: result.command,
      rowCount: result.rowCount ?? rows.length,
      returnedRows: rows.length,
      truncated: (result.rowCount ?? rows.length) > rows.length,
      rows,
    })}\n`,
  );
} catch (error) {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Preserve the original query error.
  }
  throw error;
} finally {
  client.release();
  await closePool();
}
