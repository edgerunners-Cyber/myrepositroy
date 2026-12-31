import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  closePool,
  getPool,
  withTransaction,
} from '../lib/postgres.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import {
  flattenMetrics,
  recordHashFor,
  transformProductPerformanceRow,
} from '../lib/commerce-intelligence.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  OptimizationExperimentService,
} from '../workflow-platform/optimization-experiment-service.mjs';
import {
  buildOptimizationCheckpointWindows,
  evaluateOptimizationPerformance,
  optimizationEvaluationPolicy,
  shouldEvaluateOptimizationCheckpoint,
  sgtDate,
  summarizeProductPerformance,
  zeroProductPerformanceSummary,
} from '../workflow-platform/optimization-monitor.mjs';

const STORES = Object.freeze([
  'CNSGCBCPLLCV',
  'CNSGCBJMLLT8',
  'SGSGLCFVLL93',
  'SGSGLCJVLL6X',
]);
const REGION = 'SG';
const SOURCE = 'product_optimization_monitor';
const COMMAND = 'monitor/product-optimization-seven-day';
const ARGUMENTS = process.argv.slice(2);
const EXECUTE = ARGUMENTS.includes('--execute');
const REOPTIMIZE = ARGUMENTS.includes('--reoptimize');
const USER_AUTHORIZED = ARGUMENTS.includes('--user-authorized');
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIRECTORY, '..');
const RUN_ID = crypto.randomUUID();

function optionValue(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

function selectedStores() {
  const configured = optionValue('stores');
  if (!configured) return [...STORES];
  const stores = configured.split(',').map((value) => value.trim());
  if (
    stores.length === 0
    || stores.some((value) => !STORES.includes(value))
  ) {
    throw new Error('stores selection invalid');
  }
  return [...new Set(stores)];
}

function parseNow() {
  const configured = optionValue('now');
  if (!configured) return new Date();
  const parsed = new Date(configured);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error('--now must be an ISO timestamp');
  }
  return parsed;
}

function measurementKey(experimentId, checkpointDay) {
  return `${experimentId}:${checkpointDay}`;
}

async function loadMonitoringExperiments(pool, stores) {
  return (await pool.query(
    `SELECT experiment.experiment_id,
            experiment.round_id,
            experiment.round_number,
            experiment.store_code,
            experiment.product_id,
            experiment.effective_at,
            experiment.monitor_source,
            profile.shop_id,
            profile.shop_cipher,
            profile.token_source
       FROM workflow_platform.optimization_experiment experiment
       JOIN workflow_platform.shop_authorization_profile profile
         ON profile.shop_code = experiment.store_code
        AND profile.credential_status = 'authorized'
      WHERE experiment.state = 'monitoring'
        AND experiment.effective_at IS NOT NULL
        AND experiment.store_code = ANY($1::text[])
      ORDER BY experiment.store_code, experiment.product_id, experiment.round_number`,
    [stores],
  )).rows;
}

async function loadLatestMeasurements(pool, experimentIds) {
  if (experimentIds.length === 0) return new Map();
  const rows = (await pool.query(
    `SELECT DISTINCT ON (experiment_id, checkpoint_day)
            measurement_id, experiment_id, checkpoint_day,
            window_start, window_end, source_watermark, sample_state,
            metrics, quality_flags, created_at
       FROM workflow_platform.optimization_measurement
      WHERE experiment_id = ANY($1::uuid[])
      ORDER BY experiment_id, checkpoint_day, measurement_id DESC`,
    [experimentIds],
  )).rows;
  return new Map(rows.map((row) => [
    measurementKey(row.experiment_id, row.checkpoint_day),
    {
      measurementId: String(row.measurement_id),
      experimentId: row.experiment_id,
      checkpointDay: row.checkpoint_day,
      windowStart: typeof row.window_start === 'string'
        ? row.window_start
        : new Date(row.window_start).toISOString().slice(0, 10),
      windowEnd: typeof row.window_end === 'string'
        ? row.window_end
        : new Date(row.window_end).toISOString().slice(0, 10),
      sourceWatermark: new Date(row.source_watermark).toISOString(),
      sampleState: row.sample_state,
      metrics: row.metrics,
      qualityFlags: row.quality_flags ?? [],
    },
  ]));
}

