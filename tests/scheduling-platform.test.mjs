import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  SCHEDULE_TASK_CATALOG,
  SCHEDULE_TASK_CATALOG_SHA256,
  requireRunnableTask,
  scheduleCatalogSummary,
  validateScheduleCatalog,
} from '../scheduling-platform/catalog.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';

function mutableCatalog() {
  return structuredClone(SCHEDULE_TASK_CATALOG);
}

function schedulingPool() {
  const releases = [];
  const runs = [];
  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT release_id, catalog_sha256, active')
      && query.includes('FROM scheduling_platform.task_catalog_release')
    ) {
      const release = releases.find(
        (candidate) => candidate.catalogVersion === parameters[0],
      );
      return {
        rows: release
          ? [{
            release_id: release.releaseId,
            catalog_sha256: release.catalogSha256,
            active: release.active,
          }]
          : [],
      };
    }
    if (
      query.startsWith('UPDATE scheduling_platform.task_catalog_release')
      && query.includes('SET active = false')
    ) {
      for (const release of releases) {
        if (release.active) release.active = false;
      }
      return { rows: [] };
    }
    if (query.startsWith('INSERT INTO scheduling_platform.task_catalog_release')) {
      releases.push({
        releaseId: parameters[0],
        catalogVersion: parameters[1],
        catalogSha256: parameters[2],
        taskCount: parameters[3],
        enabledTaskCount: parameters[4],
        blockedTaskCount: parameters[5],
        plannedTaskCount: parameters[6],
        externalWriteTaskCount: parameters[7],
        catalog: JSON.parse(parameters[8]),
        active: true,
      });
      return { rows: [] };
    }
    if (query.startsWith('INSERT INTO scheduling_platform.task_run')) {
      const run = {
        run_id: parameters[0],
        task_id: parameters[1],
        connector_id: parameters[2],
        capability_id: parameters[3],
        dataset: parameters[4],
        trigger_kind: parameters[5],
        status: 'running',
        attempt: parameters[6],
        error_code: null,
        external_writes: 0,
        started_at: parameters[7],
        finished_at: null,
      };
      runs.push(run);
      return { rows: [run] };
    }
    if (
      query.startsWith('UPDATE scheduling_platform.task_run')
      && query.includes('SET status = $2')
    ) {
      const run = runs.find(
        (candidate) => candidate.run_id === parameters[0]
          && candidate.status === 'running',
      );
      if (!run) return { rows: [] };
      Object.assign(run, {
        status: parameters[1],
        error_code: parameters[2],
        finished_at: parameters[3],
      });
      return { rows: [run] };
    }
    if (
      query.startsWith('SELECT run_id, task_id, connector_id')
      && query.includes('FROM scheduling_platform.task_run')
    ) {
      const filtered = runs
        .filter((run) => parameters[0] === null || run.task_id === parameters[0])
        .sort((left, right) => right.started_at.localeCompare(left.started_at))
        .slice(0, parameters[1]);
      return { rows: filtered };
    }
    if (
      query.startsWith('SELECT (SELECT catalog_version')
      && query.includes('AS active_catalog_version')
    ) {
      const active = releases.find((release) => release.active) ?? null;
      return {
        rows: [{
          active_catalog_version: active?.catalogVersion ?? null,
          active_catalog_sha256: active?.catalogSha256 ?? null,
          task_count: active?.taskCount ?? 0,
          enabled_task_count: active?.enabledTaskCount ?? 0,
          blocked_task_count: active?.blockedTaskCount ?? 0,
          planned_task_count: active?.plannedTaskCount ?? 0,
          external_write_task_count: active?.externalWriteTaskCount ?? 0,
          active_catalog_releases: releases.filter((release) => release.active).length,
          running_task_runs: runs.filter((run) => run.status === 'running').length,
          failed_task_runs_24h: runs.filter(
            (run) => ['partial', 'failed', 'blocked', 'skipped_overlap']
              .includes(run.status),
          ).length,
          external_write_task_runs: runs.filter(
            (run) => run.external_writes !== 0,
          ).length,
        }],
      };
    }
    throw new Error(`Unexpected scheduling query: ${query}`);
  }
  const client = {
    release() {},
    async query(sql, parameters) {
      return handleQuery(sql, parameters);
    },
  };
  return {
    pool: {
      async connect() {
        return client;
      },
      async query(sql, parameters) {
        return handleQuery(sql, parameters);
      },
    },
    runs,
    releases,
  };
}

