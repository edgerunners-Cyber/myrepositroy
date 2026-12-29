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
  recoverStaleWmsMaintenanceRuns,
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
