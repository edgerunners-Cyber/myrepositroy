import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateMultinodeSoakChecks,
  resolveMultinodeSoakOptions,
} from '../lib/engineering-multinode-soak.mjs';

test('multi-node soak options cover bounded short and two-hour runs', () => {
  assert.deepEqual(resolveMultinodeSoakOptions(), {
    durationSeconds: 7200,
    tasks: 10,
    nodes: 4,
    pacingMs: 1000,
  });
  assert.deepEqual(resolveMultinodeSoakOptions({
    durationSeconds: '30',
    tasks: '20',
    nodes: '3',
    pacingMs: '250',
  }), {
    durationSeconds: 30,
    tasks: 20,
    nodes: 3,
    pacingMs: 250,
  });
  assert.throws(
    () => resolveMultinodeSoakOptions({ durationSeconds: 7201 }),
    /from 10 to 7200/,
  );
  assert.throws(
    () => resolveMultinodeSoakOptions({ nodes: 9 }),
    /from 2 to 8/,
  );
  assert.throws(
    () => resolveMultinodeSoakOptions({ pacingMs: 100 }),
    /from 250 to 5000/,
  );
});

test('multi-node soak checks accept a complete stable run', () => {
  const result = evaluateMultinodeSoakChecks({
    summary: {
      cycles: 7200,
      tasks: 10,
      nodes: 4,
      active_nodes: 4,
      unexpected_worker_exits: 0,
      total_claims: 72000,
      finished_claims: 72000,
      duplicate_claims: 0,
      running_runs: 0,
      failed_runs: 0,
      external_write_runs: 0,
      scheduled_tasks: 10,
      outcome_unknown_tasks: 0,
    },
    cleanup: {
      temporary_database_removed: true,
      remaining_soak_databases: 0,
    },
  });
  assert.equal(result.ok, true);
});

test('multi-node soak checks fail closed on duplicates, exits, writes, or cleanup', () => {
  const result = evaluateMultinodeSoakChecks({
    summary: {
      cycles: 5,
      tasks: 10,
      nodes: 4,
      active_nodes: 3,
      unexpected_worker_exits: 1,
      total_claims: 50,
      finished_claims: 49,
      duplicate_claims: 1,
      running_runs: 1,
      failed_runs: 1,
      external_write_runs: 1,
      scheduled_tasks: 8,
      outcome_unknown_tasks: 1,
    },
    cleanup: {
      temporary_database_removed: false,
      remaining_soak_databases: 1,
    },
  });
  assert.equal(result.ok, false);
  assert.equal(Object.values(result.checks).filter((value) => !value).length, 9);
});