test('schedule catalog derives only internal read tasks from source catalog', () => {
  assert.equal(validateScheduleCatalog(), SCHEDULE_TASK_CATALOG);
  assert.equal(
    SCHEDULE_TASK_CATALOG_SHA256,
    sha256Json(SCHEDULE_TASK_CATALOG),
  );
  assert.deepEqual(scheduleCatalogSummary(), {
    taskCount: 40,
    enabledTaskCount: 14,
    blockedTaskCount: 2,
    plannedTaskCount: 24,
    externalWriteTaskCount: 0,
  });
  assert.equal(
    SCHEDULE_TASK_CATALOG.tasks.every(
      (task) => task.internalOnly === true
        && task.externalWriteAllowed === false
        && task.schedule.timezone === 'UTC'
        && task.schedule.maximumAgeMinutes >= task.schedule.intervalMinutes,
    ),
    true,
  );
  const derived = SCHEDULE_TASK_CATALOG.tasks.filter(
    (task) => task.executionMode === 'derived',
  );
  assert.deepEqual(
    derived.map((task) => task.taskId).sort(),
    [
      'boostware-sg.wms.packages.read',
      'boostware-sg.wms.inventory.read',
      'boostware-sg.wms.orders.read',
      'boostware-sg.wms.returns.read',
      'boostware-sg.wms.warehouses.read',
      'miaoshou-erp-sg.miaoshou.inventory.read',
      'miaoshou-erp-sg.miaoshou.items.read',
      'miaoshou-erp-sg.miaoshou.warehouses.read',
      'tiktok-shop-sg.shop.category_attributes.read',
      'tiktok-shop-sg.shop.category_rules.read',
      'tiktok-shop-sg.shop.combinable_packages.read',
      'tiktok-shop-sg.shop.content_performance.read',
      'tiktok-shop-sg.shop.listing_prerequisites.read',
      'tiktok-shop-sg.shop.order_price_details.read',
      'tiktok-shop-sg.shop.product_diagnosis.read',
      'tiktok-shop-sg.shop.product_opportunities.read',
      'tiktok-shop-sg.shop.product_performance.read',
      'tiktok-shop-sg.shop.promotion_coupon.read',
      'tiktok-shop-sg.shop.returns.read',
      'tiktok-shop-sg.shop.shipping_templates.read',
      'tiktok-shop-sg.shop.sku_performance.read',
      'tiktok-shop-sg.shop.warehouse_delivery_options.read',
    ].sort(),
  );
  assert.equal(
    derived.every(
      (task) => task.state === 'planned' && task.dependsOn.length === 1,
    ),
    true,
  );
  const compliance = SCHEDULE_TASK_CATALOG.tasks.find(
    (task) => task.taskId === 'tiktok-shop-sg.shop.compliance.read',
  );
  assert.equal(compliance.state, 'planned');
  assert.equal(compliance.executionMode, 'collector');

  const wmsMaintenance = SCHEDULE_TASK_CATALOG.tasks.find(
    (task) => task.taskId === 'boostware-sg.wms.maintenance.read',
  );
  assert.equal(wmsMaintenance.state, 'enabled');
  assert.equal(wmsMaintenance.executionMode, 'collector');
  assert.equal(wmsMaintenance.schedule.intervalMinutes, 15);
  assert.deepEqual(
    SCHEDULE_TASK_CATALOG.tasks
      .filter((task) => task.taskId.startsWith('boostware-sg.wms.'))
      .filter((task) => task.executionMode === 'collector')
      .map((task) => task.taskId),
    ['boostware-sg.wms.maintenance.read'],
  );
  assert.equal(
    derived
      .filter((task) => task.taskId.startsWith('boostware-sg.wms.'))
      .every((task) =>
        task.dependsOn[0] === 'boostware-sg.wms.maintenance.read'),
    true,
  );
});

