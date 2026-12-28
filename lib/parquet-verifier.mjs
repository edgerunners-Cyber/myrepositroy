import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import parquet from '@dsnp/parquetjs';
import { isRedactedKey } from './order-transform.mjs';
import { parquetTableSpecs } from './parquet-specs.mjs';

const { ParquetReader } = parquet;
const maxRecordedErrors = 100;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function keyString(values) {
  return JSON.stringify(values, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
}

function typeMatches(value, type) {
  if (type === 'UTF8') {
    return typeof value === 'string';
  }
  if (type === 'BOOLEAN') {
    return typeof value === 'boolean';
  }
  if (type === 'INT32') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (type === 'INT64') {
    return typeof value === 'bigint';
  }
  if (type === 'TIMESTAMP_MILLIS') {
    return value instanceof Date && !Number.isNaN(value.getTime());
  }
  return false;
}

function safeRelativePath(exportDir, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) {
    throw new Error(`Invalid manifest path: ${String(relativePath)}`);
  }
  const resolvedRoot = path.resolve(exportDir);
  const resolved = path.resolve(resolvedRoot, relativePath);
  if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Manifest path escapes export directory: ${relativePath}`);
  }
  return resolved;
}

function addError(errors, message) {
  if (errors.length < maxRecordedErrors) {
    errors.push(message);
  }
}

export async function verifyParquetExport(exportDir) {
  const resolvedDir = path.resolve(exportDir);
  const manifestPath = path.join(resolvedDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const specByName = new Map(parquetTableSpecs.map((spec) => [spec.name, spec]));
  const errors = [];
  const fileResults = [];
  const valuesByTable = new Map();
  let totalRows = 0;
  let totalBytes = 0;

  if (manifest.manifest_version !== 1) {
    addError(errors, `Unsupported manifest version: ${manifest.manifest_version}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length !== parquetTableSpecs.length) {
    addError(errors, `Expected ${parquetTableSpecs.length} manifest files`);
  }

  for (const file of manifest.files ?? []) {
    const spec = specByName.get(file.name);
    if (!spec) {
      addError(errors, `Unexpected table in manifest: ${file.name}`);
      continue;
    }
    const filePath = safeRelativePath(resolvedDir, file.relative_path);
    const buffer = await fs.readFile(filePath);
    const actualHash = sha256(buffer);
    const actualBytes = buffer.byteLength;
    if (actualHash !== file.sha256) {
      addError(errors, `${file.name}: SHA256 mismatch`);
    }
    if (actualBytes !== file.file_bytes) {
      addError(errors, `${file.name}: byte size mismatch`);
    }
    totalBytes += actualBytes;

    const reader = await ParquetReader.openFile(filePath);
    try {
      const physicalColumns = reader.getSchema().fieldList.map((field) => field.name);
      const expectedColumns = spec.columns.map(({ name }) => name);
      if (
        physicalColumns.length !== expectedColumns.length ||
        physicalColumns.some((name) => !expectedColumns.includes(name))
      ) {
        addError(errors, `${file.name}: physical column set differs from spec`);
      }
      for (const column of physicalColumns) {
        if (isRedactedKey(column) || column === 'payload') {
          addError(errors, `${file.name}: forbidden PII/raw column ${column}`);
        }
      }

      const rows = [];
      const cursor = reader.getCursor();
      let record;
      while ((record = await cursor.next())) {
        rows.push(record);
      }
      const manifestRowCount = Number(reader.getRowCount());
      if (manifestRowCount !== file.row_count || rows.length !== file.row_count) {
        addError(errors, `${file.name}: row count mismatch`);
      }
      totalRows += rows.length;

      const seenKeys = new Set();
      let duplicateKeys = 0;
      let typeErrors = 0;
      let minorTypeErrors = 0;
      for (const row of rows) {
        for (const column of spec.columns) {
          const value = row[column.name];
          if (value === null) {
            if (!column.nullable) {
              typeErrors += 1;
              addError(errors, `${file.name}.${column.name}: null in required column`);
            }
            continue;
          }
          if (!typeMatches(value, column.type)) {
            typeErrors += 1;
            addError(
              errors,
              `${file.name}.${column.name}: expected ${column.type}, got ${typeof value}`,
            );
          }
          if (column.name.endsWith('_minor') && typeof value !== 'bigint') {
            minorTypeErrors += 1;
          }
        }
        const key = keyString(spec.keyColumns.map((name) => row[name]));
        if (seenKeys.has(key)) {
          duplicateKeys += 1;
          addError(errors, `${file.name}: duplicate key ${key}`);
        }
        seenKeys.add(key);
      }
      valuesByTable.set(file.name, rows);
      fileResults.push({
        name: file.name,
        rows: rows.length,
        bytes: actualBytes,
        sha256: actualHash,
        unique_keys: seenKeys.size,
        duplicate_keys: duplicateKeys,
        type_errors: typeErrors,
        minor_amount_type_errors: minorTypeErrors,
      });
    } finally {
      await reader.close();
    }
  }

  const relationshipResults = [];
  for (const childSpec of parquetTableSpecs) {
    for (const relationship of childSpec.relationships ?? []) {
      const childRows = valuesByTable.get(childSpec.name) ?? [];
      const parentRows = valuesByTable.get(relationship.parentTable) ?? [];
      const parentKeys = new Set(
        parentRows.map((row) =>
          keyString(relationship.parentColumns.map((name) => row[name])),
        ),
      );
      let missingCount = 0;
      for (const row of childRows) {
        const key = keyString(
          relationship.childColumns.map((name) => row[name]),
        );
        if (!parentKeys.has(key)) {
          missingCount += 1;
          addError(errors, `${relationship.name}: missing parent ${key}`);
        }
      }
      relationshipResults.push({
        name: relationship.name,
        child_rows: childRows.length,
        missing_parent_rows: missingCount,
        ok: missingCount === 0,
      });
    }
  }

  for (const spec of parquetTableSpecs) {
    if (!valuesByTable.has(spec.name)) {
      addError(errors, `Missing table: ${spec.name}`);
    }
  }

  return {
    export_id: manifest.export_id,
    verified_at: new Date().toISOString(),
    ok: errors.length === 0,
    totals: {
      tables: fileResults.length,
      rows: totalRows,
      bytes: totalBytes,
    },
    checks: {
      sha256_and_size: fileResults.every(
        (file) =>
          manifest.files.find((entry) => entry.name === file.name)?.sha256 ===
          file.sha256,
      ),
      row_counts: !errors.some((message) => message.includes('row count mismatch')),
      keys_unique: fileResults.every((file) => file.duplicate_keys === 0),
      field_types: fileResults.every((file) => file.type_errors === 0),
      minor_amounts_are_int64: fileResults.every(
        (file) => file.minor_amount_type_errors === 0,
      ),
      relationships: relationshipResults.every((relationship) => relationship.ok),
      no_pii_or_raw_payload_columns: !errors.some((message) =>
        message.includes('forbidden PII/raw column'),
      ),
    },
    files: fileResults,
    relationships: relationshipResults,
    errors,
    errors_truncated: errors.length === maxRecordedErrors,
  };
}
