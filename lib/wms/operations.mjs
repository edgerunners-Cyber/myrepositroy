import { createWmsRuntime } from './runtime.mjs';
import {
  DETAIL_KEY_SQL,
  idsToRefresh,
  resolveDetailConcurrency,
} from './core/detail-refresh-policy.mjs';
import {
  WMS_FULFILLMENT_RECONCILIATION_KINDS,
  WmsReconciliationService,
} from './core/reconciliation-service.mjs';

export const WMS_SNAPSHOT_DATASETS = Object.freeze([
  'merchant',
  'warehouse',
  'product',
  'asn',
  'outbound_order',
  'return_order',
]);

export const WMS_DETAIL_DATASETS = Object.freeze(Object.keys(DETAIL_KEY_SQL));

export const WMS_RECONCILIATION_KINDS = Object.freeze([
  'inventory',
  ...WMS_FULFILLMENT_RECONCILIATION_KINDS,
]);

export function compactWmsFailure(error, fallbackCode = 'WMS_OPERATION_FAILED') {
  return {
    code: error?.code ?? fallbackCode,
    message: String(error?.message ?? error ?? 'unknown error').slice(0, 300),
    status: Number.isInteger(error?.status) ? error.status : null,
  };
}

async function runConcurrentWorkers(items, concurrency, worker) {
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        await worker(items[index], index);
      }
    },
  );
  await Promise.all(workers);
}

export async function findEnabledWmsContext(
  pool,
  {
    providerCode = 'boostware',
    sourceAccountId = null,
    shopId = null,
  } = {},
) {
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(providerCode)) {
    throw new Error('WMS provider code invalid');
  }
  const source = await pool.query(
    `SELECT source_account_id::text, provider_code
       FROM wms.source_account
      WHERE provider_code = $1
        AND enabled = true
        AND ($2::uuid IS NULL OR source_account_id = $2::uuid)
      ORDER BY created_at
      LIMIT 2`,
    [providerCode, sourceAccountId],
  );
  if (!source.rows[0]) {
    throw new Error(`Enabled ${providerCode} source account not registered`);
  }
  if (source.rowCount > 1) {
    throw new Error(
      `Multiple enabled ${providerCode} source accounts; pass sourceAccountId explicitly`,
    );
  }
  const shop = shopId
    ? { rows: [{ shop_id: shopId }] }
    : await pool.query(
      `SELECT shop_id
         FROM meta.authorized_shop
        WHERE region = 'SG'
        ORDER BY selected DESC, last_seen_at DESC
        LIMIT 1`,
    );
  if (!shop.rows[0]) {
    throw new Error('Authorized SG shop not registered');
  }
  return {
    providerCode: source.rows[0].provider_code,
    sourceAccountId: source.rows[0].source_account_id,
    shopId: shop.rows[0].shop_id,
  };
}

export async function findEnabledBoostwareContext(pool, { shopId = null } = {}) {
  const context = await findEnabledWmsContext(pool, {
    providerCode: 'boostware',
    shopId,
  });
  return {
    sourceAccountId: context.sourceAccountId,
    shopId: context.shopId,
  };
}

