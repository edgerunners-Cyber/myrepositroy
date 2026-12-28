import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import parquet from '@dsnp/parquetjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  latestVersionSql,
  parquetTableSpecs,
} from '../lib/parquet-specs.mjs';
import { verifyParquetExport } from '../lib/parquet-verifier.mjs';
import { ensurePlatformDirectories, paths } from '../lib/runtime.mjs';

const { ParquetSchema, ParquetWriter } = parquet;
const region = process.argv
  .find((argument) => argument.startsWith('--region='))
  ?.slice('--region='.length)
  .toUpperCase() || 'SG';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function exportIdFor(date) {
  return `current-${date.toISOString().replaceAll(/[-:.]/g, '')}`;
}

function toParquetRow(row, spec) {
  const result = {};
  for (const column of spec.columns) {
    const value = row[column.name];
    if (value === null || value === undefined) {
      result[column.name] = null;
    } else if (column.type === 'INT64') {
      result[column.name] = BigInt(String(value));
    } else if (column.type === 'INT32') {
      result[column.name] = Number(value);
    } else if (column.type === 'TIMESTAMP_MILLIS') {
      result[column.name] = value instanceof Date ? value : new Date(value);
    } else {
      result[column.name] = value;
    }
  }
  return result;
}

function parquetSchemaFor(spec) {
  return new ParquetSchema(
    Object.fromEntries(
      spec.columns.map((column) => [
        column.name,
        { type: column.type, optional: column.nullable },
      ]),
    ),
  );
}

async function exportTable({ pool, shopId, spec, outputDir }) {
  const queryResult = await pool.query(latestVersionSql(spec), [shopId]);
  const fileName = `${spec.name}.parquet`;
  const filePath = path.join(outputDir, fileName);
  const writer = await ParquetWriter.openFile(parquetSchemaFor(spec), filePath);
  try {
    writer.setRowGroupSize(8192);
    for (const row of queryResult.rows) {
      await writer.appendRow(toParquetRow(row, spec));
    }
  } finally {
    await writer.close();
  }
  const buffer = await fs.readFile(filePath);
  return {
    name: spec.name,
    source_table: spec.sourceTable,
    relative_path: fileName,
    row_count: queryResult.rowCount,
    file_bytes: buffer.byteLength,
    sha256: sha256(buffer),
    key_columns: spec.keyColumns,
    columns: spec.columns,
    relationships: spec.relationships ?? [],
  };
}

ensurePlatformDirectories();
const pool = getPool();
let temporaryDirectory;
try {
  const shops = await pool.query(
    `SELECT shop_id, region, shop_name
     FROM meta.authorized_shop
     WHERE selected AND authorized AND region = $1`,
    [region],
  );
  if (shops.rowCount !== 1) {
    throw new Error(`Expected one selected authorized shop for ${region}, found ${shops.rowCount}`);
  }
  const shop = shops.rows[0];
  const generatedAt = new Date();
  const exportId = exportIdFor(generatedAt);
  const finalDirectory = path.join(paths.parquet, exportId);
  temporaryDirectory = path.join(paths.parquet, `.${exportId}.tmp-${process.pid}`);
  await fs.mkdir(temporaryDirectory, { recursive: false });
  const files = [];
  for (const spec of parquetTableSpecs) {
    files.push(
      await exportTable({
        pool,
        shopId: shop.shop_id,
        spec,
        outputDir: temporaryDirectory,
      }),
    );
  }
  const manifest = {
    manifest_version: 1,
    export_id: exportId,
    generated_at: generatedAt.toISOString(),
    region: shop.region,
    shop_id: shop.shop_id,
    shop_name: shop.shop_name,
    storage_profile: 'postgresql_immutable_objects_parquet',
    scope: 'current_latest_entity_version',
    source_database: 'tiktok_shop_platform',
    files,
  };
  await fs.writeFile(
    path.join(temporaryDirectory, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { encoding: 'utf8', flag: 'wx' },
  );
  await fs.rename(temporaryDirectory, finalDirectory);
  temporaryDirectory = undefined;

  const verification = await verifyParquetExport(finalDirectory);
  await fs.writeFile(
    path.join(finalDirectory, 'verification.json'),
    `${JSON.stringify(verification, null, 2)}\n`,
    { encoding: 'utf8', flag: 'wx' },
  );
  console.log(
    JSON.stringify({
      ok: verification.ok,
      export_id: exportId,
      shop_id: shop.shop_id,
      region: shop.region,
      export_directory: finalDirectory,
      totals: verification.totals,
      files: verification.files.map((file) => ({
        name: file.name,
        rows: file.rows,
        bytes: file.bytes,
      })),
      errors: verification.errors,
    }),
  );
  if (!verification.ok) {
    process.exitCode = 1;
  }
} finally {
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
  await closePool();
}
