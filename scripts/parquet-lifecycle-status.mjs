import { getParquetLifecycleStatus } from '../lib/parquet-lifecycle.mjs';
import { paths } from '../lib/runtime.mjs';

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
    throw new Error(`Unknown argument: ${unknownFlags[0]}`);
  }
  const staleAfterHours = staleAfterHoursArgument
    ? Number(staleAfterHoursArgument)
    : undefined;
  if (
    staleAfterHoursArgument !== undefined
    && (!Number.isFinite(staleAfterHours) || staleAfterHours <= 0)
  ) {
    throw new Error('--stale-after-hours must be a positive number');
  }
  status = await getParquetLifecycleStatus(paths.parquet, {
    staleAfterHours,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  status = {
    schema_version: 'parquet-lifecycle-status-v1',
    ok: false,
    status: 'error',
    warning_codes: ['parquet_lifecycle_status_error'],
    error: message,
    latest: null,
  };
}
console.log(JSON.stringify(status));
if (!status.ok) {
  process.exitCode = 1;
}
