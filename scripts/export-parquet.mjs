import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import parquet from '@dsnp/parquetjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  parquetQueryFor,
  parquetTableSpecs,
} from '../lib/parquet-specs.mjs';
import {
  PARQUET_LATEST_POINTER,
  PARQUET_PRUNE_CONFIRMATION,
  acquireParquetLifecycleLock,
  applyParquetRetention,
  publishVerifiedParquetExport,
  reconcileParquetExportRetirements,
  registerParquetExport,
  retireParquetExportRegistrations,
  writeImmutableParquetArtifact,
} from '../lib/parquet-lifecycle.mjs';
import { verifyParquetExport } from '../lib/parquet-verifier.mjs';
import { ensurePlatformDirectories, paths } from '../lib/runtime.mjs';
import { safeFailureEvidence } from '../lib/safe-failure-evidence.mjs';

const { ParquetSchema, ParquetWriter } = parquet;
const argumentsList = process.argv.slice(2);
const dryRun = argumentsList.includes('--dry-run');
const unknownArguments = argumentsList.filter(
  (argument) =>
    argument !== '--dry-run'
    && !argument.startsWith('--region='),
);
const region = argumentsList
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

async function exportTable({ pool, shopId, region, spec, outputDir }) {
  const query = parquetQueryFor(spec, { shopId, region });
  const queryResult = await pool.query(query.text, query.values);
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
    columns: spec.columns.map(({ name, type, nullable }) => ({
      name,
      type,
      nullable,
    })),
    relationships: spec.relationships ?? [],
  };
}

ensurePlatformDirectories();
let pool;
let lifecycleLock;
let temporaryDirectory;
let output;
let failure;
let published = false;
try {
  if (unknownArguments.length > 0) {
    const error = new Error('Parquet export received an unsupported argument');
    error.code = 'PARQUET_INVALID_ARGUMENT';
    throw error;
  }
  lifecycleLock = acquireParquetLifecycleLock(paths.parquet);
  pool = getPool();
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
  temporaryDirectory = path.join(paths.parquet, `.${exportId}.tmp-${process.pid}`);
  await fs.mkdir(temporaryDirectory, { recursive: false });
  const files = [];
  for (const spec of parquetTableSpecs) {
    files.push(
      await exportTable({
        pool,
        shopId: shop.shop_id,
        region: shop.region,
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
  await writeImmutableParquetArtifact(
    path.join(temporaryDirectory, 'manifest.json'),
    manifest,
  );
  const verification = await verifyParquetExport(temporaryDirectory);
  if (!verification.ok) {
    output = {
      ok: false,
      export_id: exportId,
      shop_id: shop.shop_id,
      region: shop.region,
      dry_run: dryRun,
      published: false,
      pointer_unchanged: true,
      totals: verification.totals,
      files: verification.files.map((file) => ({
        name: file.name,
        rows: file.rows,
        bytes: file.bytes,
      })),
      errors: verification.errors,
    };
    process.exitCode = 1;
  } else if (dryRun) {
    output = {
      ok: true,
      export_id: exportId,
      shop_id: shop.shop_id,
      region: shop.region,
      dry_run: true,
      published: false,
      pointer_unchanged: true,
      totals: verification.totals,
      files: verification.files.map((file) => ({
        name: file.name,
        rows: file.rows,
        bytes: file.bytes,
      })),
      errors: [],
    };
  } else {
    const publication = await publishVerifiedParquetExport({
      rootDirectory: paths.parquet,
      temporaryDirectory,
      exportId,
      verification,
      register: (registration) => registerParquetExport(pool, registration),
      compensateRegistration: (registration) =>
        retireParquetExportRegistrations(
          pool,
          [registration.export_id],
          new Date().toISOString(),
        ),
    });
    published = true;
    temporaryDirectory = undefined;
    const retention = await applyParquetRetention(paths.parquet, {
      apply: true,
      confirmation: PARQUET_PRUNE_CONFIRMATION,
      retireRegistrations: (exportIds, retiredAt) =>
        retireParquetExportRegistrations(pool, exportIds, retiredAt),
    });
    const reconciliation = await reconcileParquetExportRetirements(
      pool,
      paths.parquet,
    );
    output = {
      ok: retention.ok && reconciliation.ok,
      export_id: exportId,
      shop_id: shop.shop_id,
      region: shop.region,
      published: true,
      latest_pointer: PARQUET_LATEST_POINTER,
      export_directory: publication.finalDirectory,
      totals: verification.totals,
      files: verification.files.map((file) => ({
        name: file.name,
        rows: file.rows,
        bytes: file.bytes,
      })),
      registration: {
        export_id: publication.registration.export_id,
        registered_at: publication.registration.registered_at,
        retention_until: publication.registration.retention_until,
      },
      retention,
      reconciliation,
      errors: [],
    };
    if (!output.ok) process.exitCode = 1;
  }
} catch (error) {
  failure = safeFailureEvidence(error, 'PARQUET_EXPORT_FAILED');
  output = {
    ok: false,
    published,
    pointer_unchanged: !published,
    error_code: failure.code,
    error_fingerprint: failure.fingerprint,
    errors: [failure.code],
  };
  process.exitCode = 1;
} finally {
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
  if (lifecycleLock) {
    lifecycleLock.release();
  }
  await closePool();
}
console.log(JSON.stringify(output));
