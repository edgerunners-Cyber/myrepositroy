import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlPlaneWorker } from '../lib/control-plane-worker.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { IntelligenceService } from '../intelligence-platform/service.mjs';
import { IntelligenceWorker } from '../intelligence-platform/worker.mjs';
import { OperationsPlatformService } from '../operations-platform/service.mjs';
import { SourcePlatformService } from '../source-platform/service.mjs';
import { SourcePlatformWorker } from '../source-platform/worker.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';
import { SCHEDULE_TASK_CATALOG } from '../scheduling-platform/catalog.mjs';
import { AgentPlatformService } from '../agent-platform/service.mjs';
import { AgentPlatformWorker } from '../agent-platform/worker.mjs';
import { CollaborationPlatformService } from '../collaboration-platform/service.mjs';
import { CollaborationPlatformWorker } from '../collaboration-platform/worker.mjs';
import { ObservabilityPlatformService } from '../observability-platform/service.mjs';
import { ObservabilityPlatformWorker } from '../observability-platform/worker.mjs';
import {
  LocalReadOnlyRecoveryHandlers,
  OperationsWorker,
} from '../operations-platform/worker.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const databaseName = `control_plane_smoke_${process.pid}_${Date.now()}`;

function migrationFiles() {
  const databaseDirectory = path.join(projectRoot, 'database', 'migrations');
  const roots = [
    { directory: path.join(projectRoot, 'business-platform', 'migrations') },
    { directory: path.join(projectRoot, 'tool-factory', 'migrations') },
    { directory: path.join(projectRoot, 'operations-platform', 'migrations') },
    { directory: path.join(projectRoot, 'intelligence-platform', 'migrations') },
    { directory: path.join(projectRoot, 'source-platform', 'migrations') },
    { directory: path.join(projectRoot, 'scheduling-platform', 'migrations') },
    { directory: path.join(projectRoot, 'agent-platform', 'migrations') },
    { directory: path.join(projectRoot, 'collaboration-platform', 'migrations') },
    { directory: path.join(projectRoot, 'observability-platform', 'migrations') },
  ];
  return [
    ...fs.readdirSync(databaseDirectory)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => path.join(databaseDirectory, name)),
    ...roots.flatMap(({ directory }) => (
      fs.readdirSync(directory)
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .map((name) => path.join(directory, name))
    )),
  ];
}

async function useDatabase(name) {
  await closePool();
  process.env.TIKTOK_SHOP_PG_DATABASE = name;
  process.env.TIKTOK_SHOP_PG_POOL_MAX = '2';
  return getPool();
}

function noOpFactory() {
  return {
    async recoverInterrupted() {
      return { recoveredUnknown: 0 };
    },
    async receiveQueuedDispatches() {
      return [];
    },
    async executeOne() {
      return { outcome: null };
    },
    async deliverResults() {
      return { delivered: 0 };
    },
  };
}

async function applyMigrations(pool) {
  const client = await pool.connect();
  try {
    for (const file of migrationFiles()) {
      const sql = fs.readFileSync(file, 'utf8');
      await client.query(sql);
    }
    const intelligenceMigration = migrationFiles().find((file) =>
      file.endsWith(
        path.join('intelligence-platform', 'migrations',
          '001_intelligence_foundation.sql'),
      ),
    );
    if (!intelligenceMigration) {
      throw new Error('Intelligence migration not found');
    }
    await client.query(fs.readFileSync(intelligenceMigration, 'utf8'));
  } finally {
    client.release();
  }
}

