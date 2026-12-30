import path from 'node:path';

export function assertSafePostgresHaDirectory({
  tempRoot,
  directory,
  prefix = 'codex-pg-ha-',
} = {}) {
  if (
    typeof tempRoot !== 'string'
    || typeof directory !== 'string'
    || !path.isAbsolute(tempRoot)
    || !path.isAbsolute(directory)
  ) {
    throw new Error('PostgreSQL HA cleanup paths must be absolute');
  }
  const resolvedRoot = path.resolve(tempRoot);
  const resolvedDirectory = path.resolve(directory);
  const relative = path.relative(resolvedRoot, resolvedDirectory);
  if (
    relative === ''
    || relative.startsWith('..')
    || path.isAbsolute(relative)
    || !path.basename(resolvedDirectory).startsWith(prefix)
  ) {
    throw new Error('PostgreSQL HA cleanup target is outside the approved temp prefix');
  }
  return resolvedDirectory;
}

export function evaluatePostgresHaChecks({
  replication = {},
  failover = {},
  rebuiltStandby = {},
  cleanup = {},
} = {}) {
  const checks = {
    production_ports_untouched: replication.production_touched === false,
    streaming_replication_established:
      replication.replication_state === 'streaming'
      && replication.replica_in_recovery === true,
    pre_failover_data_replicated:
      replication.pre_failover_sentinel_visible === true,
    primary_stop_observed: failover.primary_stopped === true,
    replica_promoted_read_write:
      failover.promoted === true
      && failover.replica_in_recovery === false
      && failover.accepts_writes === true,
    failover_preserves_data: failover.sentinel_preserved === true,
    failover_accepts_new_primary_writes:
      failover.new_primary_write_visible === true,
    standby_rebuilt_from_promoted_primary:
      rebuiltStandby.replication_state === 'streaming'
      && rebuiltStandby.in_recovery === true
      && rebuiltStandby.seeded_count === failover.expected_count_after_new_write,
    new_primary_write_replicates_to_rebuilt_standby:
      rebuiltStandby.post_write_count ===
        failover.expected_count_after_new_write + 1,
    temporary_cluster_removed:
      cleanup.cluster_processes_stopped === true
      && cleanup.temporary_directory_removed === true,
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
