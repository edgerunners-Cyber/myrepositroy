import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  WMS_FRESHNESS_SLA_MINUTES,
  WMS_ROOT_DATASETS,
  WMS_MAINTENANCE_FAILURE_KEY,
  WMS_STALE_RUN_MAX_AGE_MS,
  buildWmsFindings,
  buildWmsMaintenanceFailureFinding,
  buildWmsDatasetQueries,
  collectWmsMaintenanceData,
  recoverStaleWmsMaintenanceRuns,
  resolveWmsMaintenanceProfile,
  runWmsMaintenanceProviders,
  syncWmsWorkOrders,
} from '../lib/wms/maintenance.mjs';
import {
  WMS_SNAPSHOT_DATASETS,
  collectWmsData,
} from '../lib/wms/operations.mjs';

const now = new Date('2026-12-28T05:00:00.000Z');
const freshAt = '2026-12-28T04:55:00.000Z';
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function freshSnapshots() {
  return WMS_SNAPSHOT_DATASETS.map((dataset) => ({
    dataset,
    run_id: `run-${dataset}`,
    status: 'succeeded',
    completed_at: freshAt,
    complete_pagination: true,
    error_code: null,
    last_success_at: freshAt,
  }));
}

function cleanInput() {
  return {
    now,
    fullSnapshots: freshSnapshots(),
    detailBacklogs: [],
    rootConsistency: WMS_ROOT_DATASETS.map((item) => ({
      dataset: item.dataset,
      observation_roots: 1,
      current_roots: 1,
      missing_from_current: 0,
      absent_from_observations: 0,
    })),
    reconciliations: ['inventory', 'outbound_order', 'shipment', 'return', 'inbound']
      .map((kind) => ({
        reconciliation_kind: kind,
        status: 'succeeded',
      })),
  };
}

test('healthy WMS maintenance creates no findings', () => {
  assert.deepEqual(buildWmsFindings(cleanInput()), []);
  assert.ok(
    Object.values(WMS_FRESHNESS_SLA_MINUTES).every(
      (minutes) => Number.isSafeInteger(minutes) && minutes > 0,
    ),
  );
});

test('filtered or extended full snapshot success is not reported as failure', () => {
  const [product] = freshSnapshots().filter(
    (item) => item.dataset === 'product',
  );
  assert.deepEqual(buildWmsFindings({
    now,
    providerCode: 'miaoshou_erp',
    snapshotDatasets: ['product'],
    rootDatasets: [],
    reconciliationKinds: [],
    fullSnapshots: [{
      ...product,
      complete_pagination: false,
    }],
  }), []);
});

test('WMS maintenance findings cover sync, freshness, details, roots and reconciliation', () => {
  const input = cleanInput();
  input.fullSnapshots.find((item) => item.dataset === 'product').status = 'failed';
  input.fullSnapshots.find((item) => item.dataset === 'asn').last_success_at =
    '2026-12-28T03:00:00.000Z';
  input.fullSnapshots.find((item) => item.dataset === 'merchant').last_success_at =
    null;
  input.detailBacklogs = [{ dataset: 'outbound_order', pending: 12 }];
  const asnRootIndex = input.rootConsistency.findIndex(
    (item) => item.dataset === 'asn',
  );
  input.rootConsistency[asnRootIndex] = {
    dataset: 'asn',
    observation_roots: 3,
    current_roots: 2,
    missing_from_current: 1,
    absent_from_observations: 0,
  };
  input.reconciliations.find((item) => item.reconciliation_kind === 'return')
    .status = 'failed';
  input.reconciliations = input.reconciliations.filter(
    (item) => item.reconciliation_kind !== 'inbound',
  );

  const findings = buildWmsFindings(input);
  const byKey = new Map(findings.map((item) => [item.dedupeKey, item]));
  assert.equal(byKey.get('wms_snapshot_failure:product').severity, 'P1');
  assert.equal(byKey.get('wms_freshness:asn').severity, 'P2');
  assert.equal(byKey.get('wms_freshness:merchant').severity, 'P1');
  assert.equal(byKey.get('wms_detail_backlog:outbound_order').category, 'integrity');
  assert.equal(byKey.get('wms_root_consistency:asn').severity, 'P1');
  assert.equal(byKey.get('wms_reconciliation_failure:return').severity, 'P1');
  assert.equal(byKey.get('wms_reconciliation_failure:inbound').severity, 'P1');
  assert.equal(
    findings.every((item) => item.evidence.maintenanceDomain === 'wms'),
    true,
  );
});

