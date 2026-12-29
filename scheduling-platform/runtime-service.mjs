import crypto from 'node:crypto';
import {
  SCHEDULE_TASK_CATALOG,
  validateScheduleCatalog,
} from './catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const SKIP_REASON = /^[A-Z][A-Z0-9_.:-]{2,159}$/;
const LEASE_TERMINAL = new Set([
  'succeeded',
  'partial',
  'failed',
  'blocked',
  'outcome_unknown',
]);

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireOwner(value) {
  if (typeof value !== 'string' || !OWNER.test(value)) {
    throw new Error('Scheduler lease owner invalid');
  }
  return value;
}

function checkedTimestamp(value, label) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${label} invalid`);
  }
  return parsed.toISOString();
}

function storedTimestamp(value) {
  return value === null || value === undefined
    ? null
    : new Date(value).toISOString();
}

function checkedErrorCode(value, required) {
  if (value === null || value === undefined) {
    if (required) throw new Error('Scheduler task error code required');
    return null;
  }
  if (typeof value !== 'string' || !ERROR_CODE.test(value)) {
    throw new Error('Scheduler task error code invalid');
  }
  return value;
}

function checkedSkipReason(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !SKIP_REASON.test(value)) {
    throw new Error('Scheduler skip reason invalid');
  }
  return value;
}

function scheduleRun(row) {
  return {
    taskId: row.task_id,
    catalogVersion: row.catalog_version,
    connectorId: row.connector_id,
    capabilityId: row.capability_id,
    dataset: row.dataset,
    catalogState: row.catalog_state,
    runtimeState: row.runtime_state,
    intervalMinutes: Number(row.interval_minutes),
    leaseSeconds: Number(row.lease_seconds),
    maximumAttempts: Number(row.maximum_attempts),
    backoffBaseSeconds: Number(row.backoff_base_seconds),
    backoffMaximumSeconds: Number(row.backoff_maximum_seconds),
    nextDueAt: storedTimestamp(row.next_due_at),
    lastDueAt: storedTimestamp(row.last_due_at),
    attempt: Number(row.attempt),
    leaseToken: row.lease_token ?? null,
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: storedTimestamp(row.lease_expires_at),
    lastHeartbeatAt: storedTimestamp(row.last_heartbeat_at),
    activeRunId: row.active_run_id ?? null,
    lastStatus: row.last_status ?? null,
    lastErrorCode: row.last_error_code ?? null,
    skipReason: row.skip_reason ?? null,
    lastStartedAt: storedTimestamp(row.last_started_at),
    lastFinishedAt: storedTimestamp(row.last_finished_at),
    lastSuccessAt: storedTimestamp(row.last_success_at),
    lastSuccessRunId: row.last_success_run_id ?? null,
    lastRunId: row.last_run_id ?? null,
  };
}

function claimedTask(run) {
  return {
    taskId: run.task_id,
    connectorId: run.connector_id,
    capabilityId: run.capability_id,
    dataset: run.dataset,
    triggerKind: run.trigger_kind,
    status: run.status,
    attempt: Number(run.attempt),
    runId: String(run.run_id),
    leaseToken: String(run.lease_token),
    leaseOwner: run.lease_owner,
    leaseExpiresAt: storedTimestamp(run.lease_expires_at),
    startedAt: storedTimestamp(run.started_at),
  };
}

async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original operation error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export function retryDelaySeconds(attempt, task) {
  if (
    !Number.isSafeInteger(attempt)
    || attempt < 1
    || attempt >= task.retry.maximumAttempts
  ) {
    return null;
  }
  return Math.min(
    task.retry.maximumSeconds,
    task.retry.baseSeconds * (2 ** (attempt - 1)),
  );
}

export function nextAlignedDueAt({
  scheduledDueAt,
  intervalMinutes,
  now,
}) {
  const intervalMs = intervalMinutes * 60_000;
  const scheduled = new Date(scheduledDueAt).getTime();
  const current = new Date(now).getTime();
  if (
    !Number.isFinite(intervalMs)
    || intervalMs < 300_000
    || !Number.isFinite(scheduled)
    || !Number.isFinite(current)
  ) {
    throw new Error('Scheduler due calculation invalid');
  }
  let next = scheduled + intervalMs;
  if (next <= current) {
    next += Math.ceil((current - next + 1) / intervalMs) * intervalMs;
  }
  return new Date(next).toISOString();
}

export function evaluateDependencies({
  task,
  dependencies,
  now,
}) {
  if (task.dependsOn.length === 0) {
    return { ready: true, state: 'ready', reason: null };
  }
  const byId = new Map(
    dependencies.map((dependency) => [dependency.taskId, dependency]),
  );
  for (const dependencyId of task.dependsOn) {
    const dependency = byId.get(dependencyId);
    if (!dependency || dependency.catalogState !== 'enabled') {
      return {
        ready: false,
        state: 'blocked',
        reason: `DEPENDENCY_UNAVAILABLE:${dependencyId.toUpperCase()}`,
      };
    }
    if (
      dependency.runtimeState === 'blocked'
      || dependency.runtimeState === 'outcome_unknown'
    ) {
      return {
        ready: false,
        state: 'blocked',
        reason: `DEPENDENCY_BLOCKED:${dependencyId.toUpperCase()}`,
      };
    }
    if (
      dependency.runtimeState === 'running'
      || (
        dependency.nextDueAt !== null
        && new Date(dependency.nextDueAt).getTime() <= new Date(now).getTime()
      )
      || dependency.lastDueAt === null
      || dependency.lastSuccessAt === null
      || new Date(dependency.lastSuccessAt).getTime()
        < new Date(dependency.lastDueAt).getTime()
    ) {
      return {
        ready: false,
        state: 'waiting',
        reason: `DEPENDENCY_PENDING:${dependencyId.toUpperCase()}`,
      };
    }
  }
  return { ready: true, state: 'ready', reason: null };
}

export class SchedulingPlatformRuntimeService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    now = () => new Date(),
  }) {
    if (
      !pool
      || typeof pool.query !== 'function'
      || typeof pool.connect !== 'function'
    ) {
      throw new Error(
        'Scheduling runtime service requires PostgreSQL pool',
      );
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Scheduling runtime service dependency invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
  }

  async syncTaskSchedules({
    catalog = SCHEDULE_TASK_CATALOG,
    at = this.now(),
  } = {}) {
    validateScheduleCatalog(catalog);
    const timestamp = checkedTimestamp(at, 'Scheduler sync time');
    return transaction(this.pool, async (client) => {
      const release = (await client.query(
        `SELECT release_id
           FROM scheduling_platform.task_catalog_release
          WHERE catalog_version = $1
            AND active = true
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (!release) {
        throw new Error('Active schedule catalog release not found');
      }
      const counts = { inserted: 0, updated: 0, unchanged: 0 };
      for (const task of catalog.tasks) {
        const existing = (await client.query(
          `SELECT task_id, catalog_version, catalog_state,
                  runtime_state, lease_token
             FROM scheduling_platform.task_schedule
            WHERE task_id = $1
            FOR UPDATE`,
          [task.taskId],
        )).rows[0];
        const enabled = task.state === 'enabled';
        const disabledReason = enabled
          ? null
          : `CATALOG_${task.state.toUpperCase()}`;
        const initialSkipReason = enabled
          ? 'CATALOG_REENABLED_REQUIRES_REQUEUE'
          : disabledReason;
        if (!existing) {
          await client.query(
            `INSERT INTO scheduling_platform.task_schedule (
                 task_id, catalog_version, connector_id, capability_id,
                 dataset, catalog_state, runtime_state, interval_minutes,
                 lease_seconds, maximum_attempts, backoff_base_seconds,
                 backoff_maximum_seconds, next_due_at, skip_reason, updated_at
             )
             VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 $13, $14, $15
             )`,
            [
              task.taskId,
              catalog.catalogVersion,
              task.connectorId,
              task.capabilityId,
              task.dataset,
              task.state,
              'blocked',
              task.schedule.intervalMinutes,
              task.schedule.leaseSeconds,
              task.retry.maximumAttempts,
              task.retry.baseSeconds,
              task.retry.maximumSeconds,
              null,
              initialSkipReason,
              timestamp,
            ],
          );
          counts.inserted += 1;
          continue;
        }
        const same = existing.catalog_version === catalog.catalogVersion
          && existing.catalog_state === task.state
          && (enabled || existing.runtime_state === 'blocked');
        if (same) {
          counts.unchanged += 1;
          continue;
        }
        if (existing.lease_token !== null) {
          counts.unchanged += 1;
          continue;
        }
        const wasEnabled = existing.catalog_state === 'enabled';
        const resetRuntime = !enabled || !wasEnabled;
        const nextSkipReason = !enabled
          ? disabledReason
          : wasEnabled
            ? existing.skip_reason ?? null
            : 'CATALOG_REENABLED_REQUIRES_REQUEUE';
        const updated = await client.query(
          `UPDATE scheduling_platform.task_schedule
              SET catalog_version = $2,
                  catalog_state = $3,
                  interval_minutes = $4,
                  lease_seconds = $5,
                  maximum_attempts = $6,
                  backoff_base_seconds = $7,
                  backoff_maximum_seconds = $8,
                  runtime_state = CASE
                      WHEN $9 THEN 'blocked'
                      ELSE runtime_state
                  END,
                  next_due_at = CASE
                      WHEN $9 THEN NULL
                      ELSE next_due_at
                  END,
                  attempt = CASE
                      WHEN $9 THEN 0
                      ELSE attempt
                  END,
                  skip_reason = $10,
                  updated_at = $11
            WHERE task_id = $1
              AND lease_token IS NULL`,
          [
            task.taskId,
            catalog.catalogVersion,
            task.state,
            task.schedule.intervalMinutes,
            task.schedule.leaseSeconds,
            task.retry.maximumAttempts,
            task.retry.baseSeconds,
            task.retry.maximumSeconds,
            resetRuntime,
            nextSkipReason,
            timestamp,
          ],
        );
        if (updated.rowCount > 0) counts.updated += 1;
        else counts.unchanged += 1;
      }
      return {
        ...counts,
        catalogVersion: catalog.catalogVersion,
        releaseId: String(release.release_id),
        syncedAt: timestamp,
      };
    });
  }

  async recoverExpiredLeases({ at = this.now() } = {}) {
    const timestamp = checkedTimestamp(at, 'Scheduler recovery time');
    return transaction(this.pool, async (client) => {
      const expired = (await client.query(
        `SELECT task_id, active_run_id, lease_owner
           FROM scheduling_platform.task_schedule
          WHERE runtime_state = 'running'
            AND lease_expires_at <= $1
          ORDER BY lease_expires_at, task_id
          FOR UPDATE SKIP LOCKED`,
        [timestamp],
      )).rows;
      for (const row of expired) {
        const ended = (await client.query(
          `UPDATE scheduling_platform.task_run
              SET status = 'outcome_unknown',
                  error_code = 'SCHEDULER_LEASE_EXPIRED',
                  finished_at = $2
            WHERE run_id = $1
              AND status = 'running'
            RETURNING run_id`,
          [row.active_run_id, timestamp],
        )).rows[0];
        if (!ended) {
          throw new Error('Expired lease run is not active');
        }
        await client.query(
          `UPDATE scheduling_platform.task_schedule
              SET runtime_state = 'outcome_unknown',
                  next_due_at = NULL,
                  lease_token = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  last_heartbeat_at = NULL,
                  active_run_id = NULL,
                  last_status = 'outcome_unknown',
                  last_error_code = 'SCHEDULER_LEASE_EXPIRED',
                  skip_reason = 'OUTCOME_UNKNOWN_REQUIRES_REVIEW',
                  last_finished_at = $2,
                  last_run_id = $3::uuid,
                  updated_at = $2
            WHERE task_id = $1`,
          [row.task_id, timestamp, row.active_run_id],
        );
      }
      return {
        recovered: expired.length,
        taskIds: expired.map((row) => row.task_id),
      };
    });
  }

  async recordOverlaps({ at = this.now() } = {}) {
    const timestamp = checkedTimestamp(at, 'Scheduler overlap time');
    return transaction(this.pool, async (client) => {
      const due = (await client.query(
        `SELECT task_id, interval_minutes, next_due_at
           FROM scheduling_platform.task_schedule
          WHERE catalog_state = 'enabled'
            AND runtime_state = 'running'
            AND next_due_at <= $1
          ORDER BY next_due_at, task_id
          FOR UPDATE SKIP LOCKED`,
        [timestamp],
      )).rows;
      for (const row of due) {
        const runId = requireUuid(this.id(), 'Scheduler overlap run id');
        const scheduledDue = storedTimestamp(row.next_due_at);
        const nextDue = nextAlignedDueAt({
          scheduledDueAt: scheduledDue,
          intervalMinutes: Number(row.interval_minutes),
          now: timestamp,
        });
        await client.query(
          `INSERT INTO scheduling_platform.task_run (
               run_id, task_id, connector_id, capability_id, dataset,
               trigger_kind, status, attempt, error_code, external_writes,
               started_at, finished_at
           )
           SELECT $1, schedule.task_id, schedule.connector_id,
                  schedule.capability_id, schedule.dataset,
                  'scheduled', 'skipped_overlap', 1,
                  'SCHEDULER_OVERLAP_SKIPPED', 0, $2, $2
             FROM scheduling_platform.task_schedule schedule
            WHERE schedule.task_id = $3`,
          [runId, timestamp, row.task_id],
        );
        await client.query(
          `UPDATE scheduling_platform.task_schedule
              SET next_due_at = $2,
                  skip_reason = 'OVERLAP_SKIPPED',
                  updated_at = $3
            WHERE task_id = $1
              AND runtime_state = 'running'`,
          [row.task_id, nextDue, timestamp],
        );
      }
      return { skippedOverlap: due.length };
    });
  }

  async markExecutorUnavailable({
    taskIds,
    catalog = SCHEDULE_TASK_CATALOG,
    at = this.now(),
  } = {}) {
    validateScheduleCatalog(catalog);
    if (!Array.isArray(taskIds)) {
      throw new Error('Scheduler executor task list invalid');
    }
    const available = new Set(taskIds);
    const timestamp = checkedTimestamp(at, 'Scheduler executor marker time');
    const unavailable = catalog.tasks
      .filter((task) => task.state === 'enabled' && !available.has(task.taskId))
      .map((task) => task.taskId);
    if (unavailable.length === 0) return { marked: 0, taskIds: [] };
    await transaction(this.pool, async (client) => {
      for (const taskId of unavailable) {
        await client.query(
          `UPDATE scheduling_platform.task_schedule
              SET skip_reason = 'EXECUTOR_UNAVAILABLE',
                  updated_at = $2
            WHERE task_id = $1
              AND runtime_state IN ('scheduled', 'backoff')
              AND lease_token IS NULL`,
          [taskId, timestamp],
        );
      }
    });
    return { marked: unavailable.length, taskIds: unavailable };
  }

  async claimNextDueTask({
    catalog = SCHEDULE_TASK_CATALOG,
    owner,
    executorTaskIds,
    at = this.now(),
  }) {
    validateScheduleCatalog(catalog);
    const checkedOwner = requireOwner(owner);
    const timestamp = checkedTimestamp(at, 'Scheduler claim time');
    if (!Array.isArray(executorTaskIds)) {
      throw new Error('Scheduler executor allowlist invalid');
    }
    if (executorTaskIds.length === 0) return null;
    const taskById = new Map(catalog.tasks.map((task) => [task.taskId, task]));
    return transaction(this.pool, async (client) => {
      for (let scanned = 0; scanned < 100; scanned += 1) {
        const candidates = (await client.query(
          `SELECT task_id, catalog_version, connector_id, capability_id,
                dataset, catalog_state, runtime_state, interval_minutes,
                lease_seconds, maximum_attempts, backoff_base_seconds,
                backoff_maximum_seconds, next_due_at, last_due_at, attempt,
                lease_token, lease_owner, lease_expires_at,
                last_heartbeat_at, active_run_id, last_status,
                last_error_code, skip_reason, last_started_at,
                last_finished_at, last_success_at, last_success_run_id,
                last_run_id
           FROM scheduling_platform.task_schedule
          WHERE catalog_state = 'enabled'
            AND runtime_state IN ('scheduled', 'backoff')
            AND next_due_at <= $1
            AND lease_token IS NULL
            AND task_id = ANY($2::text[])
          ORDER BY next_due_at, task_id
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
          [timestamp, executorTaskIds],
        )).rows;
        if (candidates.length === 0) return null;
        const candidateRow = candidates[0];
        const candidate = scheduleRun(candidateRow);
        const task = taskById.get(candidate.taskId);
        if (!task || task.state !== 'enabled') continue;
        let dependencyRows = [];
        if (task.dependsOn.length > 0) {
          dependencyRows = (await client.query(
            `SELECT task_id, catalog_version, connector_id, capability_id,
                    dataset, catalog_state, runtime_state, interval_minutes,
                    lease_seconds, maximum_attempts, backoff_base_seconds,
                    backoff_maximum_seconds, next_due_at, last_due_at,
                    attempt, lease_token, lease_owner, lease_expires_at,
                    last_heartbeat_at, active_run_id, last_status,
                    last_error_code, skip_reason, last_started_at,
                    last_finished_at, last_success_at, last_success_run_id,
                    last_run_id
               FROM scheduling_platform.task_schedule
              WHERE task_id = ANY($1::text[])`,
            [task.dependsOn],
          )).rows.map(scheduleRun);
        }
        const dependency = evaluateDependencies({
          task,
          dependencies: dependencyRows,
          now: timestamp,
        });
        if (!dependency.ready) {
          await client.query(
            `UPDATE scheduling_platform.task_schedule
                SET runtime_state = CASE
                        WHEN $4 THEN 'blocked'
                        ELSE runtime_state
                    END,
                    next_due_at = CASE
                        WHEN $4 THEN NULL
                        ELSE next_due_at
                    END,
                    skip_reason = $2,
                    updated_at = $3
              WHERE task_id = $1
                AND lease_token IS NULL`,
            [
              candidate.taskId,
              dependency.reason,
              timestamp,
              dependency.state === 'blocked',
            ],
          );
          continue;
        }
        const attempt = candidate.attempt + 1;
        if (attempt > task.retry.maximumAttempts) {
          await client.query(
            `UPDATE scheduling_platform.task_schedule
                SET runtime_state = 'blocked',
                    next_due_at = NULL,
                    skip_reason = 'RETRY_EXHAUSTED',
                    updated_at = $2
              WHERE task_id = $1`,
            [candidate.taskId, timestamp],
          );
          continue;
        }
        const runId = requireUuid(this.id(), 'Scheduler run id');
        const leaseToken = requireUuid(this.id(), 'Scheduler lease token');
        const nextDue = nextAlignedDueAt({
          scheduledDueAt: candidate.nextDueAt,
          intervalMinutes: candidate.intervalMinutes,
          now: timestamp,
        });
        const leaseExpiresAt = new Date(
          new Date(timestamp).getTime() + candidate.leaseSeconds * 1000,
        ).toISOString();
        const run = (await client.query(
          `INSERT INTO scheduling_platform.task_run (
               run_id, task_id, connector_id, capability_id, dataset,
               trigger_kind, status, attempt, external_writes, started_at
           )
           VALUES ($1, $2, $3, $4, $5, 'scheduled', 'running', $6, 0, $7)
           RETURNING run_id, task_id, connector_id, capability_id, dataset,
                     trigger_kind, status, attempt, error_code,
                     external_writes, started_at, finished_at`,
          [
            runId,
            task.taskId,
            task.connectorId,
            task.capabilityId,
            task.dataset,
            attempt,
            timestamp,
          ],
        )).rows[0];
        const lease = (await client.query(
          `UPDATE scheduling_platform.task_schedule
              SET runtime_state = 'running',
                  next_due_at = $2,
                  last_due_at = $3,
                  attempt = $4,
                  lease_token = $5,
                  lease_owner = $6,
                  lease_expires_at = $7,
                  last_heartbeat_at = $8,
                  active_run_id = $9,
                  skip_reason = NULL,
                  last_started_at = $8,
                  updated_at = $8
            WHERE task_id = $1
              AND lease_token IS NULL
            RETURNING lease_expires_at`,
          [
            task.taskId,
            nextDue,
            candidate.nextDueAt,
            attempt,
            leaseToken,
            checkedOwner,
            leaseExpiresAt,
            timestamp,
            run.run_id,
          ],
        )).rows[0];
        if (!lease) throw new Error('Scheduler task lease claim lost');
        return {
          task,
          run: claimedTask({
            ...run,
            lease_token: leaseToken,
            lease_owner: checkedOwner,
            lease_expires_at: lease.lease_expires_at,
          }),
        };
      }
      return null;
    });
  }

  async renewLease({
    taskId,
    leaseToken,
    at = this.now(),
  }) {
    if (typeof taskId !== 'string' || taskId.length < 3) {
      throw new Error('Scheduler lease task id invalid');
    }
    requireUuid(leaseToken, 'Scheduler lease token');
    const timestamp = checkedTimestamp(at, 'Scheduler heartbeat time');
    const row = (await this.pool.query(
      `UPDATE scheduling_platform.task_schedule
          SET lease_expires_at =
                  $3::timestamptz + make_interval(secs => lease_seconds),
              last_heartbeat_at = $3,
              updated_at = $3
        WHERE task_id = $1
          AND lease_token = $2
          AND runtime_state = 'running'
          AND lease_expires_at > $3
        RETURNING lease_expires_at`,
      [taskId, leaseToken, timestamp],
    )).rows[0];
    return {
      renewed: Boolean(row),
      leaseExpiresAt: storedTimestamp(row?.lease_expires_at),
    };
  }

  async finishLease({
    taskId,
    leaseToken,
    runId,
    status,
    errorCode = null,
    at = this.now(),
    catalog = SCHEDULE_TASK_CATALOG,
  }) {
    if (typeof taskId !== 'string' || taskId.length < 3) {
      throw new Error('Scheduler lease task id invalid');
    }
    const token = requireUuid(leaseToken, 'Scheduler lease token');
    const checkedRunId = requireUuid(runId, 'Scheduler run id');
    if (!LEASE_TERMINAL.has(status)) {
      throw new Error('Scheduler lease terminal status invalid');
    }
    const checkedError = checkedErrorCode(
      errorCode,
      status !== 'succeeded',
    );
    if (status === 'succeeded' && checkedError !== null) {
      throw new Error('Scheduler terminal status and error conflict');
    }
    const task = catalog.tasks.find((item) => item.taskId === taskId);
    if (!task) throw new Error('Scheduler catalog task not found');
    const timestamp = checkedTimestamp(at, 'Scheduler finish time');
    return transaction(this.pool, async (client) => {
      const active = (await client.query(
        `SELECT task_id, interval_minutes, next_due_at, attempt,
                active_run_id, lease_expires_at, last_run_id
           FROM scheduling_platform.task_schedule
          WHERE task_id = $1
            AND lease_token = $2
            AND active_run_id = $3
            AND runtime_state = 'running'
            AND lease_expires_at > $4
          FOR UPDATE`,
        [taskId, token, checkedRunId, timestamp],
      )).rows[0];
      if (!active) throw new Error('Active scheduler lease not found');
      const finishedRun = (await client.query(
        `UPDATE scheduling_platform.task_run
            SET status = $2,
                error_code = $3,
                finished_at = $4
          WHERE run_id = $1
            AND status = 'running'
          RETURNING run_id, task_id, connector_id, capability_id, dataset,
                    trigger_kind, status, attempt, error_code,
                    external_writes, started_at, finished_at`,
        [checkedRunId, status, checkedError, timestamp],
      )).rows[0];
      if (!finishedRun) throw new Error('Running scheduler task not found');

      let runtimeState;
      let nextDue = storedTimestamp(active.next_due_at);
      let attempt = Number(finishedRun.attempt);
      let skipReason = null;
      let overlapRunId = null;
      if (status === 'succeeded') {
        runtimeState = 'scheduled';
        attempt = 0;
        if (
          nextDue !== null
          && new Date(nextDue).getTime() <= new Date(timestamp).getTime()
        ) {
          nextDue = nextAlignedDueAt({
            scheduledDueAt: nextDue,
            intervalMinutes: Number(active.interval_minutes),
            now: timestamp,
          });
          overlapRunId = requireUuid(
            this.id(),
            'Scheduler completed-overlap run id',
          );
          await client.query(
            `INSERT INTO scheduling_platform.task_run (
                 run_id, task_id, connector_id, capability_id, dataset,
                 trigger_kind, status, attempt, error_code, external_writes,
                 started_at, finished_at
             )
             SELECT $1, schedule.task_id, schedule.connector_id,
                    schedule.capability_id, schedule.dataset,
                    'scheduled', 'skipped_overlap', 1,
                    'SCHEDULER_MISSED_DUE_DURING_RUN', 0, $2, $2
               FROM scheduling_platform.task_schedule schedule
              WHERE schedule.task_id = $3`,
            [overlapRunId, timestamp, taskId],
          );
        }
      } else if (status === 'partial' || status === 'failed') {
        const delay = retryDelaySeconds(attempt, task);
        if (delay === null) {
          runtimeState = 'blocked';
          nextDue = null;
          skipReason = 'RETRY_EXHAUSTED';
        } else {
          runtimeState = 'backoff';
          if (
            nextDue !== null
            && new Date(nextDue).getTime() <= new Date(timestamp).getTime()
          ) {
            nextDue = nextAlignedDueAt({
              scheduledDueAt: nextDue,
              intervalMinutes: Number(active.interval_minutes),
              now: timestamp,
            });
          }
          const retryAt = new Date(
            new Date(timestamp).getTime() + delay * 1000,
          ).toISOString();
          nextDue = nextDue === null || retryAt < nextDue
            ? retryAt
            : nextDue;
        }
      } else if (status === 'outcome_unknown') {
        runtimeState = 'outcome_unknown';
        nextDue = null;
        skipReason = 'OUTCOME_UNKNOWN_REQUIRES_REVIEW';
      } else {
        runtimeState = 'blocked';
        nextDue = null;
        skipReason = 'EXECUTOR_BLOCKED';
      }
      await client.query(
        `UPDATE scheduling_platform.task_schedule
            SET runtime_state = $2,
                next_due_at = $3,
                attempt = $4,
                lease_token = NULL,
                lease_owner = NULL,
                lease_expires_at = NULL,
                last_heartbeat_at = NULL,
                active_run_id = NULL,
                last_status = $5,
                last_error_code = $6,
                skip_reason = $7,
                last_finished_at = $8,
                last_success_at = CASE
                    WHEN $5 = 'succeeded' THEN $8::timestamptz
                    ELSE last_success_at
                END,
                last_success_run_id = CASE
                    WHEN $5 = 'succeeded' THEN $9::uuid
                    ELSE last_success_run_id
                END,
                last_run_id = $9::uuid,
                updated_at = $8
          WHERE task_id = $1`,
        [
          taskId,
          runtimeState,
          nextDue,
          attempt,
          status,
          checkedError,
          skipReason,
          timestamp,
          checkedRunId,
        ],
      );
      return {
        ...claimedTask({
          ...finishedRun,
          lease_token: token,
          lease_owner: 'finished',
          lease_expires_at: null,
        }),
        runtimeState,
        nextDueAt: nextDue,
        skipReason,
        overlapRunId,
        finishedAt: timestamp,
      };
    });
  }

  async requeueTask({
    taskId,
    actorRef,
    actor,
    reason,
    reasonCode = reason,
    at = this.now(),
  }) {
    if (typeof taskId !== 'string' || taskId.length < 3) {
      throw new Error('Scheduler requeue task id invalid');
    }
    const checkedActor = requireOwner(actorRef ?? actor);
    const checkedReason = checkedErrorCode(reasonCode, true);
    const timestamp = checkedTimestamp(at, 'Scheduler requeue time');
    const eventId = requireUuid(this.id(), 'Scheduler requeue event id');
    return transaction(this.pool, async (client) => {
      const active = (await client.query(
        `SELECT task_id, catalog_state, runtime_state, lease_token,
                last_run_id, last_error_code
           FROM scheduling_platform.task_schedule
          WHERE task_id = $1
          FOR UPDATE`,
        [taskId],
      )).rows[0];
      if (
        !active
        || active.catalog_state !== 'enabled'
        || active.lease_token !== null
      ) {
        throw new Error('Blocked scheduler task not found');
      }
      if (active.runtime_state === 'outcome_unknown') {
        throw new Error(
          'Outcome unknown scheduler task requires verified recovery',
        );
      }
      if (active.runtime_state !== 'blocked') {
        throw new Error('Blocked scheduler task not found');
      }
      await client.query(
        `INSERT INTO scheduling_platform.task_schedule_event (
             event_id, task_id, event_type, actor_ref, reason_code,
             previous_state, previous_run_id, previous_error_code,
             scheduled_for, created_at
         )
         VALUES ($1, $2, 'manual_requeue', $3, $4, $5, $6, $7, $8, $8)`,
        [
          eventId,
          taskId,
          checkedActor,
          checkedReason,
          active.runtime_state,
          active.last_run_id,
          active.last_error_code,
          timestamp,
        ],
      );
      const row = (await client.query(
        `UPDATE scheduling_platform.task_schedule
            SET runtime_state = 'scheduled',
                next_due_at = $2,
                attempt = 0,
                last_status = NULL,
                last_error_code = NULL,
                skip_reason = $3,
                updated_at = $2
          WHERE task_id = $1
            AND runtime_state = 'blocked'
            AND lease_token IS NULL
          RETURNING task_id, runtime_state, next_due_at, skip_reason`,
        [taskId, timestamp, checkedReason],
      )).rows[0];
      if (!row) throw new Error('Blocked scheduler task update lost');
      return {
        eventId,
        actorRef: checkedActor,
        reasonCode: checkedReason,
        taskId: row.task_id,
        runtimeState: row.runtime_state,
        nextDueAt: storedTimestamp(row.next_due_at),
        skipReason: row.skip_reason,
      };
    });
  }

  async listSchedules({ taskId = null, limit = 100 } = {}) {
    if (
      taskId !== null
      && (typeof taskId !== 'string' || taskId.length < 3)
    ) {
      throw new Error('Scheduler schedule filter invalid');
    }
    const checkedLimit = Number(limit);
    if (
      !Number.isSafeInteger(checkedLimit)
      || checkedLimit < 1
      || checkedLimit > 500
    ) {
      throw new Error('Scheduler schedule limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT task_id, catalog_version, connector_id, capability_id,
              dataset, catalog_state, runtime_state, interval_minutes,
              lease_seconds, maximum_attempts, backoff_base_seconds,
              backoff_maximum_seconds, next_due_at, last_due_at, attempt,
              lease_token, lease_owner, lease_expires_at,
              last_heartbeat_at, active_run_id, last_status,
              last_error_code, skip_reason, last_started_at,
              last_finished_at, last_success_at, last_success_run_id,
              last_run_id
         FROM scheduling_platform.task_schedule
        WHERE ($1::text IS NULL OR task_id = $1)
        ORDER BY task_id
        LIMIT $2`,
      [taskId, checkedLimit],
    )).rows;
    return rows.map((row) => {
      const record = scheduleRun(row);
      return {
        ...record,
        leaseToken: undefined,
        activeRunId: record.runtimeState === 'running'
          ? record.activeRunId
          : null,
      };
    }).map(({ leaseToken, ...record }) => record);
  }

  async runtimeSnapshot() {
    const row = (await this.pool.query(
      `SELECT
          count(*)::int AS task_count,
          count(*) FILTER (WHERE runtime_state = 'scheduled')::int AS scheduled,
          count(*) FILTER (WHERE runtime_state = 'running')::int AS running,
          count(*) FILTER (WHERE runtime_state = 'backoff')::int AS backoff,
          count(*) FILTER (
              WHERE runtime_state = 'blocked'
                AND catalog_state <> 'planned'
          )::int AS blocked,
          count(*) FILTER (
              WHERE catalog_state = 'planned'
          )::int AS planned,
          count(*) FILTER (
              WHERE runtime_state = 'outcome_unknown'
          )::int AS outcome_unknown,
          count(*) FILTER (
              WHERE skip_reason = 'EXECUTOR_UNAVAILABLE'
                AND catalog_state = 'enabled'
          )::int AS executor_unavailable,
          count(*) FILTER (
              WHERE next_due_at IS NOT NULL
                AND next_due_at <= now()
                AND runtime_state IN ('scheduled', 'backoff')
          )::int AS due,
          count(*) FILTER (WHERE lease_token IS NOT NULL)::int AS leased
        FROM scheduling_platform.task_schedule`,
    )).rows[0];
    return {
      taskCount: Number(row.task_count),
      scheduled: Number(row.scheduled),
      running: Number(row.running),
      backoff: Number(row.backoff),
      blocked: Number(row.blocked),
      planned: Number(row.planned),
      outcomeUnknown: Number(row.outcome_unknown),
      executorUnavailable: Number(row.executor_unavailable),
      due: Number(row.due),
      leased: Number(row.leased),
    };
  }
}
