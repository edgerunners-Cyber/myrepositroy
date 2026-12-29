import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  SOURCE_CONNECTOR_CATALOG,
  SOURCE_CONNECTOR_CATALOG_SHA256,
  catalogSummary,
  requireReadCapability,
  validateConnectorCatalog,
} from '../source-platform/catalog.mjs';
import { SourcePlatformService } from '../source-platform/service.mjs';
import { SourcePlatformWorker } from '../source-platform/worker.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';

function mutableCatalog() {
  return structuredClone(SOURCE_CONNECTOR_CATALOG);
}

function sourcePool() {
  const releases = [];
  const runs = [];
  const events = [];
  const statements = [];

  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    statements.push(query);
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      events.push(query);
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT release_id, catalog_sha256, active')
      && query.includes('FROM source_platform.connector_catalog_release')
    ) {
      const release = releases.find(
        (candidate) => candidate.catalogVersion === parameters[0],
      );
      return {
        rows: release
          ? [{
            release_id: release.releaseId,
            catalog_sha256: release.catalogSha256,
            active: release.active,
          }]
          : [],
      };
    }
    if (
      query.startsWith('UPDATE source_platform.connector_catalog_release')
      && query.includes('SET active = false')
    ) {
      for (const release of releases) {
        if (release.active) {
          release.active = false;
          release.supersededAt = FIXED_TIME;
        }
      }
      return { rows: [] };
    }
    if (query.startsWith('INSERT INTO source_platform.connector_catalog_release')) {
      releases.push({
        releaseId: parameters[0],
        catalogVersion: parameters[1],
        catalogSha256: parameters[2],
        connectorCount: parameters[3],
        capabilityCount: parameters[4],
        enabledReadCapabilities: parameters[5],
        blockedReadCapabilities: parameters[6],
        controlledWriteCapabilities: parameters[7],
        disabledCapabilities: parameters[8],
        catalog: JSON.parse(parameters[9]),
        active: true,
        supersededAt: null,
      });
      return { rows: [] };
    }
    if (query.startsWith('INSERT INTO source_platform.connector_run')) {
      const run = {
        run_id: parameters[0],
        connector_id: parameters[1],
        connector_version: parameters[2],
        capability_id: parameters[3],
        dataset: parameters[4],
        scope_ref: parameters[5],
        status: 'running',
        pages: 0,
        records: 0,
        response_bytes: 0,
        checkpoint_sha256: null,
        error_code: null,
        external_writes: 0,
        started_at: parameters[6],
        finished_at: null,
      };
      runs.push(run);
      return { rows: [run] };
    }
    if (
      query.startsWith('UPDATE source_platform.connector_run')
      && query.includes('SET status = $2')
    ) {
      const run = runs.find(
        (candidate) => candidate.run_id === parameters[0]
          && candidate.status === 'running',
      );
      if (!run) return { rows: [] };
      Object.assign(run, {
        status: parameters[1],
        pages: parameters[2],
        records: parameters[3],
        response_bytes: parameters[4],
        checkpoint_sha256: parameters[5],
        error_code: parameters[6],
        finished_at: parameters[7],
      });
      return { rows: [run] };
    }
    if (
      query.startsWith('SELECT run_id, connector_id, connector_version')
      && query.includes('FROM source_platform.connector_run')
    ) {
      const filtered = runs
        .filter((run) => parameters[0] === null
          || run.capability_id === parameters[0])
        .sort((left, right) => right.started_at.localeCompare(left.started_at))
        .slice(0, parameters[1]);
      return { rows: filtered };
    }
    if (
      query.startsWith('SELECT (SELECT catalog_version')
      && query.includes('AS active_catalog_version')
    ) {
      const active = releases.find((release) => release.active) ?? null;
      return {
        rows: [{
          active_catalog_version: active?.catalogVersion ?? null,
          active_catalog_sha256: active?.catalogSha256 ?? null,
          connector_count: active?.connectorCount ?? 0,
          capability_count: active?.capabilityCount ?? 0,
          enabled_read_capabilities: active?.enabledReadCapabilities ?? 0,
          blocked_read_capabilities: active?.blockedReadCapabilities ?? 0,
          controlled_write_capabilities: active?.controlledWriteCapabilities ?? 0,
          disabled_capabilities: active?.disabledCapabilities ?? 0,
          active_catalog_releases: releases.filter((release) => release.active).length,
          running_runs: runs.filter((run) => run.status === 'running').length,
          failed_runs_24h: runs.filter(
            (run) => ['partial', 'failed', 'permission_required', 'blocked']
              .includes(run.status),
          ).length,
          external_write_runs: runs.filter(
            (run) => run.external_writes !== 0,
          ).length,
        }],
      };
    }
    throw new Error(`Unexpected source-platform query: ${query}`);
  }

  const client = {
    release() {},
    async query(sql, parameters) {
      return handleQuery(sql, parameters);
    },
  };
  const pool = {
    async connect() {
      return client;
    },
    async query(sql, parameters) {
      return handleQuery(sql, parameters);
    },
  };
  return { pool, events, statements, releases, runs };
}

