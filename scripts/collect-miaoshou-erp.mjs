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
  'third_party_warehouse_auth',
  'third_party_warehouse',
  'sales_stat',
  'order_stat_item',
  'after_sales_return',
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
  const windowStart = shiftDate(today, -30);
  const datasetQueries = {
    turnover_stat: {
      gmtStart: windowStart,
      gmtEnd: today,
    },
    sales_stat: {
      gmtStart: windowStart,
      gmtEnd: today,
    },
    order_stat_item: {
      dtStart: windowStart,
      dtEnd: today,
      currency: 'SGD',
      dimension: 'sku',
    },
    after_sales_return: {
      platform: 'tiktok',
      gmtStartFrom: windowStart,
      gmtStartTo: today,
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
      if (error?.code === 'WMS_SYNC_IN_PROGRESS') {
        results.push({
          dataset,
          status: 'skipped',
          errorCode: error.code,
        });
        continue;
      }
      results.push({
        dataset,
        status: 'failed',
        errorCode: error?.code ?? 'MIAOSHOU_SYNC_FAILED',
      });
    }
  }
  if (requestedDatasets.includes('inventory_balance')) {
    const missingProducts = await pool.query(
      `SELECT DISTINCT b.external_product_id
         FROM wms.inventory_balance_current_v1 b
        WHERE b.source_account_id = $1::uuid
          AND NOT EXISTS (
            SELECT 1
              FROM wms.item_current_v1 item
             WHERE item.source_account_id = b.source_account_id
               AND item.external_product_id = b.external_product_id
          )
        ORDER BY b.external_product_id`,
      [binding.sourceAccountId],
    );
    for (const row of missingProducts.rows) {
      try {
        const result = await runtime.syncService.refreshDetail({
          sourceAccountId: binding.sourceAccountId,
          dataset: 'product',
          recordId: row.external_product_id,
        });
        results.push({
          dataset: 'product_detail',
          targetRef: row.external_product_id,
          status: 'succeeded',
          result,
        });
      } catch (error) {
        if (error?.code === 'WMS_SYNC_IN_PROGRESS') {
          results.push({
            dataset: 'product_detail',
            targetRef: row.external_product_id,
            status: 'skipped',
            errorCode: error.code,
          });
          continue;
        }
        results.push({
          dataset: 'product_detail',
          targetRef: row.external_product_id,
          status: 'failed',
          errorCode: error?.code ?? 'MIAOSHOU_PRODUCT_DETAIL_BACKFILL_FAILED',
        });
      }
    }
  }
  const failed = results.filter((result) => result.status === 'failed');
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
