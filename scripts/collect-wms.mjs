import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WMS_SNAPSHOT_DATASETS,
  collectWmsData,
  findEnabledBoostwareContext,
} from '../lib/wms/operations.mjs';

function optionValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const datasets = optionValue(
    argv,
    'datasets',
    WMS_SNAPSHOT_DATASETS.join(','),
  )
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const refreshDetails = optionValue(argv, 'details', 'true') !== 'false';
  const runSnapshots = optionValue(argv, 'snapshots', 'true') !== 'false';
  const concurrencyOption = optionValue(argv, 'concurrency', null);
  const requestedConcurrency =
    concurrencyOption === null ? null : Number(concurrencyOption);
  const unknown = datasets.filter(
    (value) => !WMS_SNAPSHOT_DATASETS.includes(value),
  );
  if (unknown.length > 0) {
    throw new Error(`Unsupported WMS datasets: ${unknown.join(',')}`);
  }

  const pool = getPool();
  const { sourceAccountId } = await findEnabledBoostwareContext(pool);
  const output = await collectWmsData({
    pool,
    sourceAccountId,
    datasets,
    refreshDetails,
    runSnapshots,
    requestedConcurrency,
  });

  /*
   * Detail requests above are bounded by the manifest rate limit. Snapshot
   * writes remain deterministic and preserve source order.
   */
  process.stdout.write(`${JSON.stringify(output)}\n`);
  if (!output.ok) {
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  await closePool();
}
