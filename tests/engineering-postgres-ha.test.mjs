import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  assertSafePostgresHaDirectory,
  evaluatePostgresHaChecks,
} from '../lib/engineering-postgres-ha.mjs';

test('PostgreSQL HA cleanup accepts only the approved temp prefix', () => {
  const tempRoot = path.resolve('D:/codex/app-data/tmp');
  const directory = path.join(tempRoot, 'codex-pg-ha-test-001');
  assert.equal(
    assertSafePostgresHaDirectory({ tempRoot, directory }),
    directory,
  );
  assert.throws(
    () => assertSafePostgresHaDirectory({
      tempRoot,
      directory: path.join(tempRoot, 'other-project'),
    }),
    /outside the approved temp prefix/,
  );
  assert.throws(
    () => assertSafePostgresHaDirectory({
      tempRoot,
      directory: path.resolve('D:/codex/projects/codex-pg-ha-escape'),
    }),
    /outside the approved temp prefix/,
  );
  assert.throws(
    () => assertSafePostgresHaDirectory({
      tempRoot: 'relative',
      directory,
    }),
    /must be absolute/,
  );
});

test('PostgreSQL HA checks accept complete replication, promotion, and rebuild', () => {
  const result = evaluatePostgresHaChecks({
    replication: {
      production_touched: false,
      replication_state: 'streaming',
      replica_in_recovery: true,
      pre_failover_sentinel_visible: true,
    },
    failover: {
      primary_stopped: true,
      promoted: true,
      replica_in_recovery: false,
      accepts_writes: true,
      sentinel_preserved: true,
      new_primary_write_visible: true,
      expected_count_after_promotion: 101,
      expected_count_after_new_write: 102,
      expected_count_after_fenced_write: 103,
    },
    orchestration: {
      endpoint_generation: 2,
      endpoint_port: 58795,
      promoted_port: 58795,
      endpoint_temp_removed: true,
    },
    fencedPrimary: {
      in_recovery: true,
      primary_write_capable: false,
      received_generation_two_write: true,
      post_write_count: 103,
    },
    rebuiltStandby: {
      replication_state: 'streaming',
      in_recovery: true,
      seeded_count: 103,
      post_write_count: 104,
    },
    cleanup: {
      cluster_processes_stopped: true,
      temporary_directory_removed: true,
    },
  });
  assert.equal(result.ok, true);
});

test('PostgreSQL HA checks fail closed on missing promotion or leaked cluster', () => {
  const result = evaluatePostgresHaChecks({
    replication: {
      production_touched: true,
      replication_state: 'catchup',
      replica_in_recovery: false,
      pre_failover_sentinel_visible: false,
    },
    failover: {
      primary_stopped: false,
      promoted: false,
      replica_in_recovery: true,
      accepts_writes: false,
      sentinel_preserved: false,
      new_primary_write_visible: false,
      expected_count_after_promotion: 101,
      expected_count_after_new_write: 102,
      expected_count_after_fenced_write: 104,
    },
    orchestration: {
      endpoint_generation: 1,
      endpoint_port: 58794,
      promoted_port: 58795,
      endpoint_temp_removed: false,
    },
    fencedPrimary: {
      in_recovery: false,
      primary_write_capable: true,
      received_generation_two_write: false,
      post_write_count: 102,
    },
    rebuiltStandby: {
      replication_state: 'failed',
      in_recovery: false,
      seeded_count: 101,
      post_write_count: 102,
    },
    cleanup: {
      cluster_processes_stopped: false,
      temporary_directory_removed: false,
    },
  });
  assert.equal(result.ok, false);
  assert.equal(Object.values(result.checks).filter((value) => !value).length, 13);
});
