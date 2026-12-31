import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createModuleSupervisionHandlers,
  MODULE_SUPERVISORS,
  superviseModule,
} from '../agent-platform/module-supervision.mjs';

test('module supervisor catalog covers every bounded platform owner', () => {
  assert.equal(MODULE_SUPERVISORS.length, 11);
  assert.equal(
    new Set(MODULE_SUPERVISORS.map((item) => item.moduleId)).size,
    11,
  );
  assert.equal(
    new Set(MODULE_SUPERVISORS.map((item) => item.agentId)).size,
    11,
  );
  assert.equal(
    new Set(MODULE_SUPERVISORS.map((item) => item.capability)).size,
    11,
  );
});

test('module supervisor classifies domain exceptions without retry authority', () => {
  const report = superviseModule('tool_factory', {
    signals: [{
      code: 'TOOL_OUTCOME_UNKNOWN',
      classification: 'outcome_unknown_human_safety',
      priority: 'critical',
      requiresHuman: true,
      automaticExternalRetry: true,
    }],
  });
  assert.equal(report.moduleId, 'tool_factory');
  assert.equal(report.agentId, 'sg-module-tool-factory-supervisor');
  assert.equal(report.status, 'critical');
  assert.equal(report.requiresHuman, true);
  assert.equal(report.signals[0].automaticExternalRetry, false);
  assert.equal(report.automaticExternalRetryAllowed, false);
  assert.equal(report.dispatchAuthority, false);
  assert.equal(report.externalWrites, 0);
});

test('each module handler is fixed to its own module', async () => {
  const handlers = createModuleSupervisionHandlers();
  const report = await handlers['module.scheduling_platform.supervise']({
    signals: [{
      code: 'SCHEDULE_OUTCOME_UNKNOWN_OPEN',
      classification: 'human_operations_review',
      priority: 'critical',
      requiresHuman: true,
    }],
  });
  assert.equal(report.moduleId, 'scheduling_platform');
  assert.equal(report.agentId, 'sg-module-scheduling-supervisor');
  assert.equal(report.status, 'critical');
});