async function seedSignals(pool) {
  const shopId = '8647084055408379024';
  const objectSha = crypto.createHash('sha256').update('smoke-object').digest('hex');
  const payload = await pool.query(
    `INSERT INTO tool_factory.object (
         sha256, object_rel_path, byte_size, content_type
     )
     VALUES ($1, 'smoke/control-plane.json', 2, 'application/json')
     RETURNING sha256`,
    [objectSha],
  );
  const payloadId = (await pool.query(
    `INSERT INTO tool_factory.encrypted_payload (
         source_domain, source_account_ref, dataset, operation_id, source_ref,
         raw_object_sha256, byte_size, content_type, encryption_algorithm,
         storage_rel_path, fetched_at
     )
     VALUES (
         'business_dispatch', 'smoke', 'dispatch', 'seed', 'seed',
         $1, 2, 'application/json', 'aes-256-gcm',
         'smoke/control-plane.enc', '2026-12-28T00:00:00Z'
     )
     RETURNING payload_id`,
    [payload.rows[0].sha256],
  )).rows[0].payload_id;

  await pool.query(
    `UPDATE tool_factory.tool_registry
        SET registration_status = 'ready', enabled = true
      WHERE tool_name = 'tiktok.customer_service.reply'`,
  );

  const cardSha = crypto.createHash('sha256').update('smoke-card').digest('hex');
  const planSha = crypto.createHash('sha256').update('smoke-plan').digest('hex');
  for (const [index, outcome] of ['outcome_unknown', 'failed_readback'].entries()) {
    const dispatchId = crypto.randomUUID();
    const inboxId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const executionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tool_factory.dispatch_inbox (
           inbox_id, dispatch_id, card_id, card_sha256, payload_id, status,
           shop_id
       )
       VALUES ($1, $2, $3, $4, $5, 'completed', $6)`,
      [inboxId, dispatchId, crypto.randomUUID(), cardSha, payloadId, shopId],
    );
    await pool.query(
      `INSERT INTO tool_factory.execution_job (
           job_id, inbox_id, tool_name, card_id, card_sha256, plan_sha256,
           plan_payload_id, status, shop_id
       )
       VALUES ($1, $2, 'tiktok.customer_service.reply', $3, $4, $5, $6, $7, $8)`,
      [
        jobId,
        inboxId,
        crypto.randomUUID(),
        cardSha,
        planSha,
        payloadId,
        outcome,
        shopId,
      ],
    );
    await pool.query(
      `INSERT INTO tool_factory.execution_ledger (
           execution_id, job_id, dispatch_started_at, finished_at, outcome,
           shop_id
       )
       VALUES (
           $1, $2, '2026-12-28T00:00:00Z', '2026-12-28T00:01:00Z', $3, $4
       )`,
      [executionId, jobId, outcome, shopId],
    );
  }

  return {
    collectionRunId: crypto.randomUUID(),
    shopId,
  };
}

async function main() {
  let created = false;
  let summary = null;
  try {
    const adminPool = await useDatabase('postgres');
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    created = true;

    const pool = await useDatabase(databaseName);
    await applyMigrations(pool);
    const seeded = await seedSignals(pool);
    await pool.query(
      `INSERT INTO meta.ingestion_run (
           run_id, region, command, status, started_at, completed_at
       )
       VALUES (
           $1, 'SG', 'control-plane-smoke', 'failed',
           '2026-12-28T00:02:00Z', '2026-12-28T00:03:00Z'
       )`,
      [seeded.collectionRunId],
    );
    await pool.query(
      `INSERT INTO ops.work_order (
           dedupe_key, severity, category, title, summary, evidence, status
       )
       VALUES (
           'run_failure:control-plane-smoke',
           'P2',
           'run_failure',
           'Collection run failed',
           'Smoke fixture for an active collection maintenance work order',
           $1::jsonb,
           'open'
       )`,
      [JSON.stringify({
        runId: seeded.collectionRunId,
        status: 'failed',
        command: 'control-plane-smoke',
        completedAt: '2026-12-28T00:03:00.000Z',
        shopId: seeded.shopId,
      })],
    );

    const operations = new OperationsPlatformService({
      pool,
      handlers: new LocalReadOnlyRecoveryHandlers({
        pool,
        redeliverResults: async () => ({ delivered: 0 }),
      }).handlers(),
    });
    const operationsWorker = new OperationsWorker({ pool, operations });
    const intelligence = new IntelligenceService({ pool });
    const intelligenceWorker = new IntelligenceWorker({
      service: intelligence,
      projectRoot,
      now: () => new Date('2026-12-28T06:00:00.000Z'),
    });
    const sourcePlatform = new SourcePlatformService({ pool });
    const sourceWorker = new SourcePlatformWorker({ service: sourcePlatform });
    const schedulingPlatform = new SchedulingPlatformService({ pool });
    const schedulingWorker = new SchedulingPlatformWorker({
      service: schedulingPlatform,
    });
    const agentPlatform = new AgentPlatformService({ pool });
    const agentWorker = new AgentPlatformWorker({ service: agentPlatform });
    const collaborationPlatform = new CollaborationPlatformService({ pool });
    const collaborationWorker = new CollaborationPlatformWorker({
      service: collaborationPlatform,
    });
    const observabilityPlatform = new ObservabilityPlatformService({ pool });
    const observabilityWorker = new ObservabilityPlatformWorker({
      service: observabilityPlatform,
    });
    const worker = new ControlPlaneWorker({
      pool,
      toolFactory: noOpFactory(),
      operationsWorker,
      sourceWorker,
      schedulingWorker,
      agentWorker,
      intelligenceWorker,
      collaborationWorker,
      observabilityWorker,
    });

    const lockClient = await pool.connect();
    let contention;
    try {
      const lock = await lockClient.query(
        'SELECT pg_try_advisory_lock(1229865299, 1) AS locked',
      );
      assert.equal(lock.rows[0].locked, true);
      contention = await worker.runOnce();
    } finally {
      await lockClient.query(
        'SELECT pg_advisory_unlock(1229865299, 1) AS unlocked',
      );
      lockClient.release();
    }
    assert.deepEqual(contention, { locked: false, processed: false });

    const processed = await worker.runOnce();
    assert.equal(processed.locked, true);
    assert.equal(processed.execution.outcome, null);
    assert.equal(processed.delivery.delivered, 0);
    assert.equal(processed.intelligence.policy.active, true);
    assert.equal(processed.source.catalog.active, true);
    assert.equal(processed.source.externalWrites, 0);
    assert.equal(processed.scheduling.externalWrites, 0);
    assert.equal(
      processed.scheduling.catalog.taskCount,
      SCHEDULE_TASK_CATALOG.tasks.length,
    );
    assert.equal(processed.agent.externalWrites, 0);
    assert.equal(processed.agent.catalog.active, true);
    assert.equal(processed.agent.catalog.agentCount, 4);
    assert.equal(processed.intelligence.externalWrites, 0);
    assert.equal(processed.intelligence.knowledgeFilesModified, 0);
    assert.equal(processed.collaboration.externalWrites, 0);
    assert.equal(processed.collaboration.approvalAuthority, false);
    assert.equal(processed.collaboration.dispatchAuthority, false);
    assert.equal(processed.collaboration.externalNotificationAllowed, false);
    assert.equal(processed.collaboration.catalog.active, true);
    assert.equal(processed.observability.externalWrites, 0);
    assert.equal(processed.observability.readOnlyProjection, true);
    assert.equal(processed.observability.catalog.active, true);

    const repeated = await worker.runOnce();
    assert.equal(
      repeated.ok,
      true,
      JSON.stringify({
        status: repeated.status,
        stageFailures: repeated.stageFailures,
        skippedStages: repeated.skippedStages,
      }),
    );
    assert.equal(repeated.intelligence.policy.created, false);
    assert.equal(repeated.source.catalog.created, false);
    assert.equal(repeated.scheduling.catalog.created, false);
    assert.equal(repeated.agent.catalog.created, false);
    assert.equal(repeated.collaboration.catalog.created, false);
    assert.equal(repeated.observability.catalog.created, false);
    assert.equal(repeated.intelligence.knowledge.created, 0);
    assert.equal(
      repeated.intelligence.knowledge.existing,
      repeated.intelligence.knowledge.inspectedProposals,
    );

    const cases = await pool.query(
      `SELECT s.category, s.shop_id AS signal_shop_id,
              c.shop_id AS case_shop_id, c.status, c.resolution_code
         FROM operations.case_file c
         JOIN operations.signal s ON s.signal_id = c.signal_id
        ORDER BY s.category`,
    );
    const byCategory = Object.fromEntries(
      cases.rows.map((row) => [row.category, row]),
    );
    assert.equal(byCategory.outcome_unknown.status, 'awaiting_human');
    assert.equal(byCategory.readback_failed.status, 'awaiting_human');
    assert.equal(byCategory.collection_anomaly.status, 'awaiting_human');
    assert.equal(byCategory.outcome_unknown.resolution_code, null);
    assert.equal(
      byCategory.outcome_unknown.signal_shop_id,
      '8647084055408379024',
    );
    assert.equal(
      byCategory.outcome_unknown.case_shop_id,
      '8647084055408379024',
    );

    const counts = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM operations.signal) AS signals,
         (SELECT count(*)::int FROM operations.case_file) AS cases,
         (SELECT count(*)::int FROM operations.action_log) AS actions,
         (SELECT count(*)::int FROM tool_factory.execution_ledger
           WHERE outcome IN ('outcome_unknown', 'failed_readback')) AS failed_executions,
          (SELECT count(*)::int FROM tool_factory.execution_ledger
           WHERE shop_id = '8647084055408379024') AS shop_scoped_executions,
         (SELECT count(*)::int FROM intelligence.policy_release
           WHERE active = true) AS active_intelligence_policies,
         (SELECT count(*)::int FROM intelligence.knowledge_review_proposal)
           AS knowledge_review_proposals,
         (SELECT count(*)::int
            FROM source_platform.connector_catalog_release
           WHERE active = true) AS active_source_catalogs,
         (SELECT count(*)::int
            FROM source_platform.connector_run
           WHERE external_writes <> 0) AS source_external_write_runs,
         (SELECT count(*)::int
            FROM scheduling_platform.task_catalog_release
           WHERE active = true) AS active_schedule_catalogs,
         (SELECT count(*)::int
            FROM scheduling_platform.task_run
           WHERE external_writes <> 0) AS schedule_external_write_runs,
         (SELECT count(*)::int
            FROM agent_platform.workforce_catalog_release
           WHERE active = true) AS active_agent_catalogs,
         (SELECT count(*)::int
            FROM agent_platform.agent_run
            WHERE external_writes <> 0) AS agent_external_write_runs,
         (SELECT count(*)::int
             FROM collaboration_platform.catalog_release
            WHERE active = true) AS active_collaboration_catalogs,
         (SELECT count(*)::int
             FROM collaboration_platform.catalog_release
            WHERE external_writes <> 0) AS collaboration_external_write_catalogs,
         (SELECT count(*)::int
             FROM collaboration_platform.todo
            WHERE external_writes <> 0) AS collaboration_external_write_todos,
         (SELECT count(*)::int
             FROM collaboration_platform.route_intent
            WHERE external_writes <> 0) AS collaboration_external_write_routes,
         (SELECT count(*)::int
             FROM collaboration_platform.todo_action
            WHERE external_writes <> 0) AS collaboration_external_write_actions,
         (SELECT count(*)::int
             FROM observability_platform.metric_catalog_release
            WHERE active = true) AS active_observability_catalogs,
         (SELECT count(*)::int
             FROM observability_platform.metric_catalog_release
            WHERE external_write_metric_count <> 0)
              AS observability_external_write_catalogs,
         (SELECT count(*)::int
             FROM observability_platform.health_snapshot
            WHERE external_writes <> 0) AS observability_external_write_snapshots`,
    );
    summary = {
      ok: true,
      checks: {
        advisory_lock_contention_skipped: true,
        failed_executions_escalated_to_human: true,
        collection_anomaly_escalated_to_human: true,
        external_writes_performed: 0,
        shop_scope_propagated: true,
        intelligence_worker_idempotent: true,
        source_registry_idempotent: true,
        intelligence_external_writes: 0,
        source_external_writes: 0,
        schedule_registry_idempotent: true,
        scheduling_external_writes: 0,
        agent_registry_idempotent: true,
        agent_external_write_runs: 0,
        collaboration_registry_idempotent: true,
        collaboration_external_write_runs: 0,
        observability_registry_idempotent: true,
        observability_external_write_snapshots: 0,
        knowledge_files_modified: 0,
      },
      counts: counts.rows[0],
      temporary_database_removed: true,
    };
  } finally {
    await closePool();
    if (created) {
      const adminPool = await useDatabase('postgres');
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    }
    await closePool();
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

try {
  await main();
} catch (error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'CONTROL_PLANE_POSTGRES_SMOKE_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
    : 'Unknown smoke failure';
  const stackLocation = typeof error?.stack === 'string'
    ? error.stack.match(
      /smoke-control-plane-worker-postgres\.mjs:(\d+):(\d+)/,
    )
    : null;
  const diagnostics = error?.code === 'ERR_ASSERTION'
    ? {
        actual: error.actual,
        expected: error.expected,
        operator: error.operator,
        location: stackLocation
          ? `smoke-control-plane-worker-postgres.mjs:${stackLocation[1]}`
          : null,
      }
    : null;
  process.stderr.write(`${JSON.stringify({
    ok: false,
    code,
    message,
    diagnostics,
  })}\n`);
  process.exitCode = 1;
}
