import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlPlaneWorker } from '../lib/control-plane-worker.mjs';
import { ControlPlaneHealth } from '../lib/control-plane-health.mjs';
import { ControlPlaneRunJournal } from '../lib/control-plane-run-journal.mjs';
import {
  LocalReadOnlyRecoveryHandlers,
  OperationsWorker,
} from '../operations-platform/worker.mjs';

function fakeClient({ locked = true, queryError = null } = {}) {
  const queries = [];
  let released = 0;
  const releaseArgs = [];
  return {
    queries,
    releaseArgs,
    get released() {
      return released;
    },
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) {
        if (queryError) throw queryError;
        return { rows: [{ locked }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ unlocked: true }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release(...args) {
      released += 1;
      releaseArgs.push(args);
    },
  };
}

function fakeFactory(events, { recoverError = null } = {}) {
  let executions = 0;
  return {
    get executions() {
      return executions;
    },
    async recoverInterrupted() {
      events.push('recover');
      if (recoverError) throw recoverError;
      return { recoveredUnknown: 0 };
    },
    async receiveQueuedDispatches() {
      events.push('receive');
      return ['dispatch-1'];
    },
    async executeOne() {
      events.push('execute');
      executions += 1;
      return { outcome: 'succeeded' };
    },
    async deliverResults() {
      events.push('deliver');
      return { delivered: 1 };
    },
    async runOnce() {
      events.push('tool-run-once-forbidden');
    },
  };
}

function fakeOperations(events) {
  let ingests = 0;
  return {
    get ingests() {
      return ingests;
    },
    async ingestCurrentSignals() {
      events.push('ingest');
      ingests += 1;
      return { inspected: 1, signals: 1 };
    },
    async runOnce(options) {
      events.push('handle');
      assert.deepEqual(options, { ingest: false });
      return { handled: [] };
    },
  };
}

test('worker follows strict sequence and executes at most one approved job', async () => {
  const client = fakeClient();
  const events = [];
  const factory = fakeFactory(events);
  const operations = fakeOperations(events);
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: factory,
    operationsWorker: operations,
  });
  const result = await worker.runOnce();
  assert.equal(result.locked, true);
  assert.equal(result.processed, true);
  assert.deepEqual(events, [
    'recover',
    'receive',
    'execute',
    'deliver',
    'ingest',
    'handle',
  ]);
  assert.equal(factory.executions, 1);
  assert.equal(operations.ingests, 1);
  assert.equal(client.released, 1);
  assert.equal(
    client.queries.filter(({ sql }) => sql.includes('pg_advisory_unlock')).length,
    1,
  );
});

test('worker includes business routing, stage timings and health snapshot', async () => {
  const client = fakeClient();
  const events = [];
  const businessWorker = {
    async runOnce() {
      events.push('business-route');
      return { inspected: 1, routed: 1, failed: 0 };
    },
  };
  const health = {
    async snapshot() {
      events.push('health');
      return { receivedSignals: 0 };
    },
  };
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    businessWorker,
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    health,
  });
  const result = await worker.runOnce();
  assert.deepEqual(events, [
    'business-route',
    'recover',
    'receive',
    'execute',
    'deliver',
    'ingest',
    'handle',
    'health',
  ]);
  assert.equal(result.routed.routed, 1);
  assert.deepEqual(result.health, { receivedSignals: 0 });
  for (const name of [
    'businessRoute',
    'toolRecover',
    'toolReceive',
    'toolExecute',
    'toolDeliver',
    'operationsIngest',
    'operationsHandle',
    'healthSnapshot',
  ]) {
    assert.equal(typeof result.stageMs[name], 'number');
    assert.equal(result.stageMs[name] >= 0, true);
  }
});

test('worker runs chief supervision after health and exposes critical decisions', async () => {
  const client = fakeClient();
  const events = [];
  let receivedInput = null;
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    health: {
      async snapshot() {
        events.push('health');
        return {
          riskyResults: 1,
          blockedJobs: 0,
          undeliveredResults: 0,
          scheduleOutcomeUnknownTasks: 0,
        };
      },
    },
    chiefOrchestrator: {
      async supervise(input) {
        events.push('chief');
        receivedInput = input;
        return {
          status: 'critical',
          decisions: [{
            code: 'RISKY_TOOL_RESULTS_OPEN',
            requiresHuman: true,
          }],
          assignments: [],
          externalWrites: 0,
        };
      },
    },
  });
  const result = await worker.runOnce();
  assert.deepEqual(events, [
    'recover',
    'receive',
    'execute',
    'deliver',
    'ingest',
    'handle',
    'health',
    'chief',
  ]);
  assert.equal(receivedInput.health.riskyResults, 1);
  assert.equal(result.chiefSupervision.status, 'critical');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(typeof result.stageMs.chiefSupervision, 'number');
});