test('explicit collector and reconciliation failures override stale success evidence', () => {
  const findings = buildWmsFindings({
    ...cleanInput(),
    collectionFailures: [{
      phase: 'snapshot',
      dataset: 'warehouse',
      code: 'WMS_RATE_LIMIT',
    }],
    reconciliationFailures: [{
      kind: 'shipment',
      code: 'WMS_RECONCILIATION_FAILED',
    }],
  });
  const byKey = new Map(findings.map((item) => [item.dedupeKey, item]));
  assert.equal(
    byKey.get('wms_snapshot_failure:warehouse').evidence.errorCode,
    'WMS_RATE_LIMIT',
  );
  assert.equal(
    byKey.get('wms_reconciliation_failure:shipment').evidence.status,
    'failed',
  );
});

test('open WMS source errors become scoped maintenance findings', () => {
  const findings = buildWmsFindings({
    ...cleanInput(),
    sourceIssues: [
      {
        dataset: 'outbound_order',
        rule_code: 'missing_order_id',
        severity: 'error',
        row_count: 1,
      },
      {
        dataset: 'warehouse',
        rule_code: 'broken_root',
        severity: 'fatal',
        row_count: 2,
      },
    ],
  });
  const byKey = new Map(findings.map((item) => [item.dedupeKey, item]));
  assert.equal(
    byKey.get(
      'wms_source_issue:outbound_order:missing_order_id',
    ).severity,
    'P2',
  );
  assert.equal(
    byKey.get(
      'wms_source_issue:warehouse:broken_root',
    ).severity,
    'P1',
  );
  assert.equal(
    byKey.get(
      'wms_source_issue:outbound_order:missing_order_id',
    ).evidence.rowCount,
    1,
  );
});

test('WMS maintenance task failure creates one isolated P1 work order', () => {
  const order = buildWmsMaintenanceFailureFinding('WMS_AUTH_FAILED');
  assert.equal(order.dedupeKey, WMS_MAINTENANCE_FAILURE_KEY);
  assert.equal(order.severity, 'P1');
  assert.equal(order.category, 'run_failure');
  assert.equal(order.evidence.maintenanceDomain, 'wms');
  assert.equal(order.evidence.signal, 'maintenance_failure');
  assert.equal(order.evidence.errorCode, 'WMS_AUTH_FAILED');
});

test('Miaoshou maintenance profile stays within supported warehouse datasets', () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(projectRoot, 'config', 'wms', 'providers', 'miaoshou_erp.json'),
      'utf8',
    ),
  );
  const profile = resolveWmsMaintenanceProfile('miaoshou_erp', manifest);
  assert.deepEqual(
    profile.snapshotDatasets,
    Object.keys(manifest.datasets)
      .filter((dataset) => manifest.capabilities[dataset] !== 'unsupported')
      .sort(),
  );
  assert.equal(
    ['warehouse', 'product', 'inventory_balance'].every(
      (dataset) => profile.snapshotDatasets.includes(dataset),
    ),
    true,
  );
  assert.equal(profile.snapshotDatasets.includes('package'), false);
  assert.equal(profile.snapshotDatasets.includes('after_sales_cancel'), false);
  assert.deepEqual(profile.reconciliationKinds, ['inventory']);
  assert.deepEqual(profile.detailDatasets, []);
  assert.deepEqual(profile.rootDatasets, []);
  assert.equal(profile.detailBatchLimit, null);
  assert.equal(profile.detailCatchupRounds, 0);
  assert.equal(profile.proposeSkuMappings, true);
  assert.equal(profile.proposeOrderLinks, false);
  assert.equal(profile.proposePackageLinks, false);
});

