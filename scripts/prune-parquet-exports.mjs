import path from 'node:path';
import {
  PARQUET_PRUNE_CONFIRMATION,
  acquireParquetLifecycleLock,
  applyParquetRetention,
  isManagedParquetExportName,
} from '../lib/parquet-lifecycle.mjs';
import { paths } from '../lib/runtime.mjs';
import {
  codedError,
  safeFailureEvidence,
} from '../lib/safe-failure-evidence.mjs';

function positiveIntegerArgument(value, flag) {
  if (!/^\d+$/u.test(value ?? '')) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      `${flag} must be a positive integer`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      `${flag} must be a positive integer`,
    );
  }
  return parsed;
}

function keepIds(value) {
  return String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const apply = process.argv.includes('--apply');
let confirmation = null;
let retentionDays;
let minimumVerifiedExports;
let auditPath = null;
let rootDirectory = paths.parquet;
let now;
const keepExportIds = [];

let output;
let lifecycleLock;
try {
  for (const argument of process.argv.slice(2)) {
    if (argument === '--apply' || argument === '--dry-run') continue;
    if (argument.startsWith('--confirm=')) {
      confirmation = argument.slice('--confirm='.length);
    } else if (argument.startsWith('--days=')) {
      retentionDays = positiveIntegerArgument(
        argument.slice('--days='.length),
        '--days',
      );
    } else if (argument.startsWith('--min-verified-exports=')) {
      minimumVerifiedExports = positiveIntegerArgument(
        argument.slice('--min-verified-exports='.length),
        '--min-verified-exports',
      );
    } else if (argument.startsWith('--audit=')) {
      auditPath = path.resolve(argument.slice('--audit='.length));
    } else if (argument.startsWith('--root=')) {
      rootDirectory = path.resolve(argument.slice('--root='.length));
    } else if (argument.startsWith('--now=')) {
      now = argument.slice('--now='.length);
      if (!Number.isFinite(Date.parse(now))) {
        throw codedError(
          'PARQUET_INVALID_ARGUMENT',
          '--now must be an ISO timestamp',
        );
      }
    } else if (argument.startsWith('--keep=')) {
      keepExportIds.push(...keepIds(argument.slice('--keep='.length)));
    } else if (argument.startsWith('--keep-id=')) {
      keepExportIds.push(argument.slice('--keep-id='.length));
    } else {
      throw codedError(
        'PARQUET_INVALID_ARGUMENT',
        `Unknown argument: ${argument}`,
      );
    }
  }

  for (const exportId of keepExportIds) {
    if (!isManagedParquetExportName(exportId)) {
      throw codedError(
        'PARQUET_INVALID_ARGUMENT',
        `Invalid retained export id: ${exportId}`,
      );
    }
  }

  lifecycleLock = acquireParquetLifecycleLock(rootDirectory);
  output = await applyParquetRetention(rootDirectory, {
    now,
    retentionDays,
    minimumVerifiedExports,
    keepExportIds,
    apply,
    confirmation,
    auditPath,
  });
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  const failure = safeFailureEvidence(error, 'PARQUET_RETENTION_FAILED');
  output = {
    schema_version: 'parquet-retention-result-v1',
    mode: apply ? 'apply' : 'dry_run',
    ok: false,
    applied: false,
    error_code: failure.code,
    error_fingerprint: failure.fingerprint,
    errors: [failure.code],
    deleted_export_ids: [],
    warnings: [],
  };
  process.exitCode = 1;
} finally {
  if (lifecycleLock) lifecycleLock.release();
}

console.log(JSON.stringify(output));