test('control-plane health normalizes counts and oldest-work ages', async () => {
  const health = new ControlPlaneHealth({
    pool: {
      async query() {
        return {
          rows: [{
            received_signals: '3',
            oldest_received_at: new Date(Date.now() - 10_000).toISOString(),
            open_cards: '2',
            pending_approvals: '1',
            oldest_approval_at: null,
            queued_dispatches: '0',
            oldest_dispatch_at: null,
            open_safety_events: '0',
            risky_results: '0',
            blocked_jobs: '0',
            undelivered_results: '0',
            operations_signals_24h: '4',
            open_cases: '1',
            oldest_case_at: null,
            worker_failed_runs_24h: '2',
            stuck_worker_runs: '0',
            recent_worker_runs: [{
              run_id: '00000000-0000-4000-8000-000000000001',
              started_at: '2026-12-28T01:00:00.000Z',
              finished_at: '2026-12-28T01:00:01.000Z',
              status: 'degraded',
              stage_ms: { toolExecute: 12.5 },
              stage_failures: [{
                stage: 'toolExecute',
                code: 'DATABASE_TIMEOUT',
              }],
            }],
            open_knowledge_proposals: '4',
            overdue_knowledge_proposals: '2',
            active_policy_version: '2026-12-28.1',
            active_policy_releases: '1',
            active_source_catalog_version: '2026-12-28.2',
            source_connector_count: '3',
            source_enabled_read_capabilities: '15',
            source_blocked_read_capabilities: '2',
            source_running_runs: '1',
            source_failed_runs_24h: '2',
            source_external_write_runs: '0',
            active_schedule_catalog_version: '2026-12-28.2',
            schedule_task_count: '19',
            schedule_enabled_task_count: '13',
            schedule_blocked_task_count: '2',
            schedule_planned_task_count: '4',
            active_schedule_catalogs: '1',
            schedule_scheduled_tasks: '8',
            schedule_running_tasks: '1',
            schedule_backoff_tasks: '2',
            schedule_blocked_tasks: '3',
            schedule_outcome_unknown_tasks: '1',
            schedule_active_leases: '1',
            schedule_expired_leases: '0',
            schedule_due_tasks: '2',
            schedule_executor_unavailable_tasks: '4',
            schedule_running_task_runs: '1',
            schedule_outcome_unknown_runs: '3',
            schedule_failed_task_runs_24h: '2',
            schedule_external_write_task_runs: '0',
            active_agent_catalog_version: '2026-12-28.1',
            agent_profile_count: '4',
            active_agent_profile_count: '4',
            agent_external_write_profile_count: '0',
            active_agent_catalogs: '1',
            agent_running_runs: '1',
            agent_failed_runs_24h: '2',
            agent_external_write_runs: '0',
            agent_proposals_24h: '3',
          }],
        };
      },
    },
  });
  const snapshot = await health.snapshot();
  assert.equal(snapshot.receivedSignals, 3);
  assert.equal(snapshot.openCards, 2);
  assert.equal(snapshot.pendingApprovals, 1);
  assert.equal(snapshot.operationsSignals24h, 4);
  assert.equal(snapshot.oldestApprovalAgeSeconds, null);
  assert.equal(snapshot.oldestReceivedAgeSeconds >= 9, true);
  assert.equal(snapshot.workerFailedRuns24h, 2);
  assert.equal(snapshot.latestCompletedWorkerRun.status, 'degraded');
  assert.equal(snapshot.latestCompletedWorkerRun.stageMs.toolExecute, 12.5);
  assert.equal(snapshot.recentWorkerRuns.length, 1);
  assert.equal(snapshot.openKnowledgeProposals, 4);
  assert.equal(snapshot.overdueKnowledgeProposals, 2);
  assert.equal(snapshot.activePolicyVersion, '2026-12-28.1');
  assert.equal(snapshot.activePolicyReleases, 1);
  assert.equal(snapshot.schemaVersion, 'control-plane-health.v9');
  assert.equal(snapshot.activeSourceCatalogVersion, '2026-12-28.2');
  assert.equal(snapshot.sourceConnectorCount, 3);
  assert.equal(snapshot.sourceEnabledReadCapabilities, 15);
  assert.equal(snapshot.sourceBlockedReadCapabilities, 2);
  assert.equal(snapshot.sourceRunningRuns, 1);
  assert.equal(snapshot.sourceFailedRuns24h, 2);
  assert.equal(snapshot.sourceExternalWriteRuns, 0);
  assert.equal(snapshot.activeScheduleCatalogVersion, '2026-12-28.2');
  assert.equal(snapshot.scheduleTaskCount, 19);
  assert.equal(snapshot.scheduleEnabledTaskCount, 13);
  assert.equal(snapshot.scheduleBlockedTaskCount, 2);
  assert.equal(snapshot.schedulePlannedTaskCount, 4);
  assert.equal(snapshot.activeScheduleCatalogs, 1);
  assert.equal(snapshot.scheduleScheduledTasks, 8);
  assert.equal(snapshot.scheduleRunningTasks, 1);
  assert.equal(snapshot.scheduleBackoffTasks, 2);
  assert.equal(snapshot.scheduleBlockedTasks, 3);
  assert.equal(snapshot.scheduleOutcomeUnknownTasks, 1);
  assert.equal(snapshot.scheduleActiveLeases, 1);
  assert.equal(snapshot.scheduleExpiredLeases, 0);
  assert.equal(snapshot.scheduleDueTasks, 2);
  assert.equal(snapshot.scheduleExecutorUnavailableTasks, 4);
  assert.equal(snapshot.scheduleRunningTaskRuns, 1);
  assert.equal(snapshot.scheduleOutcomeUnknownRuns, 3);
  assert.equal(snapshot.scheduleFailedTaskRuns24h, 2);
  assert.equal(snapshot.scheduleExternalWriteTaskRuns, 0);
  assert.equal(snapshot.activeAgentCatalogVersion, '2026-12-28.1');
  assert.equal(snapshot.agentProfileCount, 4);
  assert.equal(snapshot.activeAgentProfileCount, 4);
  assert.equal(snapshot.agentExternalWriteProfileCount, 0);
  assert.equal(snapshot.activeAgentCatalogs, 1);
  assert.equal(snapshot.agentRunningRuns, 1);
  assert.equal(snapshot.agentFailedRuns24h, 2);
  assert.equal(snapshot.agentExternalWriteRuns, 0);
  assert.equal(snapshot.agentProposals24h, 3);
});