test('connector catalog is versioned, complete and excludes secret material', () => {
  assert.equal(validateConnectorCatalog(), SOURCE_CONNECTOR_CATALOG);
  assert.equal(
    SOURCE_CONNECTOR_CATALOG_SHA256,
    sha256Json(SOURCE_CONNECTOR_CATALOG),
  );
  assert.deepEqual(catalogSummary(), {
    connectorCount: 4,
    capabilityCount: 55,
    enabledReadCapabilities: 36,
    blockedReadCapabilities: 2,
    controlledWriteCapabilities: 12,
    disabledCapabilities: 3,
  });
  assert.equal(
    SOURCE_CONNECTOR_CATALOG.connectors.every(
      (connector) => connector.auth.secretMaterial === false
        && connector.auth.custody === 'hidden_vault',
    ),
    true,
  );
});

test('connector catalog rejects duplicates and credential fields', () => {
  const duplicateConnector = mutableCatalog();
  duplicateConnector.connectors.push(structuredClone(duplicateConnector.connectors[0]));
  assert.throws(
    () => validateConnectorCatalog(duplicateConnector),
    /duplicate connector/,
  );

  const duplicateCapability = mutableCatalog();
  duplicateCapability.connectors[0].capabilities.at(-1).id =
    duplicateCapability.connectors[0].capabilities[0].id;
  assert.throws(
    () => validateConnectorCatalog(duplicateCapability),
    /duplicate capability/,
  );

  const credentials = mutableCatalog();
  credentials.connectors[0].apiKey = 'not-allowed';
  assert.throws(
    () => validateConnectorCatalog(credentials),
    /credential field forbidden/,
  );

  const nestedCredentials = mutableCatalog();
  nestedCredentials.connectors[1].adapter.refreshToken = 'not-allowed';
  assert.throws(
    () => validateConnectorCatalog(nestedCredentials),
    /credential field forbidden/,
  );

  const derivedParent = mutableCatalog();
  const shop = derivedParent.connectors.find(
    (connector) => connector.id === 'tiktok-shop-sg',
  );
  const returns = shop.capabilities.find(
    (capability) => capability.id === 'shop.returns.read',
  );
  returns.derivedFromCapability = 'shop.compliance.read';
  assert.throws(
    () => validateConnectorCatalog(derivedParent),
    /derived capability parent invalid/,
  );
});