export async function collectWmsData({
  pool,
  runtime = createWmsRuntime({ pool }),
  sourceAccountId,
  datasets = null,
  detailDatasets = null,
  datasetQueries = {},
  refreshDetails = true,
  detailLimit = null,
  runSnapshots = true,
  requestedConcurrency = null,
}) {
  if (
    detailLimit !== null
    && (
      !Number.isSafeInteger(detailLimit)
      || detailLimit < 1
      || detailLimit > 1000
    )
  ) {
    throw new Error('WMS detail limit must be between 1 and 1000');
  }
  const manifestDatasets = Object.keys(runtime.manifest?.datasets ?? {});
  const supportedDatasets = manifestDatasets.length > 0
    ? manifestDatasets
    : WMS_SNAPSHOT_DATASETS;
  const selectedDatasets = datasets === null
    ? [...(manifestDatasets.length > 0
        ? manifestDatasets
        : WMS_SNAPSHOT_DATASETS)]
    : [...datasets];
  const unknown = selectedDatasets.filter(
    (value) => !supportedDatasets.includes(value),
  );
  if (unknown.length > 0) {
    throw new Error(`Unsupported WMS datasets: ${unknown.join(',')}`);
  }
  const selectedDetailDatasets = detailDatasets === null
    ? (manifestDatasets.length > 0
        ? manifestDatasets.filter(
            (dataset) =>
              Boolean(runtime.manifest.datasets[dataset]?.detailOperationId)
              && Boolean(DETAIL_KEY_SQL[dataset]),
          )
        : [...WMS_DETAIL_DATASETS])
    : [...detailDatasets];
  const unknownDetails = selectedDetailDatasets.filter(
    (value) => !supportedDatasets.includes(value),
  );
  if (unknownDetails.length > 0) {
    throw new Error(
      `Unsupported WMS detail datasets: ${unknownDetails.join(',')}`,
    );
  }
  const concurrency = resolveDetailConcurrency(
    requestedConcurrency,
    runtime.manifest.rateLimit.maxConcurrency,
  );
  const snapshots = [];
  const details = [];
  const failures = [];
  const skips = [];

  if (runSnapshots) {
    const results = Array(selectedDatasets.length).fill(null);
    const snapshotFailures = Array(selectedDatasets.length).fill(null);
    await runConcurrentWorkers(
      selectedDatasets,
      concurrency,
      async (dataset, index) => {
        try {
          results[index] = await runtime.syncService.syncSnapshot({
            sourceAccountId,
            dataset,
            syncMode: 'full',
            query: datasetQueries[dataset] ?? {},
          });
        } catch (error) {
          if (error?.code === 'WMS_SYNC_IN_PROGRESS') {
            skips.push({
              phase: 'snapshot',
              dataset,
              code: error.code,
            });
          } else {
            snapshotFailures[index] = {
              phase: 'snapshot',
              dataset,
              ...compactWmsFailure(error, 'WMS_SNAPSHOT_FAILED'),
            };
          }
        }
      },
    );
    snapshots.push(...results.filter(Boolean));
    failures.push(...snapshotFailures.filter(Boolean));
  }

  if (refreshDetails) {
    const queueByDataset = [];
    for (const dataset of selectedDatasets.filter(
      (value) => selectedDetailDatasets.includes(value)
        && DETAIL_KEY_SQL[value],
    )) {
      const ids = await idsToRefresh(pool, sourceAccountId, dataset);
      queueByDataset.push(
        ids.map((recordId) => ({ dataset, recordId })),
      );
    }
    const jobs = [];
    if (detailLimit === null) {
      for (const queue of queueByDataset) {
        jobs.push(...queue);
      }
    } else {
      let cursor = 0;
      while (jobs.length < detailLimit) {
        let added = 0;
        for (const queue of queueByDataset) {
          if (cursor < queue.length && jobs.length < detailLimit) {
            jobs.push(queue[cursor]);
            added += 1;
          }
        }
        if (added === 0) break;
        cursor += 1;
      }
    }
    const results = Array(jobs.length).fill(null);
    const detailFailures = Array(jobs.length).fill(null);
    await runConcurrentWorkers(jobs, concurrency, async (job, index) => {
      try {
        results[index] = await runtime.syncService.refreshDetail({
          sourceAccountId,
          dataset: job.dataset,
          recordId: job.recordId,
        });
      } catch (error) {
        if (error?.code === 'WMS_SYNC_IN_PROGRESS') {
          skips.push({
            phase: 'detail',
            dataset: job.dataset,
            code: error.code,
          });
        } else {
          detailFailures[index] = {
            phase: 'detail',
            dataset: job.dataset,
            record_id: job.recordId,
            ...compactWmsFailure(error, 'WMS_DETAIL_FAILED'),
          };
        }
      }
    });
    details.push(...results.filter(Boolean));
    failures.push(...detailFailures.filter(Boolean));
  }

  return {
    ok: failures.length === 0,
    collected_at: new Date().toISOString(),
    source_account_id: sourceAccountId,
    concurrency,
    snapshots,
    detail_count: details.length,
    detail_summary: {
      created: details.reduce((sum, item) => sum + item.createdCount, 0),
      updated: details.reduce((sum, item) => sum + item.updatedCount, 0),
      unchanged: details.reduce((sum, item) => sum + item.unchangedCount, 0),
      failed: details.reduce((sum, item) => sum + item.failedCount, 0),
    },
    failures,
    skips,
  };
}

export async function reconcileWmsData({
  pool,
  providerCode = 'boostware',
  sourceAccountId,
  shopId,
  kinds = WMS_RECONCILIATION_KINDS,
  maxAgeMinutes = null,
}) {
  const selectedKinds = [...kinds];
  const unknownKinds = selectedKinds.filter(
    (value) => !WMS_RECONCILIATION_KINDS.includes(value),
  );
  if (unknownKinds.length > 0) {
    throw new Error(
      `Unsupported WMS reconciliation kinds: ${unknownKinds.join(',')}`,
    );
  }
  const service = new WmsReconciliationService({ pool });
  const runs = [];
  const failures = [];
  for (const kind of selectedKinds) {
    try {
      const output = kind === 'inventory'
        ? await service.runInventory({
          shopId,
          sourceAccountId,
          providerCode,
          maxAgeMinutes,
        })
        : await service.runFulfillment({
          kind,
          shopId,
          sourceAccountId,
          maxAgeMinutes: maxAgeMinutes ?? 30,
        });
      runs.push(output);
    } catch (error) {
      failures.push({
        kind,
        ...compactWmsFailure(error, 'WMS_RECONCILIATION_FAILED'),
      });
    }
  }
  return {
    ok: failures.length === 0,
    runs,
    failures,
  };
}
