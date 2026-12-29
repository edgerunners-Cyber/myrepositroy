import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  SCHEDULE_TASK_CATALOG,
} from '../scheduling-platform/catalog.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const databaseName =
  `tiktok_shop_scheduler_test_${process.pid}${Date.now()}`;
assert.match(databaseName, /^tiktok_shop_scheduler_test_[a-z0-9]+$/);

const BASE = new Date('2026-12-28T00:00:00.000Z').getTime();
const at = (offsetMs = 0) => new Date(BASE + offsetMs);

function migrationFiles() {
  const roots = [
    path.join(projectRoot, 'database', 'migrations'),
    path.join(projectRoot, 'business-platform', 'migrations'),
    path.join(projectRoot, 'tool-factory', 'migrations'),
    path.join(projectRoot, 'operations-platform', 'migrations'),
    path.join(projectRoot, 'intelligence-platform', 'migrations'),
    path.join(projectRoot, 'source-platform', 'migrations'),
    path.join(projectRoot, 'scheduling-platform', 'migrations'),
    path.join(projectRoot, 'agent-platform', 'migrations'),
    path.join(projectRoot, 'collaboration-platform', 'migrations'),
    path.join(projectRoot, 'observability-platform', 'migrations'),
  ];
  return roots.flatMap((directory) => (
    fs.readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => path.join(directory, name))
  ));
}

async function switchDatabase(name) {
  await closePool();
  process.env.TIKTOK_SHOP_PG_DATABASE = name;
  process.env.TIKTOK_SHOP_PG_POOL_MAX = '4';
  return getPool();
}

async function applyMigrations(pool) {
  const client = await pool.connect();
  try {
    for (const file of migrationFiles()) {
      await client.query(fs.readFileSync(file, 'utf8'));
    }
  } finally {
    client.release();
  }
}

async function claim(runtime, catalog, taskId, owner, time) {
  return runtime.claimNextDueTask({
    catalog,
    owner,
    executorTaskIds: [taskId],
    at: time,
  });
}