test('Boostware maintenance bounds and round-robins detail backlog', async () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(projectRoot, 'config', 'wms', 'providers', 'boostware.json'),
      'utf8',
    ),
  );
  const profile = resolveWmsMaintenanceProfile('boostware', manifest);
  assert.equal(profile.detailBatchLimit, 96);
  assert.equal(profile.detailCatchupRounds, 1);
  const calls = [];
  const runtime = {
    manifest: { rateLimit: { maxConcurrency: 2 } },
    syncService: {
      syncSnapshot: async () => {
        throw new Error('snapshot must not run');
      },
      refreshDetail: async ({ dataset, recordId }) => {
        calls.push(`${dataset}:${recordId}`);
        return {
          createdCount: 1,
          updatedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
        };
      },
    },
  };
  const ids = {
    asn: ['asn-1', 'asn-2'],
    outbound_order: ['out-1', 'out-2', 'out-3', 'out-4'],
    return_order: ['ret-1', 'ret-2'],
  };
  const output = await collectWmsData({
    pool: {
      async query(_sql, params) {
        return {
          rows: (ids[params[1]] ?? []).map((external_id) => ({ external_id })),
        };
      },
    },
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['asn', 'outbound_order', 'return_order'],
    detailDatasets: ['asn', 'outbound_order', 'return_order'],
    runSnapshots: false,
    detailLimit: 4,
    requestedConcurrency: 2,
  });
  assert.equal(output.detail_count, 4);
  assert.equal(calls.length, 4);
  assert.equal(
    calls.filter((value) => value.startsWith('asn:')).length,
    2,
  );
  assert.equal(
    calls.filter((value) => value.startsWith('outbound_order:')).length,
    1,
  );
  assert.equal(
    calls.filter((value) => value.startsWith('return_order:')).length,
    1,
  );
});

test('Boostware detail catch-up is bounded to one extra batch and fails closed', async () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(projectRoot, 'config', 'wms', 'providers', 'boostware.json'),
      'utf8',
    ),
  );
  const profile = resolveWmsMaintenanceProfile('boostware', manifest);
  const calls = [];
  const collection = ({
    ok = true,
    detailCount,
  }) => ({
    ok,
    collected_at: '2026-12-29T10:00:00.000Z',
    source_account_id: 'source-1',
    concurrency: 4,
    snapshots: [],
    detail_count: detailCount,
    detail_summary: {
      created: detailCount,
      updated: 0,
      unchanged: 0,
      failed: ok ? 0 : 1,
    },
    failures: ok ? [] : [{ phase: 'detail', code: 'SYNTHETIC_FAILURE' }],
    skips: [],
  });
  const merged = await collectWmsMaintenanceData({
    profile,
    baseOptions: { synthetic: true },
    collect: async (options) => {
      calls.push(options);
      return collection({ detailCount: calls.length === 1 ? 96 : 18 });
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].runSnapshots, true);
  assert.equal(calls[0].detailLimit, 96);
  assert.equal(calls[1].runSnapshots, false);
  assert.equal(calls[1].detailLimit, 96);
  assert.equal(merged.detail_count, 114);
  assert.equal(merged.ok, true);

  const failedCalls = [];
  const failed = await collectWmsMaintenanceData({
    profile,
    baseOptions: { synthetic: true },
    collect: async (options) => {
      failedCalls.push(options);
      return collection({
        ok: failedCalls.length === 1,
        detailCount: 96,
      });
    },
  });
  assert.equal(failedCalls.length, 2);
  assert.equal(failed.ok, false);
  assert.equal(failed.failures.length, 1);
});

test('Miaoshou maintenance builds a bounded Singapore turnover window', () => {
  assert.deepEqual(
    buildWmsDatasetQueries(
      'miaoshou_erp',
      new Date('2026-12-29T06:00:00.000Z'),
    ),
    {
      turnover_stat: {
        gmtStart: '2026-11-29',
        gmtEnd: '2026-12-29',
      },
      sales_stat: {
        gmtStart: '2026-11-29',
        gmtEnd: '2026-12-29',
      },
      order_stat_item: {
        dtStart: '2026-11-29',
        dtEnd: '2026-12-29',
        currency: 'SGD',
        dimension: 'sku',
      },
      after_sales_return: {
        platform: 'tiktok',
        gmtStartFrom: '2026-11-29',
        gmtStartTo: '2026-12-29',
      },
    },
  );
  assert.deepEqual(buildWmsDatasetQueries('boostware'), {});
});

