import { closePool, getPool } from '../lib/postgres.mjs';
import { findEnabledWmsContext } from '../lib/wms/operations.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

const providerCode = 'miaoshou_erp';
const defaultDatasets = [
  'warehouse',
  'product',
  'inventory_balance',
  'stock_movement',
  'turnover_stat',
  'supplier',
  'purchase_order',
];

function dateInSingapore(instant = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function shiftDate(date, days) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

const argv = process.argv.slice(2);
const requestedDatasets = optionValue(
  argv,
  'datasets',
  defaultDatasets.join(','),
).split(',').map((value) => value.trim()).filter(Boolean);
const unknown = requestedDatasets.filter(
  (dataset) => !defaultDatasets.includes(dataset),
);
if (unknown.length) {
  throw new Error(`Unsupported Miaoshou ERP datasets: ${unknown.join(',')}`);
}

const pool = getPool();
try {
  const binding = await findEnabledWmsContext(pool, {
    providerCode,
    sourceAccountId: optionValue(argv, 'source-account-id'),
  });
  const runtime = createWmsRuntime({ pool, providerCode });
  const today = dateInSingapore();
  const datasetQueries = {
    turnover_stat: {
      gmtStart: shiftDate(today, -30),
      gmtEnd: today,
    },
  };
  const results = [];
  for (const dataset of requestedDatasets) {
    try {
      const result = await runtime.syncService.syncSnapshot({
        sourceAccountId: binding.sourceAccountId,
        dataset,
        syncMode: 'full',
        query: datasetQueries[dataset] ?? {},
      });
      results.push({ dataset, status: 'succeeded', result });
    } catch (error) {
      results.push({
        dataset,
        status: 'failed',
        errorCode: error?.code ?? 'MIAOSHOU_SYNC_FAILED',
      });
    }
  }
  const failed = results.filter((result) => result.status !== 'succeeded');
  process.stdout.write(`${JSON.stringify({
    ok: failed.length === 0,
    providerCode,
    sourceAccountId: binding.sourceAccountId,
    results,
    failedDatasets: failed.map((result) => result.dataset),
    externalWrites: 0,
  })}\n`);
  if (failed.length) process.exitCode = 1;
} finally {
  await closePool();
}
