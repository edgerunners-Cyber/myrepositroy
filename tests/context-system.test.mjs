import assert from 'node:assert/strict';
import test from 'node:test';

import {
  contextBudgetWarning,
  inactiveDecisionReason,
  summarizeEvidenceStatuses,
} from '../lib/context-system.mjs';

test('context budget warns only in the final ten percent', () => {
  assert.equal(contextBudgetWarning(900, 1000), null);
  assert.equal(
    contextBudgetWarning(901, 1000),
    'budget near limit: 901/1000 bytes (91%)',
  );
  assert.equal(
    contextBudgetWarning(1000, 1000),
    'budget near limit: 1000/1000 bytes (100%)',
  );
  assert.equal(contextBudgetWarning(1001, 1000), null);
});

test('evidence snapshot summarizes passed items and keeps exceptions', () => {
  const lines = summarizeEvidenceStatuses([
    { id: 'EV-1', status: 'fresh', validation: 'passed' },
    { id: 'EV-2', status: 'fresh', validation: 'passed_with_limits' },
    { id: 'EV-3', status: 'stale', validation: 'passed' },
    { id: 'EV-4', status: 'missing', validation: 'unknown' },
  ]);
  assert.deepEqual(lines, [
    'summary: fresh=2; stale=1; missing=1',
    '- EV-2: fresh; validation=passed_with_limits',
    '- EV-3: stale; validation=passed',
    '- EV-4: missing; validation=unknown',
  ]);
});

test('empty evidence snapshot uses a stable compact marker', () => {
  assert.deepEqual(
    summarizeEvidenceStatuses([]),
    ['No evidence status available.'],
  );
});

test('inactive decisions cannot return to the hot context pack', () => {
  assert.equal(
    inactiveDecisionReason({ status: 'approved' }),
    null,
  );
  assert.equal(
    inactiveDecisionReason({ status: 'accepted' }),
    null,
  );
  assert.equal(
    inactiveDecisionReason({ status: 'superseded' }),
    'decision is not current: status=superseded',
  );
  assert.equal(
    inactiveDecisionReason({ status: 'approved', current_effective: 'false' }),
    'decision is not current: current_effective=false',
  );
});
