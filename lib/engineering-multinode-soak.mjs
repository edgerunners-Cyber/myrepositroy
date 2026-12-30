export const MULTINODE_SOAK_DEFAULTS = Object.freeze({
  durationSeconds: 7200,
  tasks: 10,
  nodes: 4,
  pacingMs: 1000,
});

function boundedInteger(value, fallback, minimum, maximum, label) {
  const normalized = value === undefined || value === null || value === ''
    ? fallback
    : Number(value);
  if (
    !Number.isSafeInteger(normalized)
    || normalized < minimum
    || normalized > maximum
  ) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return normalized;
}

export function resolveMultinodeSoakOptions({
  durationSeconds = MULTINODE_SOAK_DEFAULTS.durationSeconds,
  tasks = MULTINODE_SOAK_DEFAULTS.tasks,
  nodes = MULTINODE_SOAK_DEFAULTS.nodes,
  pacingMs = MULTINODE_SOAK_DEFAULTS.pacingMs,
} = {}) {
  return Object.freeze({
    durationSeconds: boundedInteger(
      durationSeconds,
      MULTINODE_SOAK_DEFAULTS.durationSeconds,
      10,
      7200,
      'Multi-node soak duration seconds',
    ),
    tasks: boundedInteger(tasks, MULTINODE_SOAK_DEFAULTS.tasks, 10, 200, 'Multi-node soak tasks'),
    nodes: boundedInteger(nodes, MULTINODE_SOAK_DEFAULTS.nodes, 2, 8, 'Multi-node soak nodes'),
    pacingMs: boundedInteger(
      pacingMs,
      MULTINODE_SOAK_DEFAULTS.pacingMs,
      250,
      5000,
      'Multi-node soak pacing milliseconds',
    ),
  });
}

export function evaluateMultinodeSoakChecks({
  summary = {},
  cleanup = {},
} = {}) {
  const checks = {
    minimum_cycles: summary.cycles >= 10,
    every_task_claimed_once_per_cycle:
      summary.total_claims === summary.cycles * summary.tasks
      && summary.duplicate_claims === 0,
    every_claim_finished: summary.finished_claims === summary.total_claims,
    all_nodes_remained_active:
      summary.active_nodes === summary.nodes
      && summary.unexpected_worker_exits === 0,
    no_running_runs: summary.running_runs === 0,
    no_failed_runs: summary.failed_runs === 0,
    no_external_writes: summary.external_write_runs === 0,
    schedules_rescheduled:
      summary.scheduled_tasks === summary.tasks
      && summary.outcome_unknown_tasks === 0,
    temporary_database_removed:
      cleanup.temporary_database_removed === true
      && cleanup.remaining_soak_databases === 0,
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
