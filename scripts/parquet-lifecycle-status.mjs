import { getParquetLifecycleStatus } from '../lib/parquet-lifecycle.mjs';
import { paths } from '../lib/runtime.mjs';
import {
  codedError,
  safeFailureEvidence,
} from '../lib/safe-failure-evidence.mjs';

const argumentsList = process.argv.slice(2);
const unknownFlags = argumentsList.filter(
  (argument) => !argument.startsWith('--stale-after-hours='),
);
const staleAfterHoursArgument = argumentsList
  .find((argument) => argument.startsWith('--stale-after-hours='))
  ?.slice('--stale-after-hours='.length);

let status;
try {
  if (unknownFlags.length > 0) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      `Unknown argument: ${unknownFlags[0]}`,
    );
  }
  const staleAfterHours = staleAfterHoursArgument
    ? Number(staleAfterHoursArgument)
    : undefined;
  if (
    staleAfterHoursArgument !== undefined
    && (!Number.isFinite(staleAfterHours) || staleAfterHours <= 0)
  ) {
    throw codedError(
      'PARQUET_INVALID_ARGUMENT',
      '--stale-after-hours must be a positive number',
    );
  }
  status = await getParquetLifecycleStatus(paths.parquet, {
    staleAfterHours,
  });
} catch (error) {
  const failure = safeFailureEvidence(
    error,
    'PARQUET_LIFECYCLE_STATUS_FAILED',
  );
  status = {
    schema_version: 'parquet-lifecycle-status-v1',
    ok: false,
    status: 'error',
    warning_codes: ['parquet_lifecycle_status_error'],
    error_code: failure.code,
    error_fingerprint: failure.fingerprint,
    latest: null,
  };
}
console.log(JSON.stringify(status));
if (!status.ok) {
  process.exitCode = 1;
}