test('worker runs intelligence governance before health snapshot', async () => {
  const client = fakeClient();
  const events = [];
  const intelligenceWorker = {
    async runOnce() {
      events.push('intelligence');
      return {
        externalWrites: 0,
        knowledgeFilesModified: 0,
      };
    },
  };
  const health = {
    async snapshot() {
      events.push('health');
      return { receivedSignals: 0 };
    },
  };
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    intelligenceWorker,
    health,
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, true);
  assert.deepEqual(events, [
    'recover',
    'receive',
    'execute',
    'deliver',
    'ingest',
    'handle',
    'intelligence',
    'health',
  ]);
  assert.deepEqual(result.intelligence, {
    externalWrites: 0,
    knowledgeFilesModified: 0,
  });
  assert.equal(typeof result.stageMs.intelligenceReview, 'number');
  assert.equal(result.stageFailures.length, 0);
});

test('worker publishes source registry before intelligence and health', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    sourceWorker: {
      async runOnce() {
        events.push('source');
        return { externalWrites: 0 };
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { activeSourceCatalogVersion: '2026-12-28.1' };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(-3), ['source', 'intelligence', 'health']);
  assert.deepEqual(result.source, { externalWrites: 0 });
  assert.equal(typeof result.stageMs.sourceRegistry, 'number');
  assert.equal(result.stageFailures.length, 0);
});