test('Miaoshou findings are provider scoped and do not inherit Boostware gaps', () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(projectRoot, 'config', 'wms', 'providers', 'miaoshou_erp.json'),
      'utf8',
    ),
  );
  const profile = resolveWmsMaintenanceProfile('miaoshou_erp', manifest);
  const fullSnapshots = profile.snapshotDatasets.map((dataset) => ({
    dataset,
    status: 'succeeded',
    complete_pagination: true,
    last_success_at: freshAt,
  }));
  fullSnapshots.find((item) => item.dataset === 'warehouse').status = 'failed';
  const findings = buildWmsFindings({
    now,
    providerCode: profile.providerCode,
    snapshotDatasets: profile.snapshotDatasets,
    rootDatasets: profile.rootDatasets,
    reconciliationKinds: profile.reconciliationKinds,
    fullSnapshots,
    reconciliations: [{
      reconciliation_kind: 'inventory',
      status: 'succeeded',
    }],
  });
  assert.deepEqual(
    findings.map((item) => item.dedupeKey),
    ['wms:miaoshou_erp:wms_snapshot_failure:warehouse'],
  );
  assert.equal(findings[0].evidence.wmsProviderCode, 'miaoshou_erp');
  assert.equal(
    findings.some((item) => item.dedupeKey.includes(':merchant')),
    false,
  );
});

test('provider maintenance failure keys stay isolated', () => {
  const miaoshou = buildWmsMaintenanceFailureFinding('WMS_AUTH_FAILED', {
    providerCode: 'miaoshou_erp',
  });
  const boostware = buildWmsMaintenanceFailureFinding('WMS_AUTH_FAILED');
  assert.equal(
    miaoshou.dedupeKey,
    `wms:miaoshou_erp:${WMS_MAINTENANCE_FAILURE_KEY}`,
  );
  assert.equal(miaoshou.evidence.wmsProviderCode, 'miaoshou_erp');
  assert.equal(boostware.dedupeKey, WMS_MAINTENANCE_FAILURE_KEY);
});

test('one provider outage does not stop other WMS provider maintenance', async () => {
  const calls = [];
  const result = await runWmsMaintenanceProviders({
    providerCodes: ['miaoshou_erp', 'boostware'],
    async runProvider({ providerCode }) {
      calls.push(providerCode);
      if (providerCode === 'boostware') {
        const error = new Error('provider unavailable');
        error.code = 'WMS_AUTH_FAILED';
        error.maintenanceRunId = 'boostware-run';
        throw error;
      }
      return {
        ok: true,
        provider_code: providerCode,
        maintenance_run_id: 'miaoshou-run',
        status: 'succeeded',
      };
    },
  });
  assert.deepEqual(calls, ['boostware', 'miaoshou_erp']);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'partial');
  assert.equal(result.provider_count, 2);
  assert.equal(result.failed_provider_count, 1);
  assert.equal(result.provider_runs[0].error_code, 'WMS_AUTH_FAILED');
  assert.equal(result.provider_runs[1].maintenance_run_id, 'miaoshou-run');
});

test('stale WMS maintenance recovery closes only expired running rows', async () => {
  const now = new Date('2026-12-28T11:30:00.000Z');
  let captured;
  const recovered = await recoverStaleWmsMaintenanceRuns(
    {
      async query(sql, params) {
        captured = { sql, params };
        return {
          rows: [{
            maintenance_run_id: 'stale-run',
            trigger_source: 'manual',
            started_at: '2026-12-28T10:04:02.131Z',
            error_summary: 'WMS_MAINTENANCE_STALE_RECOVERY',
          }],
        };
      },
    },
    now,
  );
  assert.equal(captured.params[0], now);
  assert.equal(
    captured.params[1].getTime(),
    now.getTime() - WMS_STALE_RUN_MAX_AGE_MS,
  );
  assert.match(captured.sql, /WHERE status = 'running'/);
  assert.match(captured.sql, /AND started_at < \$2/);
  assert.match(captured.sql, /WMS_MAINTENANCE_STALE_RECOVERY/);
  assert.deepEqual(recovered, [{
    maintenance_run_id: 'stale-run',
    trigger_source: 'manual',
    started_at: '2026-12-28T10:04:02.131Z',
    error_summary: 'WMS_MAINTENANCE_STALE_RECOVERY',
  }]);
});

