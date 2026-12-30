import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateNodeFailoverChecks,
  resolveNodeFailoverOptions,
} from '../lib/engineering-node-failover.mjs';

test('node failover options stay within bounded ranges', () => {
  assert.deepEqual(resolveNodeFailoverOptions(), {
    tasks: 60,
    workers: 4,
    holdMs: 500,
  });
  assert.deepEqual(resolveNodeFailoverOptions({
    tasks: '80',
    workers: '5',
    holdMs: '750',
  }), {
    tasks: 80,
    workers: 5,
    holdMs: 750,
  });
  assert.throws(
    () => resolveNodeFailoverOptions({ tasks: 19 }),
    /from 20 to 200/,
  );
  assert.throws(
    () => resolveNodeFailoverOptions({ workers: 9 }),
    /from 2 to 8/,
  );
  assert.throws(
    () => resolveNodeFailoverOptions({ holdMs: 100 }),
    /from 200 to 2000/,
  );
});

test('node failover checks accept only complete crash and database-loss recovery', () => {
  const result = evaluateNodeFailoverChecks({
    nodeCrash: {
      recovered_count: 1,
      outcome_unknown: true,
      automatic_reclaim: false,
    },
    databaseLoss: {
      child_exit_code: 4,
      terminated_backends: 1,
      recovered_count: 1,
      outcome_unknown: true,
      automatic_reclaim: false,
    },
    finalState: {
      duplicate_task_claims: 0,
      running_runs: 0,
      succeeded_runs: 58,
      outcome_unknown_runs: 2,
      expected_tasks: 60,
      external_write_runs: 0,
    },
    cleanup: {
      temporary_database_removed: true,
    },
  });
  assert.equal(result.ok, true);
  assert.equal(Object.values(result.checks).every(Boolean), true);
});

test('node failover checks fail closed on reclaim, duplicates, writes, or leaked DB', () => {
  const result = evaluateNodeFailoverChecks({
    nodeCrash: {
      recovered_count: 2,
      outcome_unknown: true,
      automatic_reclaim: false,
    },
    databaseLoss: {
      child_exit_code: 1,
      terminated_backends: 0,
      recovered_count: 1,
      outcome_unknown: true,
      automatic_reclaim: false,
    },
    finalState: {
      duplicate_task_claims: 1,
      running_runs: 1,
      succeeded_runs: 56,
      outcome_unknown_runs: 1,
      expected_tasks: 60,
      external_write_runs: 1,
    },
    cleanup: {
      temporary_database_removed: false,
    },
  });
  assert.equal(result.ok, false);
  assert.ok(Object.values(result.checks).filter((value) => !value).length >= 7);
});
