import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DeterministicMaintenanceAgent,
  executeMaintenanceRepairs,
  selectMaintenanceRepair,
} from '../agent-platform/maintenance-agent.mjs';

function maintenanceServiceStub() {
  const started = [];
  const heartbeats = [];
  const completed = [];
  return {
    started,
    heartbeats,
    completed,
    async startCapabilityRun(input) {
      started.push(input);
      return {
        runId: '00000000-0000-4000-8000-000000000920',
        leaseToken: '00000000-0000-4000-8000-000000000921',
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

test('maintenance agent repairs registered ordinary exception with verified postcondition', async () => {
  const calls = [];
  const result = await executeMaintenanceRepairs({
    cases: [{
      moduleId: 'source_platform',
      signals: [{
        stage: 'sourceRegistry',
        code: 'CONTROL_PLANE_STAGE_FAILED',
        priority: 'warning',
        requiresHuman: false,
      }],
    }],
  }, {
    async sourceRegistry(input) {
      calls.push(input);
      return { ok: true, resolved: true, externalWrites: 0 };
    },
  });
  assert.equal(result.status, 'healthy');
  assert.equal(result.attempted, 1);
  assert.equal(result.resolved, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.results[0].outcome, 'resolved');
  assert.equal(result.results[0].verified, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].moduleId, 'source_platform');
});

test('maintenance agent never retries unknown outcome or high-risk exception', async () => {
  assert.equal(selectMaintenanceRepair({
    stage: 'toolExecute',
    code: 'TOOL_OUTCOME_UNKNOWN',
    priority: 'critical',
    requiresHuman: true,
  }), null);
  let calls = 0;
  const result = await executeMaintenanceRepairs({
    cases: [{
      moduleId: 'tool_factory',
      signals: [{
        stage: 'toolExecute',
        code: 'TOOL_OUTCOME_UNKNOWN',
        priority: 'critical',
        requiresHuman: true,
      }],
    }],
  }, {
    async toolExecute() {
      calls += 1;
      return { ok: true, resolved: true, externalWrites: 0 };
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.attempted, 0);
  assert.equal(result.escalated, 1);
  assert.equal(result.automaticExternalRetryAllowed, false);
  assert.equal(result.externalWrites, 0);
});

test('maintenance repair without postcondition remains unresolved', async () => {
  const result = await executeMaintenanceRepairs({
    cases: [{
      moduleId: 'scheduling_platform',
      signals: [{
        stage: 'scheduleRegistry',
        code: 'CONTROL_PLANE_STAGE_FAILED',
        priority: 'warning',
        requiresHuman: false,
      }],
    }],
  }, {
    async scheduleRegistry() {
      return { ok: true, resolved: false, externalWrites: 0 };
    },
  });
  assert.equal(result.status, 'critical');
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].outcome, 'unresolved');
  assert.equal(result.results[0].reasonCode, 'POSTCONDITION_NOT_CONFIRMED');
});

test('maintenance agent runs through fixed capability with one attempt and zero writes', async () => {
  const service = maintenanceServiceStub();
  const agent = new DeterministicMaintenanceAgent({
    service,
    repairs: {
      async agentRegistry() {
        return { ok: true, resolved: true, externalWrites: 0 };
      },
    },
  });
  const result = await agent.repair({
    cases: [{
      moduleId: 'agent_platform',
      signals: [{
        stage: 'agentRegistry',
        code: 'CONTROL_PLANE_STAGE_FAILED',
        priority: 'warning',
        requiresHuman: false,
      }],
    }],
  });
  assert.equal(result.status, 'healthy');
  assert.equal(result.runId, '00000000-0000-4000-8000-000000000920');
  assert.equal(service.started.length, 1);
  assert.equal(service.started[0].agentId, 'sg-maintenance-agent');
  assert.equal(
    service.started[0].capability,
    'maintenance.exception.repair',
  );
  assert.equal(service.completed[0].status, 'succeeded');
});