test('WMS work orders dedupe, reopen and resolve from observed health', async () => {
  const orders = new Map([[
    'wms_freshness:asn',
    { status: 'resolved' },
  ]]);
  const client = {
    async query(sql, params = []) {
      if (sql.includes('SELECT work_order_id, status')) {
        const row = orders.get(params[0]);
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
      }
      if (sql.includes('INSERT INTO ops.work_order')) {
        orders.set(params[0], { status: 'open' });
        return { rows: [] };
      }
      if (sql.includes('UPDATE ops.work_order') && sql.includes('occurrence_count')) {
        if (params[7]) orders.set(params[0], { status: 'open' });
        return { rows: [] };
      }
      if (sql.includes('SELECT dedupe_key') && sql.includes('maintenanceDomain')) {
        return {
          rows: [...orders.entries()]
            .filter(([, value]) => !['resolved', 'closed'].includes(value.status))
            .map(([dedupe_key]) => ({ dedupe_key })),
        };
      }
      if (sql.includes("SET status = 'resolved'")) {
        orders.set(params[0], { status: 'resolved' });
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in mock: ${sql}`);
    },
  };
  const findings = buildWmsFindings({
    ...cleanInput(),
    fullSnapshots: freshSnapshots().map((item) =>
      item.dataset === 'asn'
        ? { ...item, last_success_at: null }
        : item,
    ),
  });
  const reopened = await syncWmsWorkOrders(client, findings);
  assert.equal(reopened.reopened, 1);
  assert.equal(orders.get('wms_freshness:asn').status, 'open');

  const resolved = await syncWmsWorkOrders(client, []);
  assert.equal(resolved.resolved, 1);
  assert.equal(orders.get('wms_freshness:asn').status, 'resolved');
});

test('WMS detail concurrency never exceeds provider limit', async () => {
  const pool = {
    query: async () => ({ rows: [] }),
  };
  const runtime = {
    manifest: { rateLimit: { maxConcurrency: 4 } },
    syncService: {
      syncSnapshot: async () => {
        throw new Error('snapshot must not run when concurrency is invalid');
      },
      refreshDetail: async () => ({}) ,
    },
  };
  await assert.rejects(
    collectWmsData({
      pool,
      runtime,
      sourceAccountId: 'source-1',
      datasets: ['asn'],
      refreshDetails: false,
      requestedConcurrency: 5,
    }),
    /--concurrency must be between 1 and 4/,
  );
  const output = await collectWmsData({
    pool,
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['asn'],
    refreshDetails: false,
    runSnapshots: false,
  });
  assert.equal(output.concurrency, 4);
});

test('WMS snapshots use one bounded queue without losing dataset results', async () => {
  let active = 0;
  let maximumActive = 0;
  const runtime = {
    manifest: { rateLimit: { maxConcurrency: 4 } },
    syncService: {
      syncSnapshot: async ({ dataset }) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return {
          dataset,
          createdCount: 1,
          updatedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
        };
      },
      refreshDetail: async () => {
        throw new Error('detail must not run');
      },
    },
  };
  const output = await collectWmsData({
    pool: { query: async () => ({ rows: [] }) },
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['asn', 'warehouse', 'product', 'outbound_order'],
    refreshDetails: false,
    requestedConcurrency: 2,
  });
  assert.equal(maximumActive, 2);
  assert.deepEqual(
    output.snapshots.map((item) => item.dataset),
    ['asn', 'warehouse', 'product', 'outbound_order'],
  );
});

test('overlapping provider maintenance skips a locked dataset without failure', async () => {
  const runtime = {
    manifest: { rateLimit: { maxConcurrency: 1 } },
    syncService: {
      syncSnapshot: async () => {
        const error = new Error('already running');
        error.code = 'WMS_SYNC_IN_PROGRESS';
        throw error;
      },
      refreshDetail: async () => {
        throw new Error('detail must not run');
      },
    },
  };
  const output = await collectWmsData({
    pool: { query: async () => ({ rows: [] }) },
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['asn'],
    refreshDetails: false,
  });
  assert.equal(output.ok, true);
  assert.deepEqual(output.failures, []);
  assert.deepEqual(output.skips, [{
    phase: 'snapshot',
    dataset: 'asn',
    code: 'WMS_SYNC_IN_PROGRESS',
  }]);
});

test('provider-specific datasets receive their declared snapshot query', async () => {
  const calls = [];
  const runtime = {
    manifest: {
      rateLimit: { maxConcurrency: 1 },
      datasets: {
        warehouse: {},
        turnover_stat: {},
      },
    },
    syncService: {
      syncSnapshot: async ({ dataset, query }) => {
        calls.push({ dataset, query });
        return {
          dataset,
          createdCount: 1,
          updatedCount: 0,
          unchangedCount: 0,
          failedCount: 0,
        };
      },
      refreshDetail: async () => {
        throw new Error('detail must not run');
      },
    },
  };
  const output = await collectWmsData({
    pool: { query: async () => ({ rows: [] }) },
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['warehouse', 'turnover_stat'],
    detailDatasets: [],
    datasetQueries: {
      turnover_stat: {
        gmtStart: '2026-11-29',
        gmtEnd: '2026-12-29',
      },
    },
  });
  assert.equal(output.ok, true);
  assert.deepEqual(calls, [
    { dataset: 'warehouse', query: {} },
    {
      dataset: 'turnover_stat',
      query: {
        gmtStart: '2026-11-29',
        gmtEnd: '2026-12-29',
      },
    },
  ]);
});

test('WMS detail refresh shares workers across datasets', async () => {
  let active = 0;
  let maximumActive = 0;
  let asnStarted = false;
  let asnStartedBeforeOutboundFinished = false;
  let releaseOutbound = null;
  const outboundGate = new Promise((resolve) => {
    releaseOutbound = resolve;
  });
  const runtime = {
    manifest: { rateLimit: { maxConcurrency: 4 } },
    syncService: {
      syncSnapshot: async () => {
        throw new Error('snapshot must not run');
      },
      refreshDetail: async ({ dataset, recordId }) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          if (dataset === 'asn') {
            asnStarted = true;
            await Promise.resolve();
          } else if (recordId === 'outbound-1') {
            await Promise.resolve();
          } else if (recordId === 'outbound-2') {
            await outboundGate;
          }
          return {
            createdCount: 1,
            updatedCount: 0,
            unchangedCount: 0,
            failedCount: 0,
          };
        } finally {
          active -= 1;
          if (recordId === 'outbound-1') {
            setImmediate(() => {
              asnStartedBeforeOutboundFinished = asnStarted;
              releaseOutbound();
            });
          }
        }
      },
    },
  };
  const pool = {
    async query(_sql, params) {
      const ids = {
        asn: ['asn-1'],
        outbound_order: ['outbound-1', 'outbound-2'],
      };
      return {
        rows: (ids[params[1]] ?? []).map((external_id) => ({ external_id })),
      };
    },
  };
  const output = await collectWmsData({
    pool,
    runtime,
    sourceAccountId: 'source-1',
    datasets: ['outbound_order', 'asn'],
    runSnapshots: false,
    requestedConcurrency: 2,
  });
  assert.equal(asnStartedBeforeOutboundFinished, true);
  assert.equal(maximumActive, 2);
  assert.equal(output.detail_count, 3);
  assert.equal(output.ok, true);
});

test('WMS automation has no finance or mapping-authority write path', () => {
  const source = [
    'lib/wms/maintenance.mjs',
    'lib/wms/operations.mjs',
    'scripts/maintain-wms.mjs',
    'database/migrations/035_wms_automated_maintenance.sql',
  ]
    .map((file) => fs.readFileSync(path.join(projectRoot, file), 'utf8'))
    .join('\n');
  assert.equal(/finance/i.test(source), false);
  assert.equal(/INSERT\s+INTO\s+wms\.channel_catalog_mapping/i.test(source), false);
  assert.equal(/UPDATE\s+wms\.channel_catalog_mapping/i.test(source), false);
  assert.equal(/INSERT\s+INTO\s+wms\.inventory_authority/i.test(source), false);
  assert.equal(/UPDATE\s+wms\.inventory_authority/i.test(source), false);
  assert.equal(/INSERT\s+INTO\s+wms\.external_record_link/i.test(source), false);
  assert.equal(/UPDATE\s+wms\.external_record_link/i.test(source), false);
});