test('connector access boundaries cannot be weakened', () => {
  const readAttempt = mutableCatalog();
  readAttempt.connectors[0].capabilities[0].maximumExternalAttempts = 1;
  assert.throws(
    () => validateConnectorCatalog(readAttempt),
    /read capability shop\.products\.read invalid/,
  );

  const readOwner = mutableCatalog();
  readOwner.connectors[0].capabilities[0].executionOwner = 'tool_factory';
  assert.throws(
    () => validateConnectorCatalog(readOwner),
    /read capability shop\.products\.read invalid/,
  );

  const writeApproval = mutableCatalog();
  const campaignCreate = writeApproval.connectors[1].capabilities.find(
    (capability) => capability.id === 'ads.campaign.create',
  );
  campaignCreate.requiresApproval = false;
  assert.throws(
    () => validateConnectorCatalog(writeApproval),
    /controlled-write capability ads\.campaign\.create unsafe/,
  );

  assert.throws(
    () => requireReadCapability('ads.campaign.create'),
    /read capability unavailable/,
  );
  assert.throws(
    () => requireReadCapability('ads.marketing_api.read'),
    /read capability unavailable/,
  );
  assert.throws(
    () => requireReadCapability('wms.write'),
    /read capability unavailable/,
  );
  assert.equal(
    requireReadCapability('shop.orders.read').capability.dataset,
    'tiktok.shop.orders',
  );
});

test('source-platform migration enforces append-only ledgers and zero writes', async () => {
  const migrationPath = path.resolve(
    'source-platform',
    'migrations',
    '001_source_platform_foundation.sql',
  );
  const sql = await fs.readFile(migrationPath, 'utf8');
  assert.match(sql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/);
  assert.match(sql, /source connector catalog releases cannot be deleted/);
  assert.match(sql, /source connector run binding is immutable/);
  assert.match(sql, /finished source connector run is immutable/);
  assert.match(sql, /Versioned connector capabilities and read-only collection run ledger/);
});

test('source platform service publishes once and records read-only runs', async () => {
  const { pool, events, statements } = sourcePool();
  const ids = [
    '00000000-0000-4000-8000-000000000101',
    '00000000-0000-4000-8000-000000000102',
    '00000000-0000-4000-8000-000000000103',
  ];
  let idIndex = 0;
  const service = new SourcePlatformService({
    pool,
    id: () => {
      const id = ids[idIndex];
      idIndex += 1;
      return id;
    },
    now: () => new Date(FIXED_TIME),
  });

  const first = await service.publishConnectorCatalog();
  assert.equal(first.created, true);
  assert.equal(first.active, true);
  assert.equal(first.releaseId, ids[0]);
  assert.equal(first.catalogSha256, SOURCE_CONNECTOR_CATALOG_SHA256);
  assert.equal(first.connectorCount, 4);
  assert.equal(first.capabilityCount, 55);
  assert.deepEqual(events, ['BEGIN', 'COMMIT']);
  assert.equal(
    statements.some((sql) => sql.startsWith(
      'INSERT INTO source_platform.connector_catalog_release',
    )),
    true,
  );

  const second = await service.publishConnectorCatalog();
  assert.equal(second.created, false);
  assert.equal(second.releaseId, ids[0]);
  assert.equal(second.active, true);
  assert.equal(idIndex, 1);

  const run = await service.startReadRun({
    capabilityId: 'shop.orders.read',
    scopeRef: 'SG-8647084055408379024',
  });
  assert.equal(run.runId, ids[1]);
  assert.equal(run.connectorId, 'tiktok-shop-sg');
  assert.equal(run.capabilityId, 'shop.orders.read');
  assert.equal(run.dataset, 'tiktok.shop.orders');
  assert.equal(run.status, 'running');
  assert.equal(run.externalWrites, 0);

  const finished = await service.finishReadRun({
    runId: run.runId,
    status: 'succeeded',
    pages: 3,
    records: 125,
    responseBytes: 8192,
    checkpointSha256: 'a'.repeat(64),
  });
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.pages, 3);
  assert.equal(finished.records, 125);
  assert.equal(finished.responseBytes, 8192);
  assert.equal(finished.externalWrites, 0);
  assert.equal(finished.finishedAt, new Date(FIXED_TIME).toISOString());
  await assert.rejects(
    () => service.finishReadRun({
      runId: run.runId,
      status: 'failed',
      errorCode: 'SECOND_TRANSITION',
    }),
    /Running connector run not found/,
  );

  const failedRun = await service.startReadRun({
    capabilityId: 'shop.orders.read',
    scopeRef: 'SG-8647084055408379024',
  });
  await assert.rejects(
    () => service.finishReadRun({
      runId: failedRun.runId,
      status: 'failed',
      errorCode: null,
    }),
    /status and error code conflict/,
  );
  const blocked = await service.finishReadRun({
    runId: failedRun.runId,
    status: 'permission_required',
    errorCode: 'SHOP_SCOPE_MISSING',
  });
  assert.equal(blocked.status, 'permission_required');
  assert.equal(blocked.errorCode, 'SHOP_SCOPE_MISSING');

  const listed = await service.listRuns({ capabilityId: 'shop.orders.read' });
  assert.equal(listed.length, 2);
  assert.equal(listed.every((item) => item.externalWrites === 0), true);

  const snapshot = await service.snapshot();
  assert.equal(snapshot.activeCatalogVersion, SOURCE_CONNECTOR_CATALOG.catalogVersion);
  assert.equal(snapshot.activeCatalogSha256, SOURCE_CONNECTOR_CATALOG_SHA256);
  assert.equal(snapshot.connectorCount, 4);
  assert.equal(snapshot.capabilityCount, 55);
  assert.equal(snapshot.enabledReadCapabilities, 36);
  assert.equal(snapshot.blockedReadCapabilities, 2);
  assert.equal(snapshot.controlledWriteCapabilities, 12);
  assert.equal(snapshot.disabledCapabilities, 3);
  assert.equal(snapshot.activeCatalogReleases, 1);
  assert.equal(snapshot.runningRuns, 0);
  assert.equal(snapshot.failedRuns24h, 1);
  assert.equal(snapshot.externalWriteRuns, 0);
});

