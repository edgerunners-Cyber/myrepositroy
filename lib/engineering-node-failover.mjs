export const NODE_FAILOVER_DEFAULTS = Object.freeze({
  tasks: 60,
  workers: 4,
  holdMs: 500,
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

export function resolveNodeFailoverOptions({
  tasks = NODE_FAILOVER_DEFAULTS.tasks,
  workers = NODE_FAILOVER_DEFAULTS.workers,
  holdMs = NODE_FAILOVER_DEFAULTS.holdMs,
} = {}) {
  return Object.freeze({
    tasks: boundedInteger(tasks, NODE_FAILOVER_DEFAULTS.tasks, 20, 200, 'Node failover tasks'),
    workers: boundedInteger(workers, NODE_FAILOVER_DEFAULTS.workers, 2, 8, 'Node failover workers'),
    holdMs: boundedInteger(holdMs, NODE_FAILOVER_DEFAULTS.holdMs, 200, 2000, 'Node failover hold milliseconds'),
  });
}

export function evaluateNodeFailoverChecks({
  nodeCrash = {},
  databaseLoss = {},
  finalState = {},
  cleanup = {},
} = {}) {
  const checks = {
    node_crash_recovered_once:
      nodeCrash.recovered_count === 1
      && nodeCrash.outcome_unknown === true
      && nodeCrash.automatic_reclaim === false,
    database_loss_detected:
      databaseLoss.child_exit_code === 4
      && databaseLoss.terminated_backends >= 1,
    database_loss_recovered_once:
      databaseLoss.recovered_count === 1
      && databaseLoss.outcome_unknown === true
      && databaseLoss.automatic_reclaim === false,
    no_duplicate_task_claims: finalState.duplicate_task_claims === 0,
    all_tasks_terminal:
      finalState.running_runs === 0
      && finalState.succeeded_runs + finalState.outcome_unknown_runs ===
        finalState.expected_tasks,
    exactly_two_outcome_unknown: finalState.outcome_unknown_runs === 2,
    no_external_writes: finalState.external_write_runs === 0,
    temporary_database_removed: cleanup.temporary_database_removed === true,
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
