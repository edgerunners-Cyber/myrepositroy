import crypto from 'node:crypto';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  RUN_STATUSES,
  SCHEDULE_TASK_CATALOG,
  TRIGGER_KINDS,
  requireRunnableTask,
  scheduleCatalogSummary,
  validateScheduleCatalog,
} from './catalog.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedMetric(value, label) {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${label} invalid`);
  }
  return number;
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

function runRecord(row) {
  return {
    runId: String(row.run_id),
    taskId: row.task_id,
    connectorId: row.connector_id,
    capabilityId: row.capability_id,
    dataset: row.dataset,
    triggerKind: row.trigger_kind,
    status: row.status,
    attempt: Number(row.attempt),
    errorCode: row.error_code ?? null,
    externalWrites: Number(row.external_writes),
    startedAt: storedTimestamp(row.started_at),
    finishedAt: storedTimestamp(row.finished_at),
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

export class SchedulingPlatformService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    now = () => new Date(),
  }) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
      throw new Error('Scheduling platform service requires PostgreSQL pool');
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Scheduling platform service dependency invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
  }

  async publishScheduleCatalog(catalog = SCHEDULE_TASK_CATALOG) {
    validateScheduleCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const summary = scheduleCatalogSummary(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_sha256, active
           FROM scheduling_platform.task_catalog_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error('Schedule catalog version content changed');
        }
        return {
          releaseId: String(existing.release_id),
          catalogVersion: catalog.catalogVersion,
          catalogSha256,
          ...summary,
          created: false,
          active: existing.active === true,
        };
      }
      await client.query(
        `UPDATE scheduling_platform.task_catalog_release
            SET active = false, superseded_at = now()
          WHERE active = true`,
      );
      const releaseId = this.id();
      await client.query(
        `INSERT INTO scheduling_platform.task_catalog_release (
             release_id, catalog_version, catalog_sha256,
             task_count, enabled_task_count, blocked_task_count,
             planned_task_count, external_write_task_count,
             catalog, active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, true)`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          summary.taskCount,
          summary.enabledTaskCount,
          summary.blockedTaskCount,
          summary.plannedTaskCount,
          summary.externalWriteTaskCount,
          JSON.stringify(catalog),
        ],
      );
      return {
        releaseId,
        catalogVersion: catalog.catalogVersion,
        catalogSha256,
        ...summary,
        created: true,
        active: true,
      };
    });
  }

  async startTaskRun({
    taskId,
    triggerKind = 'scheduled',
    attempt = 1,
    catalog = SCHEDULE_TASK_CATALOG,
    startedAt = this.now(),
  }) {
    const task = requireRunnableTask(taskId, catalog);
    if (!TRIGGER_KINDS.has(triggerKind)) {
      throw new Error('Scheduled task trigger kind invalid');
    }
    if (
      !Number.isSafeInteger(attempt)
      || attempt < 1
      || attempt > task.retry.maximumAttempts
    ) {
      throw new Error('Scheduled task attempt invalid');
    }
    const runId = this.id();
    const inserted = (await this.pool.query(
      `INSERT INTO scheduling_platform.task_run (
           run_id, task_id, connector_id, capability_id, dataset,
           trigger_kind, status, attempt, external_writes, started_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, 0, $8)
       RETURNING run_id, task_id, connector_id, capability_id, dataset,
                 trigger_kind, status, attempt, error_code, external_writes,
                 started_at, finished_at`,
      [
        runId,
        task.taskId,
        task.connectorId,
        task.capabilityId,
        task.dataset,
        triggerKind,
        attempt,
        checkedTimestamp(startedAt, 'Scheduled task start time'),
      ],
    )).rows[0];
    return runRecord(inserted);
  }

  async finishTaskRun({
    runId,
    status,
    errorCode = null,
    finishedAt = this.now(),
  }) {
    const id = requireUuid(runId, 'Scheduled task run id');
    if (!RUN_STATUSES.has(status)) {
      throw new Error('Scheduled task terminal status invalid');
    }
    if (
      errorCode !== null
      && (typeof errorCode !== 'string' || !ERROR_CODE.test(errorCode))
    ) {
      throw new Error('Scheduled task error code invalid');
    }
    if ((status === 'succeeded' && errorCode !== null)
        || (status !== 'succeeded' && errorCode === null)) {
      throw new Error('Scheduled task status and error code conflict');
    }
    const updated = (await this.pool.query(
      `UPDATE scheduling_platform.task_run
          SET status = $2, error_code = $3, finished_at = $4
        WHERE run_id = $1
          AND status = 'running'
        RETURNING run_id, task_id, connector_id, capability_id, dataset,
                  trigger_kind, status, attempt, error_code, external_writes,
                  started_at, finished_at`,
      [
        id,
        status,
        errorCode,
        checkedTimestamp(finishedAt, 'Scheduled task finish time'),
      ],
    )).rows[0];
    if (!updated) throw new Error('Running scheduled task not found');
    return runRecord(updated);
  }

  async listRuns({ taskId = null, limit = 50 } = {}) {
    if (
      taskId !== null
      && (typeof taskId !== 'string'
        || !/^[a-z][a-z0-9_.-]{2,119}$/.test(taskId))
    ) {
      throw new Error('Scheduled task run filter invalid');
    }
    const checkedLimit = Number(limit);
    if (!Number.isSafeInteger(checkedLimit) || checkedLimit < 1 || checkedLimit > 500) {
      throw new Error('Scheduled task run limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT run_id, task_id, connector_id, capability_id, dataset,
              trigger_kind, status, attempt, error_code, external_writes,
              started_at, finished_at
         FROM scheduling_platform.task_run
        WHERE ($1::text IS NULL OR task_id = $1)
        ORDER BY started_at DESC, run_id
        LIMIT $2`,
      [taskId, checkedLimit],
    )).rows;
    return rows.map(runRecord);
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT catalog_version
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_version,
          (SELECT catalog_sha256
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_sha256,
          (SELECT task_count
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS task_count,
          (SELECT enabled_task_count
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS enabled_task_count,
          (SELECT blocked_task_count
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS blocked_task_count,
          (SELECT planned_task_count
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS planned_task_count,
          (SELECT external_write_task_count
             FROM scheduling_platform.task_catalog_release
            WHERE active = true
            LIMIT 1) AS external_write_task_count,
          (SELECT count(*)
             FROM scheduling_platform.task_catalog_release
            WHERE active = true) AS active_catalog_releases,
          (SELECT count(*)
             FROM scheduling_platform.task_run
            WHERE status = 'running') AS running_task_runs,
          (SELECT count(*)
             FROM scheduling_platform.task_run
            WHERE status IN (
                    'partial', 'failed', 'blocked', 'skipped_overlap',
                    'outcome_unknown'
                )
              AND started_at > now() - interval '24 hours') AS failed_task_runs_24h,
          (SELECT count(*)
             FROM scheduling_platform.task_run
            WHERE external_writes <> 0) AS external_write_task_runs`,
    )).rows[0];
    return {
      activeCatalogVersion: row.active_catalog_version ?? null,
      activeCatalogSha256: row.active_catalog_sha256 ?? null,
      taskCount: Number(row.task_count ?? 0),
      enabledTaskCount: Number(row.enabled_task_count ?? 0),
      blockedTaskCount: Number(row.blocked_task_count ?? 0),
      plannedTaskCount: Number(row.planned_task_count ?? 0),
      externalWriteTaskCount: Number(row.external_write_task_count ?? 0),
      activeCatalogReleases: Number(row.active_catalog_releases ?? 0),
      runningTaskRuns: Number(row.running_task_runs ?? 0),
      failedTaskRuns24h: Number(row.failed_task_runs_24h ?? 0),
      externalWriteTaskRuns: Number(row.external_write_task_runs ?? 0),
    };
  }

  async verify() {
    const row = (await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'scheduling_platform_001_foundation'
          ) AS migration_present,
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'scheduling_platform_002_runtime'
          ) AS runtime_migration_present,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_catalog_release'
               AND t.tgname = 'scheduling_task_catalog_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS catalog_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_run'
               AND t.tgname = 'scheduling_task_run_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS run_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_schedule'
               AND t.tgname = 'scheduling_task_schedule_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS schedule_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_schedule_event'
               AND t.tgname = 'scheduling_task_schedule_event_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS schedule_event_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_schedule'
               AND c.relkind = 'r'
          ) AS schedule_table_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_schedule'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%outcome_unknown%'
               AND pg_get_constraintdef(con.oid) LIKE '%runtime_state%'
          ) AS runtime_state_constraint_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_schedule'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%lease_token IS NOT NULL%'
          ) AS lease_constraint_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'scheduling_platform'
               AND c.relname = 'task_run'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%external_writes = 0%'
          ) AS zero_write_constraint_present`,
    )).rows[0];
    const snapshot = await this.snapshot();
    const checks = {
      migrationPresent: row.migration_present === true,
      runtimeMigrationPresent: row.runtime_migration_present === true,
      immutableCatalogGuardPresent: row.catalog_guard_present === true,
      immutableRunGuardPresent: row.run_guard_present === true,
      immutableScheduleGuardPresent: row.schedule_guard_present === true,
      appendOnlyScheduleEventGuardPresent:
        row.schedule_event_guard_present === true,
      scheduleTablePresent: row.schedule_table_present === true,
      runtimeStateConstraintPresent:
        row.runtime_state_constraint_present === true,
      leaseConstraintPresent: row.lease_constraint_present === true,
      zeroExternalWriteConstraintPresent:
        row.zero_write_constraint_present === true,
      singleActiveCatalog: snapshot.activeCatalogReleases === 1,
      noExternalWriteTasks: snapshot.externalWriteTaskCount === 0,
      noExternalWriteRuns: snapshot.externalWriteTaskRuns === 0,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      schemaVersion: 'scheduling-platform-verification.v1',
      checks,
      snapshot,
    };
  }
}