test('worker publishes scheduling registry after source and before intelligence', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    sourceWorker: {
      async runOnce() {
        events.push('source');
        return { externalWrites: 0 };
      },
    },
    schedulingWorker: {
      async runOnce() {
        events.push('scheduling');
        return { externalWrites: 0, catalog: { taskCount: 19 } };
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { scheduleTaskCount: 19 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(-4), [
    'source',
    'scheduling',
    'intelligence',
    'health',
  ]);
  assert.deepEqual(result.scheduling, {
    externalWrites: 0,
    catalog: { taskCount: 19 },
  });
  assert.equal(typeof result.stageMs.scheduleRegistry, 'number');
  assert.equal(result.stageFailures.length, 0);
});

test('scheduling registry failure degrades worker but still emits health', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    schedulingWorker: {
      async runOnce() {
        events.push('scheduling');
        throw new Error('synthetic scheduling registry failure');
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { scheduleFailedTaskRuns24h: 0 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.scheduling, null);
  assert.deepEqual(events.slice(-3), ['scheduling', 'intelligence', 'health']);
  assert.deepEqual(result.stageFailures, [{
    stage: 'scheduleRegistry',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.deepEqual(result.health, { scheduleFailedTaskRuns24h: 0 });
});

test('worker publishes agent registry after scheduling and before intelligence', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    schedulingWorker: {
      async runOnce() {
        events.push('scheduling');
        return { externalWrites: 0 };
      },
    },
    agentWorker: {
      async runOnce() {
        events.push('agent');
        return { externalWrites: 0, approvalAuthority: false };
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { activeAgentCatalogs: 1 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(-4), [
    'scheduling',
    'agent',
    'intelligence',
    'health',
  ]);
  assert.deepEqual(result.agent, {
    externalWrites: 0,
    approvalAuthority: false,
  });
  assert.equal(typeof result.stageMs.agentRegistry, 'number');
  assert.equal(result.stageFailures.length, 0);
});

test('agent registry failure degrades worker but still emits health', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    agentWorker: {
      async runOnce() {
        events.push('agent');
        throw new Error('synthetic agent registry failure');
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { agentExternalWriteRuns: 0 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.agent, null);
  assert.deepEqual(events.slice(-3), ['agent', 'intelligence', 'health']);
  assert.deepEqual(result.stageFailures, [{
    stage: 'agentRegistry',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.deepEqual(result.health, { agentExternalWriteRuns: 0 });
});

test('source registry failure degrades worker but still emits health', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    sourceWorker: {
      async runOnce() {
        events.push('source');
        throw new Error('synthetic source registry failure');
      },
    },
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { sourceFailedRuns24h: 0 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.source, null);
  assert.deepEqual(events.slice(-3), ['source', 'intelligence', 'health']);
  assert.deepEqual(result.stageFailures, [{
    stage: 'sourceRegistry',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.deepEqual(result.health, { sourceFailedRuns24h: 0 });
});

test('intelligence and health still report after an earlier tool failure', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events, {
      recoverError: new Error('synthetic recovery failure'),
    }),
    operationsWorker: fakeOperations(events),
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { openKnowledgeProposals: 0 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.deepEqual(events, ['recover', 'intelligence', 'health']);
  assert.deepEqual(result.intelligence, { externalWrites: 0 });
  assert.deepEqual(result.health, { openKnowledgeProposals: 0 });
  assert.equal(result.stageFailures.length, 1);
  assert.equal(result.stageFailures[0].stage, 'toolRecover');
});

test('intelligence stage failure degrades the control-plane run', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        throw new Error('synthetic intelligence failure');
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { openKnowledgeProposals: 0 };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(events.slice(-2), ['intelligence', 'health']);
  assert.equal(result.intelligence, null);
  assert.deepEqual(result.health, { openKnowledgeProposals: 0 });
  assert.deepEqual(result.stageFailures, [{
    stage: 'intelligenceReview',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
});

test('worker projects collaboration and observability after intelligence before health', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    intelligenceWorker: {
      async runOnce() {
        events.push('intelligence');
        return { externalWrites: 0 };
      },
    },
    collaborationWorker: {
      async runOnce() {
        events.push('collaboration');
        return { externalWrites: 0, approvalAuthority: false };
      },
    },
    observabilityWorker: {
      async runOnce() {
        events.push('observability');
        return { externalWrites: 0, readOnlyProjection: true };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { ok: true };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(-4), [
    'intelligence',
    'collaboration',
    'observability',
    'health',
  ]);
  assert.deepEqual(result.collaboration, {
    externalWrites: 0,
    approvalAuthority: false,
  });
  assert.deepEqual(result.observability, {
    externalWrites: 0,
    readOnlyProjection: true,
  });
  assert.equal(typeof result.stageMs.collaborationSync, 'number');
  assert.equal(typeof result.stageMs.observabilityCapture, 'number');
  assert.equal(result.stageFailures.length, 0);
});

test('collaboration failure degrades worker while observability and health continue', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    collaborationWorker: {
      async runOnce() {
        events.push('collaboration');
        throw new Error('synthetic collaboration failure');
      },
    },
    observabilityWorker: {
      async runOnce() {
        events.push('observability');
        return { externalWrites: 0, readOnlyProjection: true };
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { ok: true };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.collaboration, null);
  assert.deepEqual(result.observability, {
    externalWrites: 0,
    readOnlyProjection: true,
  });
  assert.deepEqual(events.slice(-3), [
    'collaboration',
    'observability',
    'health',
  ]);
  assert.deepEqual(result.stageFailures, [{
    stage: 'collaborationSync',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.deepEqual(result.health, { ok: true });
});

test('observability failure degrades worker while health continues', async () => {
  const client = fakeClient();
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    collaborationWorker: {
      async runOnce() {
        events.push('collaboration');
        return { externalWrites: 0 };
      },
    },
    observabilityWorker: {
      async runOnce() {
        events.push('observability');
        throw new Error('synthetic observability failure');
      },
    },
    health: {
      async snapshot() {
        events.push('health');
        return { ok: true };
      },
    },
  });

  const result = await worker.runOnce();

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.collaboration, { externalWrites: 0 });
  assert.equal(result.observability, null);
  assert.deepEqual(events.slice(-3), [
    'collaboration',
    'observability',
    'health',
  ]);
  assert.deepEqual(result.stageFailures, [{
    stage: 'observabilityCapture',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.deepEqual(result.health, { ok: true });
});

test('worker skips all work and releases client when lock is held', async () => {
  const client = fakeClient({ locked: false });
  const events = [];
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
  });
  assert.deepEqual(await worker.runOnce(), { locked: false, processed: false });
  assert.deepEqual(events, []);
  assert.equal(client.released, 1);
  assert.equal(
    client.queries.filter(({ sql }) => sql.includes('pg_advisory_unlock')).length,
    0,
  );
});

test('worker fails closed after recovery failure and releases lock', async () => {
  const client = fakeClient();
  const events = [];
  const failure = new Error('synthetic recovery failure');
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events, { recoverError: failure }),
    operationsWorker: fakeOperations(events),
  });
  const result = await worker.runOnce();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(events, ['recover']);
  assert.deepEqual(result.stageFailures, [{
    stage: 'toolRecover',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
  assert.equal(result.recovered, null);
  assert.equal(result.execution, null);
  assert.deepEqual(result.skippedStages, [
    'toolReceive',
    'toolExecute',
    'toolDeliver',
    'operationsIngest',
    'operationsHandle',
  ]);
  assert.deepEqual(Object.keys(result.stageMs).sort(), [
    'toolRecover',
  ]);
  assert.equal(client.released, 1);
  assert.equal(
    client.queries.filter(({ sql }) => sql.includes('pg_advisory_unlock')).length,
    1,
  );
});

test('worker persists sanitized run history without changing stage behavior', async () => {
  const client = fakeClient();
  const events = [];
  const started = [];
  const finished = [];
  const recovered = [];
  const runJournal = {
    async recoverOrphaned() {
      recovered.push(true);
      return {
        recovered: 2,
        errorCode: 'CONTROL_PLANE_RUN_INTERRUPTED',
        automaticRetry: false,
      };
    },
    async start(startedAt) {
      started.push(startedAt);
      return { runId: '00000000-0000-4000-8000-000000000010' };
    },
    async finish(input) {
      finished.push(input);
    },
  };
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory(events),
    operationsWorker: fakeOperations(events),
    runJournal,
  });
  const result = await worker.runOnce();
  assert.equal(result.ok, true);
  assert.equal(result.runId, '00000000-0000-4000-8000-000000000010');
  assert.equal(started.length, 1);
  assert.equal(recovered.length, 1);
  assert.equal(result.runJournalRecovery.recovered, 2);
  assert.equal(result.runJournalRecovery.automaticRetry, false);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'succeeded');
  assert.deepEqual(finished[0].stageFailures, []);
  assert.equal(typeof finished[0].stageMs.toolExecute, 'number');
});

test('run journal stores only bounded stage metadata and safe error codes', async () => {
  const queries = [];
  const journal = new ControlPlaneRunJournal({
    id: () => '00000000-0000-4000-8000-000000000011',
    pool: {
      async query(sql, params) {
        queries.push({ sql, params });
        return { rows: [] };
      },
    },
  });
  const run = await journal.start(new Date('2026-12-28T01:00:00.000Z'));
  await journal.finish({
    runId: run.runId,
    status: 'degraded',
    stageMs: { toolExecute: 10.1234, healthSnapshot: -1 },
    stageFailures: [{
      stage: 'toolExecute\nforged',
      code: 'TOKEN=secret; DROP TABLE x',
    }],
    finishedAt: new Date('2026-12-28T01:00:02.000Z'),
  });
  assert.equal(queries.length, 2);
  assert.match(queries[0].sql, /ops\.control_plane_worker_run/);
  assert.match(queries[1].sql, /UPDATE ops\.control_plane_worker_run/);
  assert.deepEqual(JSON.parse(queries[1].params[3]), {
    toolExecute: 10.123,
    healthSnapshot: 0,
  });
  assert.deepEqual(JSON.parse(queries[1].params[4]), [{
    stage: 'toolExecute_forged',
    code: 'CONTROL_PLANE_STAGE_FAILED',
  }]);
});

test('run journal recovers orphaned running records without retrying work', async () => {
  const queries = [];
  const journal = new ControlPlaneRunJournal({
    pool: {
      async query(sql, params) {
        queries.push({ sql, params });
        return {
          rows: [
            { run_id: '00000000-0000-4000-8000-000000000021' },
            { run_id: '00000000-0000-4000-8000-000000000022' },
          ],
        };
      },
    },
  });
  const recovered = await journal.recoverOrphaned({
    recoveredAt: new Date('2026-12-31T02:00:00.000Z'),
  });
  assert.deepEqual(recovered, {
    recovered: 2,
    errorCode: 'CONTROL_PLANE_RUN_INTERRUPTED',
    automaticRetry: false,
  });
  assert.match(queries[0].sql, /UPDATE ops\.control_plane_worker_run/);
  assert.match(queries[0].sql, /CONTROL_PLANE_RUN_INTERRUPTED/);
  assert.equal(
    queries[0].params[0].toISOString(),
    '2026-12-31T02:00:00.000Z',
  );
});

test('worker always releases connection when lock query fails', async () => {
  const client = fakeClient({ queryError: new Error('database unavailable') });
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory([]),
    operationsWorker: fakeOperations([]),
  });
  await assert.rejects(() => worker.runOnce(), /database unavailable/);
  assert.equal(client.released, 1);
  assert.equal(
    client.queries.filter(({ sql }) => sql.includes('pg_advisory_unlock')).length,
    0,
  );
});

test('operations runOnce can skip a duplicate signal scan', async () => {
  const queries = [];
  const operationsWorker = new OperationsWorker({
    pool: {
      async query(sql) {
        queries.push(sql);
        if (sql.includes('FROM operations.case_file')) {
          return { rows: [{ case_id: 'case-1' }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
    operations: {
      async receiveSignal() {
        throw new Error('receiveSignal must not run');
      },
      async handleCase(caseId) {
        return { caseId, status: 'resolved' };
      },
    },
  });
  const result = await operationsWorker.runOnce({ ingest: false });
  assert.deepEqual(result.ingested, { inspected: 0, signals: 0 });
  assert.equal(result.handled.length, 1);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /FROM operations\.case_file/);
});

test('worker reports failed advisory unlock instead of silently continuing', async () => {
  const client = fakeClient();
  const originalQuery = client.query;
  client.query = async (sql, params) => {
    if (sql.includes('pg_advisory_unlock')) {
      return { rows: [{ unlocked: false }] };
    }
    return originalQuery(sql, params);
  };
  const worker = new ControlPlaneWorker({
    pool: { async connect() { return client; } },
    toolFactory: fakeFactory([]),
    operationsWorker: fakeOperations([]),
  });
  await assert.rejects(
    () => worker.runOnce(),
    /advisory lock was not held at release/,
  );
  assert.equal(client.released, 1);
  assert.equal(client.releaseArgs.length, 1);
  assert.match(client.releaseArgs[0][0].message, /advisory lock was not held/);
});

test('operations ingest projects tool failures and collection anomalies idempotently', async () => {
  const received = [];
  const worker = new OperationsWorker({
    pool: {
      async query(sql) {
        if (sql.includes("WHERE status = 'blocked_mapping'")) {
          return {
            rows: [{
              job_id: '00000000-0000-4000-8000-000000000001',
              plan_sha256: 'a'.repeat(64),
              created_at: '2026-12-28T01:00:00.000Z',
              shop_id: '8647084055408379024',
            }],
          };
        }
        if (sql.includes("outcome IN ('outcome_unknown', 'failed_readback')")) {
          return {
            rows: [
              {
                execution_id: '00000000-0000-4000-8000-000000000002',
                outcome: 'outcome_unknown',
                finished_at: '2026-12-28T02:00:00.000Z',
                shop_id: '8647084055408379024',
              },
              {
                execution_id: '00000000-0000-4000-8000-000000000003',
                outcome: 'failed_readback',
                finished_at: '2026-12-28T03:00:00.000Z',
                shop_id: '8647084055408379024',
              },
            ],
          };
        }
        if (sql.includes('FROM tool_factory.result_outbox')) {
          return {
            rows: [{
              result_id: '00000000-0000-4000-8000-000000000004',
              delivery_attempts: 1,
              created_at: '2026-12-28T04:00:00.000Z',
              shop_id: '8647084055408379024',
            }],
          };
        }
        if (sql.includes("to_regclass('ops.work_order')")) {
          return { rows: [{ table_name: 'ops.work_order' }] };
        }
        if (sql.includes('FROM ops.work_order')) {
          return {
            rows: [{
              work_order_id: '5',
              dedupe_key: 'run_failure:collect/test',
              severity: 'P2',
              category: 'run_failure',
              title: 'Collection task partial',
              evidence: {
                runId: '00000000-0000-4000-8000-000000000005',
                status: 'partial',
                shopId: '8647084055408379024',
              },
              detected_at: '2026-12-28T05:00:00.000Z',
            }],
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
    operations: {
      async receiveSignal(input) {
        received.push(input);
        return { duplicate: false };
      },
    },
  });
  const result = await worker.ingestCurrentSignals();
  assert.deepEqual(result, { inspected: 5, signals: 5 });
  assert.deepEqual(
    received.map(({ category, evidence, severity, shopId }) => ({
      category,
      code: evidence.code,
      severity,
      shopId,
    })),
    [
      {
        category: 'mapping_blocked',
        code: 'MAPPING_NOT_APPROVED',
        severity: undefined,
        shopId: '8647084055408379024',
      },
      {
        category: 'outcome_unknown',
        code: 'EXTERNAL_WRITE_OUTCOME_UNKNOWN',
        severity: 'critical',
        shopId: '8647084055408379024',
      },
      {
        category: 'readback_failed',
        code: 'OFFICIAL_READBACK_NOT_CONFIRMED',
        severity: 'error',
        shopId: '8647084055408379024',
      },
      {
        category: 'result_delivery_failed',
        code: 'RESULT_RECEIPT_DELIVERY_FAILED',
        severity: undefined,
        shopId: '8647084055408379024',
      },
      {
        category: 'collection_anomaly',
        code: 'COLLECTION_RUN_PARTIAL',
        severity: 'warning',
        shopId: '8647084055408379024',
      },
    ],
  );
  assert.equal(new Set(received.map(({ idempotencyKey }) => idempotencyKey)).size, 5);
});

test('collection recovery follows the current authoritative maintenance work order', async () => {
  let activeWorkOrder = true;
  const handlers = new LocalReadOnlyRecoveryHandlers({
    pool: {
      async query(sql) {
        if (sql.includes('JOIN operations.signal')) {
          return {
            rows: [{
              idempotency_key:
                'collection-run:00000000-0000-4000-8000-000000000005:partial',
            }],
          };
        }
        if (sql.includes('FROM meta.ingestion_run')) {
          return {
            rows: [{
              run_id: '00000000-0000-4000-8000-000000000005',
              status: 'partial',
              command: 'collect/test',
              region: 'SG',
              started_at: '2026-12-28T05:00:00.000Z',
              completed_at: '2026-12-28T05:05:00.000Z',
            }],
          };
        }
        if (sql.includes("to_regclass('ops.work_order')")) {
          return { rows: [{ table_name: 'ops.work_order' }] };
        }
        if (sql.includes('FROM ops.work_order')) {
          return {
            rows: activeWorkOrder
              ? [{ work_order_id: '5' }]
              : [],
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  });

  const current = await handlers.collectionAnomaly({ caseId: 'case-1' });
  assert.equal(current.healthy, false);
  assert.equal(current.externalWritePerformed, false);

  activeWorkOrder = false;
  const resolved = await handlers.collectionAnomaly({ caseId: 'case-1' });
  assert.equal(resolved.healthy, true);
  assert.equal(resolved.externalWritePerformed, false);
  assert.match(resolved.evidenceSha256, /^[0-9a-f]{64}$/);
});

test('read-only recovery never performs an external write and reports pending work', async () => {
  const queries = [];
  const handlers = new LocalReadOnlyRecoveryHandlers({
    pool: {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('JOIN operations.signal')) {
          return {
            rows: [{
              idempotency_key:
                'result-delivery:00000000-0000-4000-8000-000000000004',
            }],
          };
        }
        if (sql.includes('SELECT delivered_at FROM tool_factory.result_outbox')) {
          return { rows: [{ delivered_at: null }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
    redeliverResults: async () => {},
  });
  const result = await handlers.resultDeliveryFailed({
    caseId: '00000000-0000-4000-8000-000000000006',
  });
  assert.equal(result.healthy, false);
  assert.equal(result.externalWritePerformed, false);
  assert.match(result.evidenceSha256, /^[0-9a-f]{64}$/);
  assert.equal(
    queries.filter(({ sql }) => /INSERT|UPDATE|DELETE/i.test(sql)).length,
    0,
  );
});

test('dispatch recovery binds the exact operator request and never retries a write', async () => {
  const requestKey = 'operator-request-0001';
  const signalCode = 'OPERATOR_REQUEST_NOT_ACCEPTED';
  const signalKey =
    `operator-api:operator.command:${requestKey}:${signalCode}`;
  const scenarios = [
    {
      name: 'completed request',
      rows: [{ request_key: requestKey, status: 'completed', error_code: null }],
      healthy: true,
      evidence: 'OPERATOR_REQUEST_COMPLETED',
    },
    {
      name: 'terminal failed request',
      rows: [{
        request_key: requestKey,
        status: 'failed',
        error_code: signalCode,
      }],
      healthy: true,
      evidence: 'OPERATOR_REQUEST_FAILED_TERMINAL',
    },
    {
      name: 'abandoned request',
      rows: [{
        request_key: requestKey,
        status: 'failed',
        error_code: 'OPERATOR_REQUEST_ABANDONED',
      }],
      healthy: false,
      evidence: 'OPERATOR_REQUEST_ABANDONED_REQUIRES_NEW_KEY',
    },
    {
      name: 'processing request',
      rows: [{ request_key: requestKey, status: 'processing', error_code: null }],
      healthy: false,
      evidence: 'OPERATOR_REQUEST_STILL_PROCESSING',
    },
    {
      name: 'missing request',
      rows: [],
      healthy: false,
      evidence: 'OPERATOR_REQUEST_BINDING_MISSING',
    },
  ];

  for (const scenario of scenarios) {
    const queries = [];
    const handlers = new LocalReadOnlyRecoveryHandlers({
      pool: {
        async query(sql, params) {
          queries.push({ sql, params });
          if (sql.includes('JOIN operations.signal')) {
            return { rows: [{ idempotency_key: signalKey }] };
          }
          if (sql.includes('business_platform.operator_request')) {
            return { rows: scenario.rows };
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
      },
    });
    const result = await handlers.dispatchError({ caseId: 'case-1' });
    assert.equal(result.healthy, scenario.healthy, scenario.name);
    assert.equal(result.externalWritePerformed, false, scenario.name);
    assert.match(result.evidenceSha256, /^[0-9a-f]{64}$/, scenario.name);
    assert.equal(
      queries.filter(({ sql }) => /INSERT|UPDATE|DELETE/i.test(sql)).length,
      0,
      scenario.name,
    );
  }
});

test('dispatch recovery rejects missing and ambiguous request bindings', async () => {
  const keys = [
    'operator-api:operator.command:none:OPERATOR_REQUEST_NOT_ACCEPTED',
    'operator-api:unknown-operation:request-0001:OPERATOR_REQUEST_NOT_ACCEPTED',
    'not-an-operator-signal',
  ];
  for (const key of keys) {
    const queries = [];
    const handlers = new LocalReadOnlyRecoveryHandlers({
      pool: {
        async query(sql) {
          queries.push(sql);
          if (sql.includes('JOIN operations.signal')) {
            return { rows: [{ idempotency_key: key }] };
          }
          if (sql.includes('business_platform.operator_request')) {
            return { rows: [] };
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
      },
    });
    const result = await handlers.dispatchError({ caseId: 'case-1' });
    assert.equal(result.healthy, false, key);
    assert.equal(result.externalWritePerformed, false, key);
    assert.match(result.evidenceSha256, /^[0-9a-f]{64}$/, key);
    assert.equal(
      queries.filter((sql) => /INSERT|UPDATE|DELETE/i.test(sql)).length,
      0,
      key,
    );
  }

  const handlers = new LocalReadOnlyRecoveryHandlers({
    pool: {
      async query(sql) {
        if (sql.includes('JOIN operations.signal')) {
          return {
            rows: [{
              idempotency_key:
                'operator-api:operator.command:request-0001:OPERATOR:REQUEST:FAILED',
            }],
          };
        }
        return {
          rows: [
            {
              request_key: 'request-0001',
              status: 'completed',
              error_code: null,
            },
            {
              request_key: 'request-0001:OPERATOR',
              status: 'completed',
              error_code: null,
            },
          ],
        };
      },
    },
  });
  const ambiguous = await handlers.dispatchError({ caseId: 'case-1' });
  assert.equal(ambiguous.healthy, false);
  assert.equal(ambiguous.externalWritePerformed, false);
});

test('read-only recovery registry includes dispatch errors', () => {
  const handlers = new LocalReadOnlyRecoveryHandlers({ pool: {} });
  assert.equal(typeof handlers.handlers().dispatch_error, 'function');
});
