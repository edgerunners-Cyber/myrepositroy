import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  getParquetLifecycleStatus,
  inspectPublishedParquetExport,
  readPublishedParquetPointer,
  resolvePublishedParquetDirectory,
} from '../lib/parquet-lifecycle.mjs';
import { verifyParquetExport } from '../lib/parquet-verifier.mjs';
import { paths } from '../lib/runtime.mjs';
import {
  codedError,
  safeFailureEvidence,
} from '../lib/safe-failure-evidence.mjs';

function exportedDirectory(argument) {
  const resolved = path.resolve(argument);
  return path.basename(resolved) === 'manifest.json'
    ? path.dirname(resolved)
    : resolved;
}

function verificationComparable(verification) {
  return {
    verification_version: verification?.verification_version,
    export_id: verification?.export_id,
    manifest_sha256: verification?.manifest_sha256,
    ok: verification?.ok,
    totals: verification?.totals,
    checks: verification?.checks,
    files: [...(verification?.files ?? [])].sort((left, right) =>
      String(left?.name).localeCompare(String(right?.name)),
    ),
    relationships: [...(verification?.relationships ?? [])].sort((left, right) =>
      String(left?.name).localeCompare(String(right?.name)),
    ),
    errors: verification?.errors,
    errors_truncated: verification?.errors_truncated,
  };
}

async function readJsonFile(filePath) {
  const stats = await fs.lstat(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${path.basename(filePath)} must be a regular file`);
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

const argumentsList = process.argv.slice(2);
const positional = argumentsList.filter((argument) => !argument.startsWith('--'));
const unknownFlags = argumentsList.filter(
  (argument) =>
    argument.startsWith('--')
    && !argument.startsWith('--stale-after-hours='),
);
const staleAfterHoursArgument = argumentsList
  .find((argument) => argument.startsWith('--stale-after-hours='))
  ?.slice('--stale-after-hours='.length);
const staleAfterHours = staleAfterHoursArgument
  ? Number(staleAfterHoursArgument)
  : undefined;

let output;
try {
  if (unknownFlags.length > 0) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      `Unknown argument: ${unknownFlags[0]}`,
    );
  }
  if (positional.length > 1) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      'Usage: verify-parquet.mjs [export-directory|manifest.json]',
    );
  }
  if (!Number.isFinite(staleAfterHours) || staleAfterHours <= 0) {
    if (staleAfterHoursArgument !== undefined) {
      throw codedError(
        'PARQUET_INVALID_ARGUMENT',
        '--stale-after-hours must be a positive number',
      );
    }
  }

  const explicit = positional.length === 1;
  const exportDirectory = explicit
    ? exportedDirectory(positional[0])
    : await resolvePublishedParquetDirectory(paths.parquet);
  if (!exportDirectory) {
    throw codedError(
      'PARQUET_EXPORT_MISSING',
      'No published Parquet export is referenced by latest.json',
    );
  }

  const directoryStats = await fs.lstat(exportDirectory);
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error('Parquet export must be a regular directory');
  }

  const freshVerification = await verifyParquetExport(exportDirectory);
  const storedVerificationPath = path.join(exportDirectory, 'verification.json');
  const storedVerification = await readJsonFile(storedVerificationPath).catch(
    (error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    },
  );
  const storedVerificationMatches = storedVerification
    ? isDeepStrictEqual(
        verificationComparable(freshVerification),
        verificationComparable(storedVerification),
      )
    : null;

  let lifecycle = null;
  let publishedArtifactsMatch = null;
  const rootDirectory = path.dirname(exportDirectory);
  if (!explicit) {
    const pointer = await readPublishedParquetPointer(rootDirectory);
    await inspectPublishedParquetExport(rootDirectory, pointer);
    lifecycle = await getParquetLifecycleStatus(rootDirectory, {
      staleAfterHours,
    });
    publishedArtifactsMatch = storedVerificationMatches === true;
  } else {
    const pointer = await readPublishedParquetPointer(rootDirectory).catch(
      () => null,
    );
    if (pointer?.export_id === path.basename(exportDirectory)) {
      await inspectPublishedParquetExport(rootDirectory, pointer);
      lifecycle = await getParquetLifecycleStatus(rootDirectory, {
        staleAfterHours,
      });
      publishedArtifactsMatch = storedVerificationMatches === true;
    }
  }

  const ok = explicit
    ? freshVerification.ok && storedVerificationMatches !== false
    : freshVerification.ok
      && storedVerificationMatches === true
      && publishedArtifactsMatch === true
      && lifecycle.ok === true;
  const errors = [...freshVerification.errors];
  if (storedVerificationMatches === false) {
    errors.push('Stored verification does not match fresh verification');
  }
  if (!explicit && lifecycle && !lifecycle.ok) {
    errors.push(
      ...lifecycle.warning_codes.map((code) => `Lifecycle warning: ${code}`),
    );
  }
  output = {
    ok,
    mode: explicit ? 'explicit_read_only' : 'published_read_only',
    export_id: freshVerification.export_id,
    export_directory: exportDirectory,
    totals: freshVerification.totals,
    checks: freshVerification.checks,
    verification: {
      stored_verification_present: storedVerification !== null,
      stored_verification_matches: storedVerificationMatches,
      manifest_sha256: freshVerification.manifest_sha256,
    },
    lifecycle,
    published_artifacts_match: publishedArtifactsMatch,
    errors,
  };
  if (!ok) process.exitCode = 1;
} catch (error) {
  const failure = safeFailureEvidence(error, 'PARQUET_VERIFY_FAILED');
  output = {
    ok: false,
    mode: positional.length === 1 ? 'explicit_read_only' : 'published_read_only',
    error_code: failure.code,
    error_fingerprint: failure.fingerprint,
    errors: [failure.code],
  };
  process.exitCode = 1;
}

console.log(JSON.stringify(output));