async function loadDecisions(pool, experimentIds) {
  if (experimentIds.length === 0) return new Map();
  const rows = (await pool.query(
    `SELECT decision_id, experiment_id, checkpoint_day,
            decision, action, created_at
       FROM workflow_platform.optimization_decision
      WHERE experiment_id = ANY($1::uuid[])
      ORDER BY experiment_id, checkpoint_day, decision_id`,
    [experimentIds],
  )).rows;
  const byExperiment = new Map();
  for (const row of rows) {
    const list = byExperiment.get(row.experiment_id) ?? [];
    list.push({
      decisionId: row.decision_id,
      checkpointDay: row.checkpoint_day,
      decision: row.decision,
      action: row.action,
      createdAt: new Date(row.created_at).toISOString(),
    });
    byExperiment.set(row.experiment_id, list);
  }
  return byExperiment;
}

async function persistPerformanceRows({
  shop,
  rows,
  window,
  storedObject,
}) {
  if (rows.length === 0) return;
  const observedAt = new Date(storedObject.fetchedAtUtc);
  await withTransaction(async (transaction) => {
    for (const row of rows) {
      const recordHash = recordHashFor({
        domain: 'product_performance',
        entity_id: row.entity_id,
        related_id: '',
        scope: 'traffic_source:ALL',
        window_start: window.windowStart,
        window_end: window.windowEnd,
        metrics: row.metrics,
        context: row.context,
      });
      const inserted = await transaction.query(
        `INSERT INTO core.commerce_entity_observation (
             region, shop_id, domain, entity_id, related_id,
             window_start, window_end, scope, record_hash,
             source_object_sha256, run_id, observed_at, fetched_at,
             metrics, context
         ) VALUES (
             $1, $2, 'product_performance', $3, '', $4::date, $5::date,
             'traffic_source:ALL', $6, $7, $8::uuid, $9, $9,
             $10::jsonb, $11::jsonb
         )
         ON CONFLICT DO NOTHING
         RETURNING observation_id`,
        [
          REGION,
          shop.shop_id,
          row.entity_id,
          window.windowStart,
          window.windowEnd,
          recordHash,
          storedObject.objectSha256,
          RUN_ID,
          observedAt,
          JSON.stringify(row.metrics),
          JSON.stringify(row.context),
        ],
      );
      if (!inserted.rowCount) continue;
      for (const fact of flattenMetrics(row.metrics)) {
        await transaction.query(
          `INSERT INTO core.commerce_metric_fact (
               region, shop_id, domain, entity_id, related_id,
               window_start, window_end, scope, metric_path, metric_value,
               value_kind, record_hash, source_object_sha256, run_id,
               observed_at, fetched_at
           ) VALUES (
               $1, $2, 'product_performance', $3, '', $4::date, $5::date,
               'traffic_source:ALL', $6, $7, $8, $9, $10, $11::uuid,
               $12, $12
           )
           ON CONFLICT DO NOTHING`,
          [
            REGION,
            shop.shop_id,
            row.entity_id,
            window.windowStart,
            window.windowEnd,
            fact.metric_path,
            fact.metric_value,
            fact.value_kind,
            recordHash,
            storedObject.objectSha256,
            RUN_ID,
            observedAt,
          ],
        );
      }
    }
  });
}

