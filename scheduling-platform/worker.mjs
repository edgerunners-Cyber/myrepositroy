import crypto from 'node:crypto';
import {
  SCHEDULE_TASK_CATALOG,
  scheduleCatalogSummary,
  validateScheduleCatalog,
} from './catalog.mjs';

export const MAX_SCHEDULER_CONCURRENCY = 4;

const OWNER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const EXECUTOR_TERMINAL = new Set([
  'succeeded',
  'partial',
  'failed',
  'blocked',
  'outcome_unknown',
]);
const RUNTIME_METHODS = Object.freeze([
  'syncTaskSchedules',
  'recoverExpiredLeases',
  'recordOverlaps',
  'markExecutorUnavailable',
  'claimNextDueTask',
  'renewLease',
  'finishLease',
]);

function checkedInteger(value, label, maximum) {
  if (
    !Number.isSafeInteger(value)
    || value < 1
    || value > maximum
  ) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedOwner(value) {
  if (typeof value !== 'string' || !OWNER.test(value)) {
    throw new Error('Scheduler worker owner invalid');
  }
  return value;
}

function checkedSignal(value) {
  if (
    value !== null
    && (
      typeof value !== 'object'
      || typeof value.aborted !== 'boolean'
      || typeof value.addEventListener !== 'function'
      || typeof value.removeEventListener !== 'function'
    )
  ) {
    throw new Error('Scheduler worker signal invalid');
  }
  return value;
}

function safeErrorCode(value, fallback) {
  return typeof value === 'string' && ERROR_CODE.test(value)
    ? value
    : fallback;
}

function errorCode(error, fallback) {
  return safeErrorCode(error?.code, fallback);
}

function resultErrorCode(status, value) {
  if (status === 'succeeded') return null;
  const fallback = {
    partial: 'EXECUTOR_PARTIAL_RESULT',
    failed: 'EXECUTOR_REPORTED_FAILED',
    blocked: 'EXECUTOR_BLOCKED',
    outcome_unknown: 'EXECUTOR_OUTCOME_UNKNOWN',
  }[status];
  return safeErrorCode(value, fallback);
}

function normalizedExecutorResult(value) {
  if (
    value === null
    || typeof value !== 'object'
    || !EXECUTOR_TERMINAL.has(value.status)
  ) {
    return {
      status: 'outcome_unknown',
      errorCode: 'EXECUTOR_RESULT_INVALID',
    };
  }
  return {
    status: value.status,
    errorCode: resultErrorCode(value.status, value.errorCode),
  };
}

function validateService(service) {
  if (
    !service
    || typeof service.publishScheduleCatalog !== 'function'
    || typeof service.snapshot !== 'function'
  ) {
    throw new Error('Scheduling platform worker requires scheduling service');
  }
}

function validateRuntime(runtimeService) {
  if (!runtimeService) {
    throw new Error('Scheduler runtime mode requires runtime service');
  }
  for (const method of RUNTIME_METHODS) {
    if (typeof runtimeService[method] !== 'function') {
      throw new Error(`Scheduler runtime service requires ${method}`);
    }
  }
}

function validateExecutors(executors, catalog) {
  if (
    executors === null
    || typeof executors !== 'object'
    || Array.isArray(executors)
  ) {
    throw new Error('Scheduler executor registry invalid');
  }
  const taskById = new Map(catalog.tasks.map((task) => [task.taskId, task]));
  const checked = Object.create(null);
  for (const [taskId, executor] of Object.entries(executors)) {
    const task = taskById.get(taskId);
    if (
      !task
      || task.state !== 'enabled'
      || task.internalOnly !== true
      || task.externalWriteAllowed !== false
    ) {
      throw new Error(`Scheduler executor task not allowed: ${taskId}`);
    }
    if (typeof executor !== 'function') {
      throw new Error(`Scheduler executor invalid: ${taskId}`);
    }
    checked[taskId] = executor;
  }
  return Object.freeze(checked);
}

function countOf(value, key, fallbackKey = null) {
  const selected = value?.[key] ?? (
    fallbackKey === null ? undefined : value?.[fallbackKey]
  );
  return Number.isSafeInteger(selected) && selected >= 0 ? selected : 0;
}

export class SchedulingPlatformWorker {
  constructor({
    service,
    runtimeService = null,
    executors = null,
    owner = null,
    concurrency = MAX_SCHEDULER_CONCURRENCY,
    heartbeatIntervalMs = null,
    runTimeoutMs = null,
    signal = null,
  } = {}) {
    validateService(service);
    this.service = service;
    this.runtimeMode = runtimeService !== null;
    this.runtimeService = runtimeService;
    this.executorTaskIds = Object.freeze([]);
    this.executors = Object.freeze(Object.create(null));
    this.owner = null;
    this.concurrency = checkedInteger(
      concurrency,
      'Scheduler worker concurrency',
      MAX_SCHEDULER_CONCURRENCY,
    );
    this.heartbeatIntervalMs = heartbeatIntervalMs === null
      ? null
      : checkedInteger(
        heartbeatIntervalMs,
        'Scheduler heartbeat interval',
        Number.MAX_SAFE_INTEGER,
      );
    this.runTimeoutMs = runTimeoutMs === null
      ? null
      : checkedInteger(
        runTimeoutMs,
        'Scheduler run timeout',
        Number.MAX_SAFE_INTEGER,
      );
    this.signal = checkedSignal(signal);
    if (this.runtimeMode) {
      validateRuntime(runtimeService);
      this.executors = validateExecutors(
        executors ?? {},
        SCHEDULE_TASK_CATALOG,
      );
      this.executorTaskIds = Object.freeze(
        Object.keys(this.executors).sort(),
      );
      this.owner = checkedOwner(
        owner ?? `scheduler-worker:${process.pid}:${crypto.randomUUID()}`,
      );
    } else if (executors !== null || owner !== null) {
      throw new Error(
        'Scheduler executor settings require runtime service',
      );
    }
  }

  async runOnce({ signal = this.signal } = {}) {
    const runSignal = checkedSignal(signal);
    const release = await this.service.publishScheduleCatalog(
      SCHEDULE_TASK_CATALOG,
    );
    const catalog = {
      ...release,
      ...scheduleCatalogSummary(SCHEDULE_TASK_CATALOG),
    };
    if (!this.runtimeMode) {
      return {
        schemaVersion: 'scheduling-platform-worker-result.v1',
        catalog,
        externalWrites: 0,
      };
    }

    validateScheduleCatalog(SCHEDULE_TASK_CATALOG);
    const synchronized = await this.runtimeService.syncTaskSchedules({
      catalog: SCHEDULE_TASK_CATALOG,
    });
    const recovered = await this.runtimeService.recoverExpiredLeases();
    const overlaps = await this.runtimeService.recordOverlaps();
    const unavailable = await this.runtimeService.markExecutorUnavailable({
      taskIds: [...this.executorTaskIds],
      catalog: SCHEDULE_TASK_CATALOG,
    });

    const claims = [];
    try {
      while (
        this.executorTaskIds.length > 0
        && claims.length < this.concurrency
      ) {
        const claim = await this.runtimeService.claimNextDueTask({
          catalog: SCHEDULE_TASK_CATALOG,
          owner: this.owner,
          executorTaskIds: [...this.executorTaskIds],
        });
        if (claim === null) break;
        claims.push(claim);
      }
    } catch (error) {
      await Promise.allSettled(
        claims.map((claim) => this.closeUnstartedClaim(claim)),
      );
      throw error;
    }

    const executions = await Promise.all(
      claims.map((claim) => this.executeClaim(claim, runSignal)),
    );
    const persistenceFailures = executions.filter(
      (execution) => execution.persistenceError !== null,
    );
    if (persistenceFailures.length > 0) {
      const error = new Error(
        `Scheduler lease completion persistence failed: ${persistenceFailures
          .map((failure) => failure.persistenceError)
          .join(',')}`,
      );
      error.code = 'SCHEDULER_LEASE_FINISH_FAILED';
      throw error;
    }

    return {
      schemaVersion: 'scheduling-platform-worker-result.v1',
      mode: 'runtime',
      catalog,
      runtime: {
        owner: this.owner,
        concurrency: this.concurrency,
        synchronized: {
          inserted: countOf(synchronized, 'inserted'),
          updated: countOf(synchronized, 'updated'),
          unchanged: countOf(synchronized, 'unchanged'),
        },
        recovered: countOf(recovered, 'recovered'),
        skippedOverlap: countOf(overlaps, 'skippedOverlap'),
        executorUnavailable: countOf(
          unavailable,
          'marked',
          'markedCount',
        ),
        claimed: claims.length,
        executions: executions.map(({ persistenceError, ...execution }) => (
          execution
        )),
      },
      externalWrites: 0,
    };
  }

  async closeUnstartedClaim(claim) {
    const run = claim?.run;
    if (!run || typeof run !== 'object') return;
    try {
      await this.runtimeService.finishLease({
        taskId: run.taskId,
        leaseToken: run.leaseToken,
        runId: run.runId,
        status: 'outcome_unknown',
        errorCode: 'SCHEDULER_DISPATCH_INTERRUPTED',
        catalog: SCHEDULE_TASK_CATALOG,
      });
    } catch {
      // The expired-lease recovery path remains the durable fallback.
    }
  }

  async executeClaim(claim, workerSignal) {
    const run = claim?.run;
    if (
      !run
      || typeof run.taskId !== 'string'
      || typeof run.runId !== 'string'
      || typeof run.leaseToken !== 'string'
    ) {
      throw new Error('Scheduler claimed task invalid');
    }
    const executor = this.executors[run.taskId];
    if (typeof executor !== 'function') {
      return {
        taskId: run.taskId,
        runId: run.runId,
        status: 'outcome_unknown',
        errorCode: 'EXECUTOR_NOT_ALLOWED',
        heartbeatRenewals: 0,
        persistenceError: 'EXECUTOR_NOT_ALLOWED',
      };
    }

    const started = new Date(run.startedAt).getTime();
    const expires = new Date(run.leaseExpiresAt).getTime();
    const leaseMs = expires - started;
    if (!Number.isFinite(leaseMs) || leaseMs < 3) {
      return this.finishOutcome(run, {
        status: 'outcome_unknown',
        errorCode: 'SCHEDULER_LEASE_INVALID',
        heartbeatRenewals: 0,
      });
    }

    const heartbeatMs = Math.min(
      this.heartbeatIntervalMs ?? Math.floor(leaseMs / 3),
      Math.floor(leaseMs / 3),
    );
    const timeoutMs = this.runTimeoutMs === null
      ? null
      : Math.min(
        this.runTimeoutMs,
        Math.max(1, leaseMs - Math.max(1, heartbeatMs)),
      );
    const controller = new AbortController();
    let abortCode = null;
    let stopped = false;
    let heartbeatRenewals = 0;
    let heartbeatTimer = null;
    let heartbeatInFlight = null;
    let timeoutTimer = null;
    let externalAbort = null;

    const abortExecution = (code) => {
      if (!controller.signal.aborted) {
        abortCode = code;
        controller.abort();
      }
    };
    const aborted = new Promise((resolve) => {
      controller.signal.addEventListener('abort', () => {
        resolve({
          status: 'outcome_unknown',
          errorCode: abortCode ?? 'EXECUTOR_OUTCOME_UNKNOWN',
        });
      }, { once: true });
    });

    if (workerSignal?.aborted) {
      abortExecution('WORKER_ABORTED');
    } else if (workerSignal) {
      externalAbort = () => abortExecution('WORKER_ABORTED');
      workerSignal.addEventListener('abort', externalAbort, { once: true });
    }

    const scheduleHeartbeat = () => {
      if (stopped || controller.signal.aborted) return;
      heartbeatTimer = setTimeout(async () => {
        if (stopped) return;
        heartbeatInFlight = this.runtimeService.renewLease({
          taskId: run.taskId,
          leaseToken: run.leaseToken,
        });
        try {
          const renewed = await heartbeatInFlight;
          if (stopped) return;
          if (renewed?.renewed !== true) {
            abortExecution('SCHEDULER_LEASE_LOST');
            return;
          }
          heartbeatRenewals += 1;
          scheduleHeartbeat();
        } catch {
          if (!stopped) abortExecution('SCHEDULER_LEASE_RENEW_FAILED');
        } finally {
          heartbeatInFlight = null;
        }
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    };

    let result;
    if (!controller.signal.aborted) {
      scheduleHeartbeat();
      const execution = Promise.resolve()
        .then(() => executor({
          taskId: run.taskId,
          runId: run.runId,
          attempt: run.attempt,
          signal: controller.signal,
          timeoutMs,
        }))
        .then(normalizedExecutorResult, () => ({
          status: 'outcome_unknown',
          errorCode: 'EXECUTOR_OUTCOME_UNCERTAIN',
        }));
      if (timeoutMs === null) {
        result = await Promise.race([execution, aborted]);
      } else {
        const timeout = new Promise((resolve) => {
          timeoutTimer = setTimeout(() => {
            abortExecution('EXECUTOR_TIMEOUT');
            resolve({
              status: 'outcome_unknown',
              errorCode: 'EXECUTOR_TIMEOUT',
            });
          }, timeoutMs);
          timeoutTimer.unref?.();
        });
        result = await Promise.race([execution, aborted, timeout]);
      }
    } else {
      result = {
        status: 'outcome_unknown',
        errorCode: abortCode ?? 'WORKER_ABORTED',
      };
    }

    stopped = true;
    if (heartbeatTimer !== null) clearTimeout(heartbeatTimer);
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (externalAbort !== null) {
      workerSignal.removeEventListener('abort', externalAbort);
    }
    if (heartbeatInFlight) {
      try {
        await heartbeatInFlight;
      } catch {
        // The abort code already records lease renewal uncertainty.
      }
    }
    if (controller.signal.aborted) {
      result = {
        status: 'outcome_unknown',
        errorCode: abortCode ?? 'EXECUTOR_OUTCOME_UNKNOWN',
      };
    }
    return this.finishOutcome(run, { ...result, heartbeatRenewals });
  }

  async finishOutcome(run, outcome) {
    let persistenceError = null;
    try {
      await this.runtimeService.finishLease({
        taskId: run.taskId,
        leaseToken: run.leaseToken,
        runId: run.runId,
        status: outcome.status,
        errorCode: outcome.errorCode,
        catalog: SCHEDULE_TASK_CATALOG,
      });
    } catch (error) {
      persistenceError = errorCode(error, 'SCHEDULER_LEASE_FINISH_FAILED');
    }
    return {
      taskId: run.taskId,
      runId: run.runId,
      attempt: run.attempt,
      status: outcome.status,
      errorCode: outcome.errorCode,
      heartbeatRenewals: outcome.heartbeatRenewals ?? 0,
      persistenceError,
    };
  }
}