test('worker publishes the catalog idempotently without external writes', async () => {
  let calls = 0;
  const service = {
    async publishConnectorCatalog() {
      calls += 1;
      return {
        releaseId: '00000000-0000-4000-8000-000000000201',
        catalogVersion: SOURCE_CONNECTOR_CATALOG.catalogVersion,
        catalogSha256: SOURCE_CONNECTOR_CATALOG_SHA256,
        created: calls === 1,
        active: true,
      };
    },
    async snapshot() {
      return {};
    },
  };
  const worker = new SourcePlatformWorker({ service });

  const first = await worker.runOnce();
  const second = await worker.runOnce();

  assert.equal(calls, 2);
  assert.equal(first.schemaVersion, 'source-platform-worker-result.v1');
  assert.equal(first.catalog.created, true);
  assert.equal(second.catalog.created, false);
  assert.equal(first.catalog.connectorCount, 4);
  assert.equal(first.catalog.capabilityCount, 55);
  assert.equal(first.externalWrites, 0);
  assert.equal(second.externalWrites, 0);
});

test('source platform verification requires migration, guards and one catalog', async () => {
  const service = new SourcePlatformService({
    pool: {
      async connect() {
        throw new Error('verification must not open a transaction');
      },
      async query(sql) {
        if (sql.includes('FROM pg_trigger t')) {
          return {
            rows: [{
              migration_present: true,
              enabled_guards: 2,
              zero_write_constraint_present: true,
            }],
          };
        }
        if (sql.includes('AS active_catalog_version')) {
          return {
            rows: [{
              active_catalog_version: SOURCE_CONNECTOR_CATALOG.catalogVersion,
              active_catalog_sha256: SOURCE_CONNECTOR_CATALOG_SHA256,
              connector_count: 3,
              capability_count: 31,
              enabled_read_capabilities: 16,
              blocked_read_capabilities: 2,
              controlled_write_capabilities: 7,
              disabled_capabilities: 4,
              active_catalog_releases: 1,
              running_runs: 0,
              failed_runs_24h: 0,
              external_write_runs: 0,
            }],
          };
        }
        throw new Error(`Unexpected verification query: ${sql}`);
      },
    },
  });

  const result = await service.verify();

  assert.equal(result.ok, true);
  assert.equal(result.schemaVersion, 'source-platform-verification.v1');
  assert.equal(result.checks.noExternalWriteRuns, true);
  assert.equal(result.checks.singleActiveCatalog, true);
});