async function run() {
  let created = false;
  try {
    const admin = await switchDatabase('postgres');
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const pool = await switchDatabase(databaseName);
    await applyMigrations(pool);

    const service = new SchedulingPlatformService({ pool });
    const runtime = new SchedulingPlatformRuntimeService({ pool });
    const catalog = structuredClone(SCHEDULE_TASK_CATALOG);
    const enabled = catalog.tasks.filter((task) => task.state === 'enabled');
    assert.ok(enabled.length >= 6);
    const [parent, dependent, concurrent, leaseTask, overlapTask, bypassTask] =
      enabled;
    dependent.dependsOn = [parent.taskId];

    const release = await service.publishScheduleCatalog(catalog);
    assert.equal(release.taskCount, catalog.tasks.length);
    const synced = await runtime.syncTaskSchedules({
      catalog,
      at: at(),
    });
    assert.equal(synced.inserted, catalog.tasks.length);
    const schedules = await runtime.listSchedules({
      limit: catalog.tasks.length,
    });
    assert.equal(schedules.length, catalog.tasks.length);
    assert.equal(schedules.every((row) => row.runtimeState === 'blocked'), true);
    const enabledSchedules = schedules.filter(
      (row) => row.catalogState === 'enabled',
    );
    assert.equal(enabledSchedules.length, enabled.length);
    assert.equal(
      enabledSchedules.every(
        (row) => row.skipReason === 'CATALOG_REENABLED_REQUIRES_REQUEUE',
      ),
      true,
    );
    assert.equal(
      (await runtime.syncTaskSchedules({ catalog, at: at(1000) })).unchanged,
      catalog.tasks.length,
    );
    assert.equal((await service.verify()).ok, true);

    await assert.rejects(
      () => runtime.requeueTask({
        taskId: parent.taskId,
        reasonCode: 'TEST_REQUEUE',
        at: at(),
      }),
      /lease owner invalid/,
    );

    const guardClient = await pool.connect();
    try {
      await guardClient.query('BEGIN');
      await assert.rejects(
        () => guardClient.query(
          `UPDATE scheduling_platform.task_schedule
              SET runtime_state = 'scheduled',
                  next_due_at = $2
            WHERE task_id = $1`,
          [bypassTask.taskId, at().toISOString()],
        ),
        /audited manual event/,
      );
      await guardClient.query('ROLLBACK');
    } finally {
      guardClient.release();
    }

    const parentRequeue = await runtime.requeueTask({
      taskId: parent.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_REQUEUE',
      at: at(),
    });
    assert.match(parentRequeue.eventId, /^[0-9a-f-]{36}$/i);
    assert.equal(parentRequeue.actorRef, 'operator-qa');
    const events = (await pool.query(
      `SELECT event_type, actor_ref, reason_code, previous_state
         FROM scheduling_platform.task_schedule_event
        WHERE task_id = $1`,
      [parent.taskId],
    )).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, 'manual_requeue');
    assert.equal(events[0].actor_ref, 'operator-qa');
    assert.equal(events[0].reason_code, 'TEST_REQUEUE');
    assert.equal(events[0].previous_state, 'blocked');
    await assert.rejects(
      () => pool.query(
        `UPDATE scheduling_platform.task_schedule_event
            SET actor_ref = 'tampered'
          WHERE event_id = $1`,
        [parentRequeue.eventId],
      ),
      /events are append-only/,
    );

    await runtime.requeueTask({
      taskId: dependent.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_DEPENDENCY',
      at: at(),
    });
    const parentRun = await claim(
      runtime,
      catalog,
      parent.taskId,
      'worker-parent',
      at(),
    );
    assert.ok(parentRun);
    assert.equal(
      await claim(
        runtime,
        catalog,
        dependent.taskId,
        'worker-dependent',
        at(500),
      ),
      null,
    );
    const waiting = await runtime.listSchedules({
      taskId: dependent.taskId,
    });
    assert.equal(waiting[0].runtimeState, 'scheduled');
    assert.match(waiting[0].skipReason, /^DEPENDENCY_PENDING:/);
    const parentFinished = await runtime.finishLease({
      taskId: parent.taskId,
      leaseToken: parentRun.run.leaseToken,
      runId: parentRun.run.runId,
      status: 'succeeded',
      at: at(1000),
      catalog,
    });
    assert.equal(parentFinished.runtimeState, 'scheduled');
    const dependentRun = await claim(
      runtime,
      catalog,
      dependent.taskId,
      'worker-dependent',
      at(2000),
    );
    assert.ok(dependentRun);

    await runtime.requeueTask({
      taskId: concurrent.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_CONCURRENCY',
      at: at(),
    });
    const competing = await Promise.all([
      claim(runtime, catalog, concurrent.taskId, 'worker-a', at()),
      claim(runtime, catalog, concurrent.taskId, 'worker-b', at()),
    ]);
    const claims = competing.filter(Boolean);
    assert.equal(claims.length, 1);
    const winner = claims[0];
    const renewed = await runtime.renewLease({
      taskId: concurrent.taskId,
      leaseToken: winner.run.leaseToken,
      at: at(60_000),
    });
    assert.equal(renewed.renewed, true);
    const unknown = await runtime.finishLease({
      taskId: concurrent.taskId,
      leaseToken: winner.run.leaseToken,
      runId: winner.run.runId,
      status: 'outcome_unknown',
      errorCode: 'TEST_PROCESS_UNCERTAIN',
      at: at(120_000),
      catalog,
    });
    assert.equal(unknown.runtimeState, 'outcome_unknown');
    await assert.rejects(
      () => runtime.requeueTask({
        taskId: concurrent.taskId,
        actorRef: 'operator-qa',
        reasonCode: 'TEST_FORBIDDEN',
        at: at(121_000),
      }),
      /requires verified recovery/,
    );

    const retry1 = await runtime.finishLease({
      taskId: dependent.taskId,
      leaseToken: dependentRun.run.leaseToken,
      runId: dependentRun.run.runId,
      status: 'failed',
      errorCode: 'TEST_COLLECTOR_FAILED',
      at: at(3000),
      catalog,
    });
    assert.equal(retry1.runtimeState, 'backoff');
    assert.equal(retry1.nextDueAt, at(63_000).toISOString());
    const retryRun2 = await claim(
      runtime,
      catalog,
      dependent.taskId,
      'worker-dependent',
      at(63_000),
    );
    assert.ok(retryRun2);
    assert.equal(retryRun2.run.attempt, 2);
    const retry2 = await runtime.finishLease({
      taskId: dependent.taskId,
      leaseToken: retryRun2.run.leaseToken,
      runId: retryRun2.run.runId,
      status: 'failed',
      errorCode: 'TEST_COLLECTOR_FAILED',
      at: at(64_000),
      catalog,
    });
    assert.equal(retry2.runtimeState, 'backoff');
    assert.equal(retry2.nextDueAt, at(184_000).toISOString());
    const retryRun3 = await claim(
      runtime,
      catalog,
      dependent.taskId,
      'worker-dependent',
      at(184_000),
    );
    assert.ok(retryRun3);
    assert.equal(retryRun3.run.attempt, 3);
    const exhausted = await runtime.finishLease({
      taskId: dependent.taskId,
      leaseToken: retryRun3.run.leaseToken,
      runId: retryRun3.run.runId,
      status: 'failed',
      errorCode: 'TEST_COLLECTOR_FAILED',
      at: at(185_000),
      catalog,
    });
    assert.equal(exhausted.runtimeState, 'blocked');
    assert.equal(exhausted.skipReason, 'RETRY_EXHAUSTED');
    await runtime.requeueTask({
      taskId: dependent.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_RETRY_RECOVERY',
      at: at(186_000),
    });
    const recoveredRun = await claim(
      runtime,
      catalog,
      dependent.taskId,
      'worker-dependent',
      at(186_000),
    );
    assert.ok(recoveredRun);
    assert.equal(recoveredRun.run.attempt, 1);
    await runtime.finishLease({
      taskId: dependent.taskId,
      leaseToken: recoveredRun.run.leaseToken,
      runId: recoveredRun.run.runId,
      status: 'succeeded',
      at: at(187_000),
      catalog,
    });

    await runtime.requeueTask({
      taskId: leaseTask.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_LEASE_EXPIRY',
      at: at(),
    });
    const expiring = await claim(
      runtime,
      catalog,
      leaseTask.taskId,
      'worker-expiring',
      at(),
    );
    assert.ok(expiring);
    const beforeExpiry = new Date(
      new Date(expiring.run.leaseExpiresAt).getTime() - 1000,
    );
    assert.equal(
      (await runtime.recoverExpiredLeases({ at: beforeExpiry })).recovered,
      0,
    );
    await assert.rejects(
      () => runtime.finishLease({
        taskId: leaseTask.taskId,
        leaseToken: expiring.run.leaseToken,
        runId: expiring.run.runId,
        status: 'succeeded',
        at: new Date(
          new Date(expiring.run.leaseExpiresAt).getTime() + 1000,
        ),
        catalog,
      }),
      /Active scheduler lease not found/,
    );
    const recovered = await runtime.recoverExpiredLeases({
      at: new Date(
        new Date(expiring.run.leaseExpiresAt).getTime() + 1000,
      ),
    });
    assert.equal(recovered.recovered, 1);
    const expiredRun = (await service.listRuns({
      taskId: leaseTask.taskId,
      limit: 5,
    })).find((run) => run.runId === expiring.run.runId);
    assert.equal(expiredRun.status, 'outcome_unknown');
    const expiredSchedule = (
      await runtime.listSchedules({ taskId: leaseTask.taskId })
    )[0];
    assert.equal(expiredSchedule.runtimeState, 'outcome_unknown');
    assert.equal(expiredSchedule.lastRunId, expiring.run.runId);
    assert.equal(
      await claim(
        runtime,
        catalog,
        leaseTask.taskId,
        'worker-expiring',
        at(86_400_000),
      ),
      null,
    );

    await runtime.requeueTask({
      taskId: overlapTask.taskId,
      actorRef: 'operator-qa',
      reasonCode: 'TEST_OVERLAP',
      at: at(),
    });
    const overlapping = await claim(
      runtime,
      catalog,
      overlapTask.taskId,
      'worker-overlap',
      at(),
    );
    assert.ok(overlapping);
    const intervalMs = overlapping.task.schedule.intervalMinutes * 60_000;
    const leaseMs = (
      new Date(overlapping.run.leaseExpiresAt).getTime() - at().getTime()
    );
    const heartbeatStepMs = Math.floor(leaseMs / 3);
    const heartbeats = [];
    for (
      let offsetMs = heartbeatStepMs;
      offsetMs < intervalMs;
      offsetMs += heartbeatStepMs
    ) {
      heartbeats.push(offsetMs);
    }
    for (const offsetMs of heartbeats) {
      const renewed = await runtime.renewLease({
        taskId: overlapTask.taskId,
        leaseToken: overlapping.run.leaseToken,
        at: at(offsetMs),
      });
      assert.equal(renewed.renewed, true);
    }
    const overlap = await runtime.recordOverlaps({
      at: at(intervalMs + 1000),
    });
    assert.equal(overlap.skippedOverlap, 1);
    const completedOverlap = await runtime.finishLease({
      taskId: overlapTask.taskId,
      leaseToken: overlapping.run.leaseToken,
      runId: overlapping.run.runId,
      status: 'succeeded',
      at: at(intervalMs + 2000),
      catalog,
    });
    assert.equal(completedOverlap.runtimeState, 'scheduled');
    const overlapRuns = await service.listRuns({
      taskId: overlapTask.taskId,
      limit: 10,
    });
    assert.equal(
      overlapRuns.filter((run) => run.status === 'skipped_overlap').length,
      1,
    );

    const transitionedCatalog = structuredClone(catalog);
    transitionedCatalog.catalogVersion = '2026-12-28.4';
    transitionedCatalog.derivedFromSourceCatalogVersion = '2026-12-28.4';
    const transitionedTask = transitionedCatalog.tasks.find(
      (task) => task.taskId === parent.taskId,
    );
    transitionedTask.state = 'planned';
    await service.publishScheduleCatalog(transitionedCatalog);
    const transitioned = await runtime.syncTaskSchedules({
      catalog: transitionedCatalog,
      at: at(intervalMs + 3000),
    });
    assert.equal(transitioned.updated, catalog.tasks.length);
    const transitionedSchedule = (
      await runtime.listSchedules({ taskId: parent.taskId })
    )[0];
    assert.equal(transitionedSchedule.catalogVersion, '2026-12-28.4');
    assert.equal(transitionedSchedule.catalogState, 'planned');
    assert.equal(transitionedSchedule.runtimeState, 'blocked');
    assert.equal(transitionedSchedule.skipReason, 'CATALOG_PLANNED');

    const writes = (await pool.query(
      `SELECT count(*)::int AS count
         FROM scheduling_platform.task_run
        WHERE external_writes <> 0`,
    )).rows[0].count;
    assert.equal(writes, 0);
    assert.equal((await service.verify()).ok, true);
    assert.equal((await runtime.runtimeSnapshot()).outcomeUnknown, 2);
  } finally {
    await closePool();
    if (created) {
      const admin = await switchDatabase('postgres');
      await admin.query(
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
    }
    await closePool();
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    migrations: migrationFiles().length,
    temporaryDatabaseRemoved: true,
    externalWrites: 0,
  })}\n`);
}

try {
  await run();
} catch (error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'SCHEDULING_RUNTIME_INTEGRATION_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
    : 'Unknown scheduling integration failure';
  const locations = typeof error?.stack === 'string'
    ? [...error.stack.matchAll(
      /(?:runtime-service|run-scheduling-runtime-integration-postgres)\.mjs:\d+/g,
    )].map((match) => match[0]).slice(0, 3)
    : [];
  process.stderr.write(
    `${JSON.stringify({ ok: false, code, message, locations })}\n`,
  );
  process.exitCode = 1;
}
