import crypto from 'node:crypto';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  SOURCE_CONNECTOR_CATALOG,
  catalogSummary,
  requireReadCapability,
  validateConnectorCatalog,
} from './catalog.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const SCOPE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,119}$/;
const RUN_STATUSES = new Set([
  'succeeded',
  'partial',
  'failed',
  'permission_required',
  'blocked',
]);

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
    connectorId: row.connector_id,
    connectorVersion: row.connector_version,
    capabilityId: row.capability_id,
    dataset: row.dataset,
    scopeRef: row.scope_ref,
    status: row.status,
    pages: Number(row.pages),
    records: Number(row.records),
    responseBytes: Number(row.response_bytes),
    checkpointSha256: row.checkpoint_sha256 ?? null,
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

export class SourcePlatformService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    now = () => new Date(),
  }) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
      throw new Error('Source platform service requires PostgreSQL pool');
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Source platform service dependency invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
  }

  async publishConnectorCatalog(catalog = SOURCE_CONNECTOR_CATALOG) {
    validateConnectorCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const summary = catalogSummary(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_sha256, active
           FROM source_platform.connector_catalog_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error('Connector catalog version content changed');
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
        `UPDATE source_platform.connector_catalog_release
            SET active = false, superseded_at = now()
          WHERE active = true`,
      );
      const releaseId = this.id();
      await client.query(
        `INSERT INTO source_platform.connector_catalog_release (
             release_id, catalog_version, catalog_sha256,
             connector_count, capability_count,
             enabled_read_capabilities, blocked_read_capabilities,
             controlled_write_capabilities, disabled_capabilities,
             catalog, active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, true)`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          summary.connectorCount,
          summary.capabilityCount,
          summary.enabledReadCapabilities,
          summary.blockedReadCapabilities,
          summary.controlledWriteCapabilities,
          summary.disabledCapabilities,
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

  async startReadRun({
    capabilityId,
    scopeRef,
    catalog = SOURCE_CONNECTOR_CATALOG,
    startedAt = this.now(),
  }) {
    const { connector, capability } = requireReadCapability(
      capabilityId,
      catalog,
    );
    if (typeof scopeRef !== 'string' || !SCOPE_REF.test(scopeRef)) {
      throw new Error('Connector run scope reference invalid');
    }
    const runId = this.id();
    const inserted = (await this.pool.query(
      `INSERT INTO source_platform.connector_run (
           run_id, connector_id, connector_version, capability_id,
           dataset, scope_ref, status, started_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)
       RETURNING run_id, connector_id, connector_version, capability_id,
                 dataset, scope_ref, status, pages, records, response_bytes,
                 checkpoint_sha256, error_code, external_writes,
                 started_at, finished_at`,
      [
        runId,
        connector.id,
        catalog.catalogVersion,
        capability.id,
        capability.dataset,
        scopeRef,
        checkedTimestamp(startedAt, 'Connector run start time'),
      ],
    )).rows[0];
    return runRecord(inserted);
  }

  async finishReadRun({
    runId,
    status,
    pages = 0,
    records = 0,
    responseBytes = 0,
    checkpointSha256 = null,
    errorCode = null,
    finishedAt = this.now(),
  }) {
    const id = requireUuid(runId, 'Connector run id');
    if (!RUN_STATUSES.has(status)) {
      throw new Error('Connector run terminal status invalid');
    }
    if (
      checkpointSha256 !== null
      && (typeof checkpointSha256 !== 'string' || !SHA256.test(checkpointSha256))
    ) {
      throw new Error('Connector run checkpoint hash invalid');
    }
    if (
      errorCode !== null
      && (typeof errorCode !== 'string' || !ERROR_CODE.test(errorCode))
    ) {
      throw new Error('Connector run error code invalid');
    }
    if ((status === 'succeeded' && errorCode !== null)
        || (status !== 'succeeded' && errorCode === null)) {
      throw new Error('Connector run status and error code conflict');
    }
    const updated = (await this.pool.query(
      `UPDATE source_platform.connector_run
          SET status = $2,
              pages = $3,
              records = $4,
              response_bytes = $5,
              checkpoint_sha256 = $6,
              error_code = $7,
              finished_at = $8
        WHERE run_id = $1
          AND status = 'running'
        RETURNING run_id, connector_id, connector_version, capability_id,
                  dataset, scope_ref, status, pages, records, response_bytes,
                  checkpoint_sha256, error_code, external_writes,
                  started_at, finished_at`,
      [
        id,
        status,
        checkedMetric(pages, 'Connector run pages'),
        checkedMetric(records, 'Connector run records'),
        checkedMetric(responseBytes, 'Connector run response bytes'),
        checkpointSha256,
        errorCode,
        checkedTimestamp(finishedAt, 'Connector run finish time'),
      ],
    )).rows[0];
    if (!updated) throw new Error('Running connector run not found');
    return runRecord(updated);
  }

  async listRuns({ capabilityId = null, limit = 50 } = {}) {
    if (
      capabilityId !== null
      && (typeof capabilityId !== 'string'
        || !/^[a-z][a-z0-9_.-]{1,119}$/.test(capabilityId))
    ) {
      throw new Error('Connector run capability filter invalid');
    }
    const checkedLimit = Number(limit);
    if (!Number.isSafeInteger(checkedLimit) || checkedLimit < 1 || checkedLimit > 500) {
      throw new Error('Connector run limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT run_id, connector_id, connector_version, capability_id,
              dataset, scope_ref, status, pages, records, response_bytes,
              checkpoint_sha256, error_code, external_writes,
              started_at, finished_at
         FROM source_platform.connector_run
        WHERE ($1::text IS NULL OR capability_id = $1)
        ORDER BY started_at DESC, run_id
        LIMIT $2`,
      [capabilityId, checkedLimit],
    )).rows;
    return rows.map(runRecord);
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT catalog_version
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_version,
          (SELECT catalog_sha256
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_sha256,
          (SELECT connector_count
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS connector_count,
          (SELECT capability_count
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS capability_count,
          (SELECT enabled_read_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS enabled_read_capabilities,
          (SELECT blocked_read_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS blocked_read_capabilities,
          (SELECT controlled_write_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS controlled_write_capabilities,
          (SELECT disabled_capabilities
             FROM source_platform.connector_catalog_release
            WHERE active = true
            LIMIT 1) AS disabled_capabilities,
          (SELECT count(*)
             FROM source_platform.connector_catalog_release
            WHERE active = true) AS active_catalog_releases,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE status = 'running') AS running_runs,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE status IN ('partial', 'failed', 'permission_required', 'blocked')
              AND started_at > now() - interval '24 hours') AS failed_runs_24h,
          (SELECT count(*)
             FROM source_platform.connector_run
            WHERE external_writes <> 0) AS external_write_runs`,
    )).rows[0];
    return {
      activeCatalogVersion: row.active_catalog_version ?? null,
      activeCatalogSha256: row.active_catalog_sha256 ?? null,
      connectorCount: Number(row.connector_count ?? 0),
      capabilityCount: Number(row.capability_count ?? 0),
      enabledReadCapabilities: Number(row.enabled_read_capabilities ?? 0),
      blockedReadCapabilities: Number(row.blocked_read_capabilities ?? 0),
      controlledWriteCapabilities: Number(row.controlled_write_capabilities ?? 0),
      disabledCapabilities: Number(row.disabled_capabilities ?? 0),
      activeCatalogReleases: Number(row.active_catalog_releases ?? 0),
      runningRuns: Number(row.running_runs ?? 0),
      failedRuns24h: Number(row.failed_runs_24h ?? 0),
      externalWriteRuns: Number(row.external_write_runs ?? 0),
    };
  }

  async verify() {
    const guards = [
      'source_platform_connector_catalog_guard',
      'source_platform_connector_run_guard',
    ];
    const row = (await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'source_platform_001_foundation'
          ) AS migration_present,
          (SELECT count(*)::int
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'source_platform'
              AND t.tgname = ANY($1::text[])
              AND t.tgisinternal = false
              AND t.tgenabled <> 'D') AS enabled_guards,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'source_platform'
               AND c.relname = 'connector_run'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%external_writes = 0%'
          ) AS zero_write_constraint_present`,
      [guards],
    )).rows[0];
    const snapshot = await this.snapshot();
    const checks = {
      migrationPresent: row.migration_present === true,
      immutableCatalogGuardPresent: Number(row.enabled_guards) >= 1,
      immutableRunGuardPresent: Number(row.enabled_guards) >= 2,
      zeroExternalWriteConstraintPresent:
        row.zero_write_constraint_present === true,
      singleActiveCatalog: snapshot.activeCatalogReleases === 1,
      noExternalWriteRuns: snapshot.externalWriteRuns === 0,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      schemaVersion: 'source-platform-verification.v1',
      checks,
      snapshot,
    };
  }
}
