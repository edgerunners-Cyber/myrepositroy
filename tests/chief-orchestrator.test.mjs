import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DeterministicChiefOrchestrator,
  superviseOrchestrationCycle,
} from '../agent-platform/chief-orchestrator.mjs';
import { sha256Json } from '../lib/domain-crypto.mjs';

function orchestrationServiceStub() {
  const started = [];
  const heartbeats = [];
  const completed = [];
  let sequence = 910;
  return {
    started,
    heartbeats,
    completed,
    async startCapabilityRun(input) {
      started.push(input);
      sequence += 1;
      return {
        runId: `00000000-0000-4000-8000-000000000${sequence}`,
        leaseToken: '00000000-0000-4000-8000-000000000980',
        ...input,
        status: 'running',
        attemptCount: 1,
        externalWrites: 0,
      };
    },
    async heartbeatCapabilityRun(input) {
      heartbeats.push(input);
      return {
        runId: input.runId,
        heartbeatAt: '2026-12-28T00:00:01.000Z',
        leaseExpiresAt: '2026-12-28T00:02:01.000Z',
      };
    },
    async completeCapabilityRun(input) {
      completed.push(input);
      return {
        runId: input.runId,
        ...input,
        externalWrites: 0,
      };
    },
  };
}

test('chief orchestrator schedules safe recheck without retrying external work', () => {
  const result = superviseOrchestrationCycle({
    stageFailures: [{
      stage: 'sourceRegistry',
      code: 'CONTROL_PLANE_STAGE_FAILED',
    }],
  });
  assert.equal(result.status, 'degraded');
  assert.deepEqual(result.decisions, [{
    stage: 'sourceRegistry',
    code: 'CONTROL_PLANE_STAGE_FAILED',
    classification: 'safe_next_cycle_recheck',
    priority: 'warning',
    automaticRetry: true,
    externalRetry: false,
    requiresHuman: false,
  }]);
  assert.equal(result.automaticExternalRetryAllowed, false);
  assert.equal(result.externalWrites, 0);
});

test('chief orchestrator escalates side-effect failures and unknown outcomes', () => {
  const result = superviseOrchestrationCycle({
    stageFailures: [{
      stage: 'toolExecute',
      code: 'CONTROL_PLANE_STAGE_FAILED',
    }],
    execution: { outcome: 'outcome_unknown' },
  });
  assert.equal(result.status, 'critical');
  assert.equal(result.decisions.length, 2);
  assert.equal(
    result.decisions.every(
      (decision) => decision.requiresHuman === true
        && decision.automaticRetry === false
        && decision.externalRetry === false,
    ),
    true,
  );
  assert.equal(
    result.decisions.some(
      (decision) => decision.classification
        === 'outcome_unknown_human_safety',
    ),
    true,
  );
});

test('chief orchestrator escalates credential and control-plane health risk', () => {
  const result = superviseOrchestrationCycle({
    credentialWatch: { ok: true, degraded: 0, expired: 2 },
    health: {
      riskyResults: 1,
      blockedJobs: 1,
      undeliveredResults: 1,
      scheduleOutcomeUnknownTasks: 1,
      agentCapabilityExpiredRunning: 1,
      agentCapabilityLeaseExpired24h: 1,
      agentCapabilityExternalWriteRuns: 1,
      shopAuthorizationTotal: 15,
      shopAuthorizationPrimary: 1,
      shopAuthorizationRevoked: 1,
      shopAuthorizationStale24h: 1,
    },
  });
  assert.equal(result.status, 'critical');
  assert.equal(
    result.decisions.filter(
      (decision) => decision.classification === 'human_operations_review',
    ).length,
    9,
  );
  assert.equal(
    result.decisions.some(
      (decision) => decision.classification === 'credential_guard',
    ),
    true,
  );
});

test('chief orchestrator assigns pending optimization review as read-only work', () => {
  const result = superviseOrchestrationCycle({
    optimizationReview: { pending: 3 },
  });
  assert.equal(result.status, 'healthy');
  assert.deepEqual(result.assignments, [{
    agentId: 'sg-capability-optimization-agent',
    capability: 'optimization.reviews.reconcile',
    reasonCode: 'OPTIMIZATION_REVIEW_PENDING',
    input: { workerId: 'chief-orchestrator-review' },
    externalWrites: 0,
  }]);
  assert.equal(result.approvalPerformed, false);
  assert.equal(result.dispatchAuthority, false);
});

test('chief orchestrator delegates anomalies through fixed module supervisors', async () => {
  const service = orchestrationServiceStub();
  const orchestrator = new DeterministicChiefOrchestrator({ service });
  const input = { optimizationReview: { pending: 1 } };
  const result = await orchestrator.supervise(input);
  assert.equal(result.status, 'healthy');
  assert.equal(result.runId, '00000000-0000-4000-8000-000000000911');
  assert.equal(
    result.outputSha256,
    sha256Json(superviseOrchestrationCycle(input)),
  );
  assert.equal(result.moduleReports.length, 1);
  assert.equal(result.moduleReports[0].moduleId, 'workflow_platform');
  assert.equal(result.moduleReports[0].agentId, 'sg-module-workflow-supervisor');
  assert.equal(result.moduleReports[0].status, 'degraded');
  assert.equal(service.started.length, 2);
  assert.equal(service.started[0].agentId, 'sg-chief-orchestrator');
  assert.equal(
    service.started[0].capability,
    'orchestration.cycle.supervise',
  );
  assert.equal(service.started[1].agentId, 'sg-module-workflow-supervisor');
  assert.equal(
    service.started[1].capability,
    'module.workflow_platform.supervise',
  );
  assert.equal(service.started[0].inputSha256, sha256Json(input));
  assert.equal(service.completed.length, 2);
  assert.equal(service.completed.every((item) => item.status === 'succeeded'), true);
});

test('chief orchestrator sends ordinary module exception to maintenance agent', async () => {
  const service = orchestrationServiceStub();
  const maintenanceCalls = [];
  const orchestrator = new DeterministicChiefOrchestrator({
    service,
    maintenanceAgent: {
      async repair(input) {
        maintenanceCalls.push(input);
        return {
          status: 'healthy',
          attempted: 1,
          resolved: 1,
          failed: 0,
          escalated: 0,
          results: [{
            repair: 'sourceRegistry',
            outcome: 'resolved',
            externalWrites: 0,
          }],
          automaticExternalRetryAllowed: false,
          externalWrites: 0,
        };
      },
    },
  });
  const result = await orchestrator.supervise({
    stageFailures: [{
      stage: 'sourceRegistry',
      code: 'CONTROL_PLANE_STAGE_FAILED',
    }],
  });
  assert.equal(maintenanceCalls.length, 1);
  assert.equal(maintenanceCalls[0].cases.length, 1);
  assert.equal(maintenanceCalls[0].cases[0].moduleId, 'source_platform');
  assert.equal(
    maintenanceCalls[0].cases[0].signals[0].stage,
    'sourceRegistry',
  );
  assert.equal(result.maintenanceReport.resolved, 1);
  assert.equal(result.status, 'degraded');
});
