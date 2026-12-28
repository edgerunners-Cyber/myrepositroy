import { closePool, getPool } from '../lib/postgres.mjs';
import { parquetTableSpecs } from '../lib/parquet-specs.mjs';

let failures = 0;

try {
  const pool = getPool();
  for (const spec of parquetTableSpecs) {
    const [schemaName, tableName] = spec.sourceTable.split('.');
    const result = await pool.query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, tableName],
    );
    const available = new Set(result.rows.map((row) => row.column_name));
    const required = new Set([
      'shop_id',
      'fetched_at',
      'created_at',
      ...spec.columns.map((column) => column.name),
      ...spec.keyColumns,
      ...spec.partitionKey,
      spec.versionOrderColumn ?? 'record_hash',
    ]);
    const missing = [...required].filter((name) => !available.has(name));
    if (missing.length > 0) {
      failures += 1;
      console.log(JSON.stringify({
        table: spec.name,
        source: spec.sourceTable,
        missing,
      }));
    }
  }
  console.log(JSON.stringify({
    ok: failures === 0,
    checked: parquetTableSpecs.length,
    failures,
  }));
  if (failures > 0) {
    process.exitCode = 1;
  }
} finally {
  await closePool();
}