test('schedule catalog rejects writes, credentials and invalid dependencies', () => {
  const externalWrite = mutableCatalog();
  externalWrite.tasks[0].externalWriteAllowed = true;
  assert.throws(
    () => validateScheduleCatalog(externalWrite),
    /Schedule task boundary invalid/,
  );

  const credential = mutableCatalog();
  credential.tasks[0].apiKey = 'forbidden';
  assert.throws(
    () => validateScheduleCatalog(credential),
    /credential field forbidden/,
  );

  const missingDependency = mutableCatalog();
  missingDependency.tasks[0].dependsOn = ['missing.task'];
  assert.throws(
    () => validateScheduleCatalog(missingDependency),
    /dependency invalid/,
  );

  const cycle = mutableCatalog();
  cycle.tasks[0].dependsOn = [cycle.tasks[1].taskId];
  cycle.tasks[1].dependsOn = [cycle.tasks[0].taskId];
  assert.throws(
    () => validateScheduleCatalog(cycle),
    /dependency cycle/,
  );

  const blocked = SCHEDULE_TASK_CATALOG.tasks.find(
    (task) => task.state === 'blocked',
  );
  assert.throws(
    () => requireRunnableTask(blocked.taskId),
    /Scheduled task unavailable/,
  );
  const planned = SCHEDULE_TASK_CATALOG.tasks.find(
    (task) => task.state === 'planned',
  );
  assert.throws(
    () => requireRunnableTask(planned.taskId),
    /Scheduled task unavailable/,
  );
});

test('scheduling migration isolates immutable catalogs and zero-write runs', async () => {
  const sql = await fs.readFile(
    path.resolve(
      'scheduling-platform',
      'migrations',
      '001_scheduling_platform_foundation.sql',
    ),
    'utf8',
  );
  assert.match(sql, /external_write_task_count integer NOT NULL DEFAULT 0/);
  assert.match(sql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/);
  assert.match(sql, /schedule task catalog releases cannot be deleted/);
  assert.match(sql, /schedule task run binding is immutable/);
  assert.match(sql, /finished schedule task run is immutable/);

  const runtimeSql = await fs.readFile(
    path.resolve(
      'scheduling-platform',
      'migrations',
      '002_scheduling_runtime.sql',
    ),
    'utf8',
  );
  assert.match(runtimeSql, /CREATE TABLE IF NOT EXISTS scheduling_platform\.task_schedule/);
  assert.match(runtimeSql, /outcome_unknown/);
  assert.match(runtimeSql, /schedule task requeue requires an audited manual event/);
  assert.match(runtimeSql, /schedule task events are append-only/);
  assert.match(runtimeSql, /scheduling_platform_002_runtime/);
});

test('scheduling service publishes idempotently and audits run transitions', async () => {
  const fake = schedulingPool();
  const ids = [
    '00000000-0000-4000-8000-000000001101',
    '00000000-0000-4000-8000-000000001102',
    '00000000-0000-4000-8000-000000001103',
  ];
  let index = 0;
  const service = new SchedulingPlatformService({
    pool: fake.pool,
    id: () => ids[index++],
    now: () => new Date(FIXED_TIME),
  });

  const first = await service.publishScheduleCatalog();
  assert.equal(first.created, true);
  assert.equal(first.taskCount, 40);
  assert.equal(first.externalWriteTaskCount, 0);
  const second = await service.publishScheduleCatalog();
  assert.equal(second.created, false);
  assert.equal(second.releaseId, ids[0]);
  assert.equal(index, 1);

  const task = SCHEDULE_TASK_CATALOG.tasks.find((item) => item.state === 'enabled');
  const run = await service.startTaskRun({
    taskId: task.taskId,
    startedAt: FIXED_TIME,
  });
  assert.equal(run.runId, ids[1]);
  assert.equal(run.taskId, task.taskId);
  assert.equal(run.status, 'running');
  const finished = await service.finishTaskRun({
    runId: run.runId,
    status: 'succeeded',
    finishedAt: FIXED_TIME,
  });
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.externalWrites, 0);
  await assert.rejects(
    () => service.finishTaskRun({
      runId: run.runId,
      status: 'failed',
      errorCode: 'SECOND_TRANSITION',
    }),
    /Running scheduled task not found/,
  );
  assert.equal((await service.listRuns()).length, 1);
  const snapshot = await service.snapshot();
  assert.equal(snapshot.taskCount, 40);
  assert.equal(snapshot.enabledTaskCount, 14);
  assert.equal(snapshot.externalWriteTaskCount, 0);
  assert.equal(snapshot.externalWriteTaskRuns, 0);
});