async function collectPerformanceWindow({
  client,
  shop,
  window,
}) {
  const products = new Map();
  const seenTokens = new Set();
  let pageToken = null;
  let pageCount = 0;
  let rowCount = 0;
  let sourceWatermark = null;
  for (let page = 0; page < 100; page += 1) {
    const result = await client.request({
      endpoint: '/analytics/202611/shop_products/performance',
      method: 'GET',
      query: {
        shop_cipher: shop.shop_cipher,
        start_date_ge: window.windowStart,
        end_date_lt: window.windowEnd,
        currency_mode: 'LOCAL',
        page_size: 100,
        sort_field: 'GMV',
        sort_order: 'DESC',
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      runId: RUN_ID,
      source: SOURCE,
      storeRaw: EXECUTE,
    });
    if (result.storedObject) {
      await registerResponseManifest(result.storedObject);
      const fetchedAt = new Date(result.storedObject.fetchedAtUtc);
      sourceWatermark = sourceWatermark === null || fetchedAt > sourceWatermark
        ? fetchedAt
        : sourceWatermark;
    }
    pageCount += 1;
    const rawRows = Array.isArray(result.payload?.data?.products)
      ? result.payload.data.products
      : [];
    const transformed = rawRows
      .map(transformProductPerformanceRow)
      .filter(Boolean);
    rowCount += transformed.length;
    if (EXECUTE) {
      await persistPerformanceRows({
        shop,
        rows: transformed,
        window,
        storedObject: result.storedObject,
      });
    }
    for (const row of transformed) {
      const summary = summarizeProductPerformance(row.metrics);
      products.set(row.entity_id, summary);
    }
    const next = result.payload?.data?.next_page_token;
    if (!next || next === pageToken || seenTokens.has(next)) break;
    if (page === 99) {
      throw new Error('OPTIMIZATION_MONITOR_PAGE_LIMIT');
    }
    seenTokens.add(next);
    pageToken = next;
  }
  return {
    products,
    pageCount,
    rowCount,
    sourceWatermark: (
      sourceWatermark ?? new Date()
    ).toISOString(),
  };
}

async function getProductStatus({
  client,
  shop,
  productId,
  cache,
}) {
  const key = `${shop.shop_id}:${productId}`;
  if (cache.has(key)) return cache.get(key);
  const result = await client.request({
    endpoint: `/product/202309/products/${productId}`,
    method: 'GET',
    query: {
      shop_cipher: shop.shop_cipher,
    },
    runId: RUN_ID,
    source: SOURCE,
    storeRaw: EXECUTE,
  });
  if (result.storedObject) {
    await registerResponseManifest(result.storedObject);
  }
  const product = result.payload?.data?.product ?? result.payload?.data ?? {};
  const status = typeof product.status === 'string'
    ? product.status
    : (typeof product.product_status === 'string'
      ? product.product_status
      : 'unknown');
  cache.set(key, status);
  return status;
}

async function runReoptimization({ stores, now }) {
  const compact = now.toISOString()
    .replace(/[-:.TZ]/gu, '')
    .slice(0, 14);
  const roundId = [
    'product-optimization-cycle',
    compact,
    crypto.randomUUID().slice(0, 8),
  ].join('-');
  const child = spawnSync(
    process.execPath,
    [
      path.join(PROJECT_ROOT, 'scripts', 'product-optimization-all.mjs'),
      '--execute',
      '--user-authorized',
      `--round-id=${roundId}`,
      `--stores=${stores.join(',')}`,
      '--concurrency=4',
    ],
    {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  return {
    attempted: true,
    roundId,
    exitCode: child.status,
    ok: child.status === 0,
  };
}

async function main() {
  if (REOPTIMIZE && (!EXECUTE || !USER_AUTHORIZED)) {
    throw new Error(
      'Automatic reoptimization requires --execute --user-authorized',
    );
  }
  const now = parseNow();
  const stores = selectedStores();
  const pool = getPool();
  const runner = new OptimizationExperimentService({ pool });
  const experiments = await loadMonitoringExperiments(pool, stores);
  const experimentIds = experiments.map((item) => item.experiment_id);
  let latestMeasurements = await loadLatestMeasurements(pool, experimentIds);
  const decisionsByExperiment = await loadDecisions(pool, experimentIds);
  const scheduled = new Map();
  for (const experiment of experiments) {
    const windows = buildOptimizationCheckpointWindows(
      experiment.effective_at,
      now,
    );
    experiment.windows = windows;
    for (const window of windows) {
      if (!window.due) continue;
      const latest = latestMeasurements.get(
        measurementKey(
          experiment.experiment_id,
          window.checkpointDay,
        ),
      );
      if (latest?.sampleState === 'complete') continue;
      const key = `${experiment.store_code}:${window.windowStart}:${window.windowEnd}`;
      const entry = scheduled.get(key) ?? {
        storeCode: experiment.store_code,
        windowStart: window.windowStart,
        windowEnd: window.windowEnd,
        experiments: new Set(),
      };
      entry.experiments.add(experiment.experiment_id);
      scheduled.set(key, entry);
    }
  }
  const byStore = new Map();
  for (const entry of scheduled.values()) {
    const item = byStore.get(entry.storeCode) ?? [];
    item.push(entry);
    byStore.set(entry.storeCode, item);
  }
  const clients = new Map();
  for (const storeCode of byStore.keys()) {
    const profile = experiments.find(
      (experiment) => experiment.store_code === storeCode,
    );
    const accountId = profile.token_source === 'shop'
      ? `${REGION}:${profile.shop_id}`
      : REGION;
    clients.set(
      storeCode,
      new TikTokShopClient({
        region: REGION,
        shopId: profile.shop_id,
        accountId,
      }),
    );
  }
  if (EXECUTE) {
    await startRun({
      runId: RUN_ID,
      region: REGION,
      command: COMMAND,
      metadata: {
        stores,
        now: now.toISOString(),
        experiments: experiments.length,
        scheduled_windows: scheduled.size,
        mode: 'official_read_only_performance_monitoring',
      },
    });
  }
  const failures = [];
  const productStatusCache = new Map();
  let pages = 0;
  let rows = 0;
  let recorded = 0;
  let duplicates = 0;
  try {
    for (const [storeCode, windows] of byStore.entries()) {
      const shop = experiments.find(
        (experiment) => experiment.store_code === storeCode,
      );
      for (const window of windows) {
        try {
          const collected = await collectPerformanceWindow({
            client: clients.get(storeCode),
            shop,
            window,
          });
          pages += collected.pageCount;
          rows += collected.rowCount;
          const dueExperiments = experiments.filter((experiment) => (
            experiment.store_code === storeCode
            && window.experiments.has(experiment.experiment_id)
          ));
          for (const experiment of dueExperiments) {
            const checkpointDay = experiment.windows.find((candidate) => (
              candidate.due
              && candidate.windowStart === window.windowStart
              && candidate.windowEnd === window.windowEnd
              && !(
                latestMeasurements.get(
                  measurementKey(
                    experiment.experiment_id,
                    candidate.checkpointDay,
                  ),
                )?.sampleState === 'complete'
              )
            ))?.checkpointDay;
            if (checkpointDay === undefined) continue;
            if (!EXECUTE) continue;
            const result = collected.products.get(experiment.product_id);
            let summary = result;
            if (!summary && checkpointDay === 0) {
              summary = zeroProductPerformanceSummary('SGD');
              summary.qualityFlags = ['PRODUCT_ABSENT_ZERO_BASELINE'];
            } else if (!summary) {
              try {
                const status = await getProductStatus({
                  client: clients.get(storeCode),
                  shop,
                  productId: experiment.product_id,
                  cache: productStatusCache,
                });
                summary = zeroProductPerformanceSummary('SGD');
                if (['ACTIVATE', 'ACTIVE'].includes(status)) {
                  summary.qualityFlags = [
                    'PRODUCT_ABSENT_CONFIRMED_ACTIVE',
                  ];
                } else {
                  const code = status
                    .toUpperCase()
                    .replace(/[^A-Z0-9_.:-]/gu, '_')
                    .slice(0, 80);
                  summary.qualityFlags = [
                    `PRODUCT_NOT_ACTIVE_${code || 'UNKNOWN'}`,
                  ];
                  summary.complete = false;
                }
              } catch {
                summary = zeroProductPerformanceSummary('SGD');
                summary.qualityFlags = ['PRODUCT_STATUS_UNAVAILABLE'];
                summary.complete = false;
              }
            }
            const recordedMeasurement = await runner.recordMeasurement({
              experimentId: experiment.experiment_id,
              checkpointDay,
              windowStart: window.windowStart,
              windowEnd: window.windowEnd,
              sourceWatermark: collected.sourceWatermark,
              sampleState: summary.complete ? 'complete' : 'partial',
              metrics: summary.metrics,
              qualityFlags: summary.qualityFlags,
            });
            if (recordedMeasurement.duplicate) duplicates += 1;
            else recorded += 1;
          }
        } catch (error) {
          failures.push({
            storeCode,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            errorCode: error?.code ?? 'OPTIMIZATION_MONITOR_COLLECTION_FAILED',
            errorMessage: String(error?.message ?? 'collection failed')
              .replace(/\s+/gu, ' ')
              .slice(0, 220),
          });
        }
      }
    }
    latestMeasurements = await loadLatestMeasurements(pool, experimentIds);
    const decisions = [];
    const reoptimizeStores = new Set();
    if (EXECUTE && failures.length === 0) {
      for (const experiment of experiments) {
        const priorDecisions = decisionsByExperiment.get(
          experiment.experiment_id,
        ) ?? [];
        for (const window of experiment.windows
          .filter((item) => item.due && item.checkpointDay >= 7)
          .sort((left, right) => left.checkpointDay - right.checkpointDay)) {
          if (!shouldEvaluateOptimizationCheckpoint(
            priorDecisions,
            window.checkpointDay,
          )) {
            continue;
          }
          const baseline = latestMeasurements.get(
            measurementKey(experiment.experiment_id, 0),
          );
          const current = latestMeasurements.get(
            measurementKey(
              experiment.experiment_id,
              window.checkpointDay,
            ),
          );
          if (
            baseline?.sampleState !== 'complete'
            || current?.sampleState !== 'complete'
          ) continue;
          const evaluation = evaluateOptimizationPerformance({
            baseline,
            current,
            currentDays: window.checkpointDay,
          });
          const basis = {
            policyVersion: 'optimization-seven-day-policy.v1',
            evaluatedAt: now.toISOString(),
            baselineMeasurementId: baseline.measurementId,
            currentMeasurementId: current.measurementId,
            baselineMetrics: baseline.metrics,
            currentMetrics: current.metrics,
            evaluation,
          };
          const recordedDecision = await runner.recordDecision({
            experimentId: experiment.experiment_id,
            checkpointDay: window.checkpointDay,
            baselineMeasurementId: baseline.measurementId,
            currentMeasurementId: current.measurementId,
            decision: evaluation.decision,
            action: evaluation.action,
            basis,
          });
          decisions.push({
            experimentId: experiment.experiment_id,
            storeCode: experiment.store_code,
            productId: experiment.product_id,
            checkpointDay: window.checkpointDay,
            decision: evaluation.decision,
            action: evaluation.action,
            reasonCodes: evaluation.reasonCodes,
            duplicate: recordedDecision.duplicate,
          });
          priorDecisions.push({
            decisionId: recordedDecision.decisionId,
            checkpointDay: window.checkpointDay,
            decision: evaluation.decision,
            action: evaluation.action,
            createdAt: now.toISOString(),
          });
          decisionsByExperiment.set(
            experiment.experiment_id,
            priorDecisions,
          );
          if (evaluation.action === 'reoptimize') {
            await runner.close({
              experimentId: experiment.experiment_id,
              outcome: evaluation.decision,
            });
            reoptimizeStores.add(experiment.store_code);
            break;
          }
        }
      }
    }
    let reoptimization = null;
    if (
      REOPTIMIZE
      && EXECUTE
      && failures.length === 0
      && reoptimizeStores.size > 0
    ) {
      reoptimization = await runReoptimization({
        stores: [...reoptimizeStores].sort(),
        now,
      });
      if (!reoptimization.ok) {
        failures.push({
          stage: 'reoptimization',
          errorCode: 'OPTIMIZATION_REOPTIMIZATION_FAILED',
          exitCode: reoptimization.exitCode,
        });
      }
    }
    const summary = {
      ok: failures.length === 0,
      mode: EXECUTE ? 'execute' : 'dry_run',
      runId: RUN_ID,
      now: now.toISOString(),
      sgtDate: sgtDate(now),
      stores,
      monitoringExperiments: experiments.length,
      scheduledWindows: scheduled.size,
      pages,
      rows,
      measurementsRecorded: recorded,
      measurementDuplicates: duplicates,
      decisions,
      reoptimization,
      failures,
      externalWrites: reoptimization?.attempted ? null : 0,
    };
    if (EXECUTE) {
      await finishRun({
        runId: RUN_ID,
        status: failures.length === 0 ? 'succeeded' : 'partial',
        errorMessage: failures.length === 0
          ? null
          : `Optimization monitor failures: ${failures.length}`,
        metadata: summary,
      });
    }
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (!summary.ok) process.exitCode = 1;
  } catch (error) {
    if (EXECUTE) {
      await finishRun({
        runId: RUN_ID,
        status: 'failed',
        errorMessage: String(error?.message ?? error).slice(0, 500),
        metadata: {
          stores,
          pages,
          rows,
          recorded,
          failures,
        },
      }).catch(() => {});
    }
    throw error;
  }
}

try {
  await main();
} finally {
  await closePool();
}