test('scheduling worker publishes the catalog without external writes', async () => {
  const worker = new SchedulingPlatformWorker({
    service: {
      async publishScheduleCatalog() {
        return {
          releaseId: '00000000-0000-4000-8000-000000001201',
          catalogVersion: SCHEDULE_TASK_CATALOG.catalogVersion,
          catalogSha256: SCHEDULE_TASK_CATALOG_SHA256,
          created: true,
          active: true,
        };
      },
      async snapshot() {
        return {};
      },
    },
  });
  const result = await worker.runOnce();
  assert.equal(result.schemaVersion, 'scheduling-platform-worker-result.v1');
  assert.equal(result.catalog.taskCount, 40);
  assert.equal(result.externalWrites, 0);
});

test('scheduling verification requires migration, guards and zero-write storage', async () => {
  const fake = schedulingPool();
  await new SchedulingPlatformService({
    pool: fake.pool,
    id: () => '00000000-0000-4000-8000-000000001301',
  }).publishScheduleCatalog();
  let verificationRow = {
    migration_present: true,
    runtime_migration_present: true,
    catalog_guard_present: true,
    run_guard_present: true,
    schedule_guard_present: true,
    schedule_event_guard_present: true,
    schedule_table_present: true,
    runtime_state_constraint_present: true,
    lease_constraint_present: true,
    zero_write_constraint_present: true,
  };
  const pool = {
    async connect() {
      return fake.pool.connect();
    },
    async query(sql, parameters) {
      if (sql.includes('AS migration_present')) return { rows: [verificationRow] };
      return fake.pool.query(sql, parameters);
    },
  };
  const service = new SchedulingPlatformService({ pool });

  const passed = await service.verify();
  assert.equal(passed.ok, true);
  assert.equal(passed.schemaVersion, 'scheduling-platform-verification.v1');
  assert.equal(passed.checks.migrationPresent, true);
  assert.equal(passed.checks.runtimeMigrationPresent, true);
  assert.equal(passed.checks.immutableCatalogGuardPresent, true);
  assert.equal(passed.checks.immutableRunGuardPresent, true);
  assert.equal(passed.checks.immutableScheduleGuardPresent, true);
  assert.equal(passed.checks.appendOnlyScheduleEventGuardPresent, true);
  assert.equal(passed.checks.scheduleTablePresent, true);
  assert.equal(passed.checks.runtimeStateConstraintPresent, true);
  assert.equal(passed.checks.leaseConstraintPresent, true);
  assert.equal(passed.checks.zeroExternalWriteConstraintPresent, true);
  assert.equal(passed.checks.singleActiveCatalog, true);
  assert.equal(passed.checks.noExternalWriteTasks, true);
  assert.equal(passed.checks.noExternalWriteRuns, true);

  verificationRow = {
    migration_present: true,
    runtime_migration_present: false,
    catalog_guard_present: true,
    run_guard_present: false,
    schedule_guard_present: true,
    schedule_event_guard_present: true,
    schedule_table_present: true,
    runtime_state_constraint_present: true,
    lease_constraint_present: true,
    zero_write_constraint_present: false,
  };
  const failed = await service.verify();
  assert.equal(failed.ok, false);
  assert.equal(failed.checks.runtimeMigrationPresent, false);
  assert.equal(failed.checks.immutableRunGuardPresent, false);
  assert.equal(failed.checks.zeroExternalWriteConstraintPresent, false);
});
