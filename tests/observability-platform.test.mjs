import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  METRIC_IDS,
  OBSERVABILITY_METRIC_CATALOG,
  OBSERVABILITY_METRIC_CATALOG_SHA256,
  observabilityMetricCatalogSummary,
  validateObservabilityMetricCatalog,
} from '../observability-platform/catalog.mjs';
import {
  CAPTURE_HEALTH_SQL,
  ObservabilityPlatformService,
  calculateObservationMetrics,
} from '../observability-platform/service.mjs';
import { ObservabilityPlatformWorker } from '../observability-platform/worker.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';
const SNAPSHOT_ID = '11111111-1111-4111-8111-111111111111';
const RELEASE_ID = '22222222-2222-4222-8222-222222222222';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function mutableCatalog() {
  return structuredClone(OBSERVABILITY_METRIC_CATALOG);
}

function healthyObservationRow() {
  return {
    latest_ingestion_success_at: '2026-12-27T23:00:00.000Z',
    latest_ingestion_activity_at: '2026-12-27T23:00:00.000Z',
    ingestion_running_runs: 0,
    ingestion_stuck_runs: 0,
    ingestion_failed_runs_24h: 0,
    ingestion_unrecovered_failed_runs: 0,
    api_latest_fetched_at: '2026-12-27T23:05:00.000Z',
    api_error_responses_24h: 0,
    collection_cursor_latest_at: '2026-12-27T23:05:00.000Z',
    collection_cursors_with_failures: 0,
    collection_max_consecutive_failures: 0,
    quality_latest_created_at: '2026-12-27T23:00:00.000Z',
    quality_open_total: 0,
    quality_open_warning_count: 0,
    quality_open_error_count: 0,
    source_active_catalogs: 1,
    source_connector_count: 4,
    source_enabled_read_capabilities: 8,
    source_blocked_read_capabilities: 2,
    source_latest_run_at: '2026-12-27T23:00:00.000Z',
    source_running_runs: 0,
    source_failed_runs_24h: 0,
    source_external_write_runs: 0,
    schedule_active_catalogs: 1,
    schedule_task_count: 6,
    schedule_enabled_task_count: 5,
    schedule_blocked_task_count: 1,
    schedule_latest_run_at: '2026-12-27T23:00:00.000Z',
    schedule_running_runs: 0,
    schedule_failed_runs_24h: 0,
    schedule_external_write_runs: 0,
    business_latest_signal_at: '2026-12-27T23:00:00.000Z',
    business_received_signals: 0,
    business_oldest_received_at: null,
    business_latest_card_at: '2026-12-27T23:00:00.000Z',
    business_open_cards: 0,
    business_overdue_cards: 0,
    business_oldest_open_card_at: null,
    approval_latest_requested_at: '2026-12-27T23:00:00.000Z',
    approval_pending_count: 0,
    approval_expired_count: 0,
    approval_oldest_pending_at: null,
    dispatch_latest_created_at: '2026-12-27T23:00:00.000Z',
    dispatch_queued_count: 0,
    dispatch_oldest_queued_at: null,
    result_latest_received_at: '2026-12-27T23:00:00.000Z',
    result_risky_count: 0,
    safety_latest_updated_at: '2026-12-27T23:00:00.000Z',
    safety_open_events: 0,
    tool_job_latest_updated_at: '2026-12-27T23:00:00.000Z',
    tool_blocked_jobs: 0,
    tool_result_latest_created_at: '2026-12-27T23:00:00.000Z',
    tool_undelivered_results: 0,
    ops_signal_latest_received_at: '2026-12-27T23:00:00.000Z',
    ops_serious_signals_24h: 0,
    ops_case_latest_updated_at: '2026-12-27T23:00:00.000Z',
    ops_open_cases: 0,
    ops_oldest_open_case_at: null,
    worker_latest_run_at: '2026-12-27T23:00:00.000Z',
    worker_latest_status: 'succeeded',
    worker_running_runs: 0,
    worker_failed_runs_24h: 0,
    worker_unrecovered_failed_runs: 0,
    worker_stuck_runs: 0,
    agent_latest_catalog_at: '2026-12-27T23:00:00.000Z',
    agent_active_catalogs: 1,
    agent_profile_count: 4,
    agent_external_write_agent_count: 0,
    agent_latest_run_at: '2026-12-27T23:00:00.000Z',
    agent_running_runs: 0,
    agent_failed_runs_24h: 0,
    agent_external_write_runs: 0,
    agent_latest_proposal_at: '2026-12-27T23:00:00.000Z',
    agent_proposals_24h: 0,
    policy_latest_published_at: '2026-12-27T23:00:00.000Z',
    knowledge_latest_review_at: '2026-12-27T23:00:00.000Z',
    knowledge_open_reviews: 0,
    knowledge_overdue_reviews: 0,
  };
}

function metricByStatus(result, metricId) {
  return result.metrics.metrics.find(
    (candidate) => candidate.metricId === metricId,
  );
}

function catalogPool() {
  const releases = [];
  const events = [];

  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      events.push(query);
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT release_id, catalog_version, catalog_sha256, active')
      && query.includes('FROM observability_platform.metric_catalog_release')
    ) {
      const release = releases.find(
        (candidate) => candidate.catalogVersion === parameters[0],
      );
      return {
        rows: release
          ? [{
            release_id: release.releaseId,
            catalog_version: release.catalogVersion,
            catalog_sha256: release.catalogSha256,
            active: release.active,
          }]
          : [],
      };
    }
    if (
      query.startsWith('UPDATE observability_platform.metric_catalog_release')
      && query.includes('SET active = false')
    ) {
      for (const release of releases) {
        if (release.active) release.active = false;
      }
      return { rows: [] };
    }
    if (
      query.startsWith(
        'INSERT INTO observability_platform.metric_catalog_release',
      )
    ) {
      const release = {
        releaseId: parameters[0],
        catalogVersion: parameters[1],
        catalogSha256: parameters[2],
        metricCount: parameters[3],
        readOnlyMetricCount: parameters[4],
        externalWriteMetricCount: parameters[5],
        catalog: JSON.parse(parameters[6]),
        active: true,
      };
      releases.push(release);
      return {
        rows: [{
          release_id: release.releaseId,
          catalog_version: release.catalogVersion,
          catalog_sha256: release.catalogSha256,
          metric_count: release.metricCount,
          read_only_metric_count: release.readOnlyMetricCount,
          external_write_metric_count: release.externalWriteMetricCount,
          active: release.active,
        }],
      };
    }
    throw new Error(`Unexpected catalog query: ${query}`);
  }

  const client = {
    release() {},
    query: handleQuery,
  };
  return {
    pool: {
      async connect() {
        return client;
      },
      query: handleQuery,
    },
    events,
    releases,
  };
}

function snapshotPool({
  activeCatalogVersion = OBSERVABILITY_METRIC_CATALOG.catalogVersion,
  activeCatalogSha = OBSERVABILITY_METRIC_CATALOG_SHA256,
  observationRow = healthyObservationRow(),
} = {}) {
  const snapshots = [];
  const events = [];
  const queries = [];

  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    queries.push(query);
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      events.push(query);
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT catalog_version, catalog_sha256, metric_count')
      && query.includes('FROM observability_platform.metric_catalog_release')
    ) {
      return {
        rows: [{
          catalog_version: activeCatalogVersion,
          catalog_sha256: activeCatalogSha,
          metric_count: OBSERVABILITY_METRIC_CATALOG.metrics.length,
        }],
      };
    }
    if (query.startsWith('SELECT (SELECT max(completed_at)')) {
      assert.deepEqual(parameters.slice(1), [
        OBSERVABILITY_METRIC_CATALOG.scope.region,
        OBSERVABILITY_METRIC_CATALOG.scope.shopIds[0],
      ]);
      return { rows: [observationRow] };
    }
    if (
      query.startsWith(
        'INSERT INTO observability_platform.health_snapshot',
      )
    ) {
      const row = {
        snapshot_id: parameters[0],
        catalog_version: parameters[1],
        catalog_sha256: parameters[2],
        captured_at: parameters[3],
        source_watermark: parameters[4],
        latest_observed_at: parameters[5],
        metrics: JSON.parse(parameters[6]),
        metrics_canonical: parameters[7],
        metrics_sha256: parameters[8],
        overall_status: parameters[9],
        external_writes: 0,
      };
      snapshots.push(row);
      return { rows: [row] };
    }
    if (
      query.startsWith(
        'SELECT snapshot_id, catalog_version, catalog_sha256, captured_at',
      )
      && query.includes('FROM observability_platform.health_snapshot')
    ) {
      const row = snapshots.at(-1);
      return { rows: row ? [row] : [] };
    }
    throw new Error(`Unexpected snapshot query: ${query}`);
  }

  const client = {
    release() {},
    query: handleQuery,
  };
  return {
    pool: {
      async connect() {
        return client;
      },
      query: handleQuery,
    },
    events,
    queries,
    snapshots,
  };
}

function verificationPool(verification, stats = {}) {
  const row = {
    migration_present: true,
    required_table_count: 2,
    metric_catalog_guard_present: true,
    snapshot_append_only_guard_present: true,
    zero_write_constraint_present: true,
    single_active_catalog_index_present: true,
    ...verification,
  };
  const snapshotRow = {
    active_catalog_releases: 1,
    active_catalog_version: OBSERVABILITY_METRIC_CATALOG.catalogVersion,
    releases: 1,
    snapshots: 1,
    external_write_snapshots: 0,
    latest_overall_status: 'healthy',
    latest_captured_at: FIXED_TIME,
    ...stats,
  };
  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query.includes('AS migration_present')) {
      assert.deepEqual(parameters, [[
        'metric_catalog_release',
        'health_snapshot',
      ]]);
      return { rows: [row] };
    }
    if (query.includes('AS active_catalog_releases')) {
      return { rows: [snapshotRow] };
    }
    throw new Error(`Unexpected verification query: ${query}`);
  }
  return {
    query: handleQuery,
    async connect() {
      return {
        release() {},
        query: handleQuery,
      };
    },
  };
}

test('metric catalog fixes one SG shop and twelve read-only metrics', () => {
  assert.equal(validateObservabilityMetricCatalog(), OBSERVABILITY_METRIC_CATALOG);
  assert.deepEqual(
    OBSERVABILITY_METRIC_CATALOG.scope,
    { region: 'SG', shopIds: ['8647084055408379024'] },
  );
  assert.deepEqual(
    OBSERVABILITY_METRIC_CATALOG.metrics.map((metric) => metric.metricId),
    [...METRIC_IDS],
  );
  assert.equal(OBSERVABILITY_METRIC_CATALOG.readOnly, true);
  assert.equal(OBSERVABILITY_METRIC_CATALOG.externalWriteAllowed, false);
  assert.equal(OBSERVABILITY_METRIC_CATALOG.networkAccessAllowed, false);
  assert.equal(OBSERVABILITY_METRIC_CATALOG.arbitrarySqlAllowed, false);
  assert.equal(OBSERVABILITY_METRIC_CATALOG.rawPayloadAllowed, false);
  assert.deepEqual(
    observabilityMetricCatalogSummary(),
    {
      metricCount: 12,
      readOnlyMetricCount: 12,
      externalWriteMetricCount: 0,
    },
  );
});

test('metric catalog rejects credentials, arbitrary SQL, URLs and actions', () => {
  const credential = mutableCatalog();
  credential.metrics[0].apiKey = 'not-allowed';
  assert.throws(
    () => validateObservabilityMetricCatalog(credential),
    /credential field forbidden/i,
  );

  const arbitrarySql = mutableCatalog();
  arbitrarySql.sql = 'SELECT * FROM secrets';
  assert.throws(
    () => validateObservabilityMetricCatalog(arbitrarySql),
    /field forbidden/i,
  );

  const url = mutableCatalog();
  url.metrics[0].title = 'https://example.invalid/data';
  assert.throws(
    () => validateObservabilityMetricCatalog(url),
    /catalog text invalid/i,
  );

  const externalAction = mutableCatalog();
  externalAction.metrics[0].externalAction = 'dispatch';
  assert.throws(
    () => validateObservabilityMetricCatalog(externalAction),
    /field forbidden/i,
  );

  const sqlInjection = mutableCatalog();
  sqlInjection.metrics[0].sourceRefs = [
    'meta.ingestion_run; DROP TABLE meta.ingestion_run',
  ];
  assert.throws(
    () => validateObservabilityMetricCatalog(sqlInjection),
    /metric descriptor invalid/i,
  );

  const writable = mutableCatalog();
  writable.metrics[0].externalWriteAllowed = true;
  assert.throws(
    () => validateObservabilityMetricCatalog(writable),
    /metric descriptor invalid/i,
  );
});

test('published catalog is immutable and a version cannot change content', async () => {
  const fake = catalogPool();
  const service = new ObservabilityPlatformService({
    pool: fake.pool,
    id: () => RELEASE_ID,
    now: () => new Date(FIXED_TIME),
  });
  const first = await service.publishMetricCatalog();
  const replay = await service.publishMetricCatalog();
  assert.equal(first.created, true);
  assert.equal(first.active, true);
  assert.equal(replay.created, false);
  assert.equal(fake.releases.length, 1);
  assert.equal(fake.releases[0].catalogSha256, OBSERVABILITY_METRIC_CATALOG_SHA256);

  const changed = mutableCatalog();
  changed.metrics[0].threshold.degradedAfterSeconds += 1;
  await assert.rejects(
    () => service.publishMetricCatalog(changed),
    /version content changed/i,
  );
});

test('snapshot requires the active catalog hash and compute the expected digest', async () => {
  const fake = snapshotPool();
  const service = new ObservabilityPlatformService({
    pool: fake.pool,
    id: () => SNAPSHOT_ID,
    now: () => new Date(FIXED_TIME),
  });
  const snapshot = await service.captureSnapshot();
  assert.equal(snapshot.snapshotId, SNAPSHOT_ID);
  assert.equal(snapshot.catalogVersion, OBSERVABILITY_METRIC_CATALOG.catalogVersion);
  assert.equal(snapshot.catalogSha256, OBSERVABILITY_METRIC_CATALOG_SHA256);
  assert.equal(snapshot.overallStatus, 'healthy');
  assert.equal(snapshot.externalWrites, 0);
  assert.equal(snapshot.metricsSha256, sha256Json(snapshot.metrics));
  assert.match(CAPTURE_HEALTH_SQL, /WHERE region = \$2/);
  assert.match(CAPTURE_HEALTH_SQL, /WHERE shop_id = \$3/);
  assert.match(CAPTURE_HEALTH_SQL, /scope_shop_id = \$3/);
  assert.match(
    CAPTURE_HEALTH_SQL,
    /AS ingestion_unrecovered_failed_runs/,
  );
  assert.match(
    CAPTURE_HEALTH_SQL,
    /AS worker_unrecovered_failed_runs/,
  );
  assert.match(
    CAPTURE_HEALTH_SQL,
    /success\.command = run\.command/,
  );
  assert.equal(fake.snapshots.length, 1);
  assert.equal(fake.queries.includes(CAPTURE_HEALTH_SQL.trim()), false);
  assert.equal(
    fake.queries.some((query) => (
      query === CAPTURE_HEALTH_SQL.replace(/\s+/g, ' ').trim()
    )),
    true,
  );

  const wrongHashFake = snapshotPool({
    activeCatalogSha: 'f'.repeat(64),
  });
  const wrongHashService = new ObservabilityPlatformService({
    pool: wrongHashFake.pool,
    id: () => RELEASE_ID,
    now: () => new Date(FIXED_TIME),
  });
  await assert.rejects(
    () => wrongHashService.captureSnapshot(),
    /catalog not active/i,
  );
});

test('health calculation handles healthy, degraded and critical states', () => {
  const healthy = calculateObservationMetrics(healthyObservationRow(), {
    capturedAt: FIXED_TIME,
  });
  assert.equal(healthy.overallStatus, 'healthy');
  assert.equal(healthy.metrics.metrics.length, METRIC_IDS.length);
  assert.equal(healthy.sourceWatermark, '2026-12-27T23:00:00.000Z');
  assert.equal(healthy.latestObservedAt, '2026-12-27T23:05:00.000Z');
  assert.equal(
    metricByStatus(healthy, 'data_ingestion_freshness').value,
    3_600,
  );

  const staleRow = healthyObservationRow();
  staleRow.latest_ingestion_success_at = '2026-12-26T18:00:00.000Z';
  const degraded = calculateObservationMetrics(staleRow, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(degraded.overallStatus, 'degraded');
  assert.equal(
    metricByStatus(degraded, 'data_ingestion_freshness').status,
    'degraded',
  );
  assert.equal(
    metricByStatus(degraded, 'data_ingestion_freshness').value,
    108_000,
  );

  const criticalRow = healthyObservationRow();
  criticalRow.approval_pending_count = 1;
  criticalRow.approval_expired_count = 1;
  criticalRow.operations_safety_open_events = 1;
  criticalRow.safety_open_events = 1;
  const critical = calculateObservationMetrics(criticalRow, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(critical.overallStatus, 'critical');
  assert.equal(
    metricByStatus(critical, 'business_pending_approvals').status,
    'critical',
  );
  assert.equal(
    metricByStatus(critical, 'operations_open_cases').status,
    'critical',
  );
});

test('health metrics count failures, backlog and zero external writes', () => {
  const row = healthyObservationRow();
  row.ingestion_failed_runs_24h = 2;
  row.collection_cursors_with_failures = 1;
  row.quality_open_total = 3;
  row.quality_open_warning_count = 2;
  row.source_failed_runs_24h = 1;
  row.schedule_failed_runs_24h = 1;
  row.business_received_signals = 2;
  row.business_open_cards = 3;
  row.approval_pending_count = 2;
  row.dispatch_queued_count = 2;
  row.operations_open_cases = 1;
  row.tool_blocked_jobs = 1;
  row.worker_failed_runs_24h = 1;
  row.agent_failed_runs_24h = 1;
  row.agent_capability_running_runs = 1;
  row.agent_capability_failed_24h = 2;
  row.agent_capability_lease_expired_24h = 1;
  row.agent_capability_expired_running = 0;
  row.agent_capability_external_write_runs = 0;
  row.knowledge_open_reviews = 2;
  const result = calculateObservationMetrics(row, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(
    metricByStatus(result, 'data_ingestion_freshness').measurements.failedRuns24h,
    2,
  );
  assert.equal(
    metricByStatus(result, 'data_ingestion_freshness')
      .measurements.unrecoveredFailedRuns,
    0,
  );
  assert.equal(
    metricByStatus(result, 'data_open_quality_issues').value,
    3,
  );
  assert.equal(
    metricByStatus(result, 'business_open_backlog').value,
    5,
  );
  assert.equal(
    metricByStatus(result, 'business_pending_approvals').value,
    2,
  );
  assert.equal(
    metricByStatus(result, 'business_queued_dispatches').value,
    2,
  );
  assert.equal(
    metricByStatus(result, 'operations_risky_results').status,
    'critical',
  );
  assert.equal(
    metricByStatus(result, 'control_plane_worker_health').status,
    'degraded',
  );
  assert.equal(
    metricByStatus(result, 'control_plane_worker_health')
      .measurements.unrecoveredFailedRuns,
    0,
  );
  assert.equal(
    metricByStatus(result, 'agent_workforce_health').status,
    'degraded',
  );
  assert.equal(
    metricByStatus(result, 'agent_workforce_health')
      .measurements.capabilityFailed24h,
    2,
  );
  assert.equal(
    metricByStatus(result, 'agent_workforce_health')
      .measurements.capabilityLeaseExpired24h,
    1,
  );
  assert.equal(
    metricByStatus(result, 'knowledge_review_backlog').status,
    'degraded',
  );
  assert.equal(result.metrics.scope.region, 'SG');
  assert.equal(result.metrics.scope.shopIds.length, 1);
});

test('expired capability lease makes agent workforce metric critical', () => {
  const row = healthyObservationRow();
  row.agent_capability_expired_running = 1;
  row.agent_capability_external_write_runs = 0;
  const result = calculateObservationMetrics(row, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(
    metricByStatus(result, 'agent_workforce_health').status,
    'critical',
  );
  assert.equal(
    metricByStatus(result, 'agent_workforce_health')
      .measurements.capabilityExpiredRunning,
    1,
  );
});

test('recovered failures stay diagnostic while current worker failures stay critical', () => {
  const recoveredWorker = healthyObservationRow();
  recoveredWorker.worker_failed_runs_24h = 3;
  recoveredWorker.worker_latest_status = 'succeeded';
  recoveredWorker.worker_unrecovered_failed_runs = 0;
  const recoveredWorkerResult = calculateObservationMetrics(recoveredWorker, {
    capturedAt: FIXED_TIME,
  });
  const recoveredWorkerMetric = metricByStatus(
    recoveredWorkerResult,
    'control_plane_worker_health',
  );
  assert.equal(recoveredWorkerMetric.status, 'degraded');
  assert.equal(recoveredWorkerMetric.measurements.failedRuns24h, 3);
  assert.equal(recoveredWorkerMetric.measurements.unrecoveredFailedRuns, 0);

  const unrecoveredWorker = healthyObservationRow();
  unrecoveredWorker.worker_failed_runs_24h = 1;
  unrecoveredWorker.worker_latest_status = 'running';
  unrecoveredWorker.worker_unrecovered_failed_runs = 1;
  const unrecoveredWorkerResult = calculateObservationMetrics(
    unrecoveredWorker,
    { capturedAt: FIXED_TIME },
  );
  const unrecoveredWorkerMetric = metricByStatus(
    unrecoveredWorkerResult,
    'control_plane_worker_health',
  );
  assert.equal(unrecoveredWorkerMetric.status, 'critical');
  assert.equal(unrecoveredWorkerMetric.value, 1);

  const latestFailed = healthyObservationRow();
  latestFailed.worker_latest_status = 'failed';
  latestFailed.worker_unrecovered_failed_runs = 1;
  const latestFailedResult = calculateObservationMetrics(latestFailed, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(
    metricByStatus(latestFailedResult, 'control_plane_worker_health').status,
    'critical',
  );

  const stuckWorker = healthyObservationRow();
  stuckWorker.worker_latest_status = 'running';
  stuckWorker.worker_stuck_runs = 1;
  const stuckWorkerResult = calculateObservationMetrics(stuckWorker, {
    capturedAt: FIXED_TIME,
  });
  assert.equal(
    metricByStatus(stuckWorkerResult, 'control_plane_worker_health').status,
    'critical',
  );
});

test('ingestion failures distinguish recovered history from current failures', () => {
  const recovered = healthyObservationRow();
  recovered.ingestion_failed_runs_24h = 7;
  recovered.ingestion_unrecovered_failed_runs = 0;
  const recoveredMetric = metricByStatus(
    calculateObservationMetrics(recovered, { capturedAt: FIXED_TIME }),
    'data_ingestion_freshness',
  );
  assert.equal(recoveredMetric.status, 'degraded');
  assert.equal(recoveredMetric.measurements.failedRuns24h, 7);
  assert.equal(recoveredMetric.measurements.unrecoveredFailedRuns, 0);

  const unrecovered = healthyObservationRow();
  unrecovered.ingestion_failed_runs_24h = 0;
  unrecovered.ingestion_unrecovered_failed_runs = 1;
  const unrecoveredMetric = metricByStatus(
    calculateObservationMetrics(unrecovered, { capturedAt: FIXED_TIME }),
    'data_ingestion_freshness',
  );
  assert.equal(unrecoveredMetric.status, 'degraded');
  assert.equal(unrecoveredMetric.measurements.failedRuns24h, 0);
  assert.equal(unrecoveredMetric.measurements.unrecoveredFailedRuns, 1);

  const cleared = healthyObservationRow();
  const clearedMetric = metricByStatus(
    calculateObservationMetrics(cleared, { capturedAt: FIXED_TIME }),
    'data_ingestion_freshness',
  );
  assert.equal(clearedMetric.status, 'healthy');
  assert.equal(clearedMetric.measurements.unrecoveredFailedRuns, 0);
});

test('migration enforces immutable catalog, snapshot hash and append-only zero writes', async () => {
  const migration = await fs.readFile(
    path.join(
      TEST_DIR,
      '..',
      'observability-platform',
      'migrations',
      '001_observability_platform_foundation.sql',
    ),
    'utf8',
  );
  assert.match(migration, /external_writes integer NOT NULL DEFAULT 0 CHECK \(\s*external_writes = 0/s);
  assert.match(migration, /BEFORE UPDATE OR DELETE[\s\S]*metric_catalog_release/);
  assert.match(migration, /BEFORE INSERT OR UPDATE OR DELETE[\s\S]*health_snapshot/);
  assert.match(migration, /metrics_sha256 <> pg_catalog\.encode/);
  assert.match(migration, /metrics digest mismatch/);
  assert.match(
    migration,
    /jsonb_typeof\(NEW\.metrics -> 'metrics'\)\s+IS DISTINCT FROM 'array'/,
  );
  assert.match(migration, /health snapshots are append-only and immutable/);
  assert.match(migration, /observability_platform_001_foundation/);
});

test('worker publishes catalog then appends a read-only snapshot', async () => {
  const calls = [];
  const worker = new ObservabilityPlatformWorker({
    service: {
      async publishMetricCatalog(catalog) {
        calls.push(['publish', catalog.catalogVersion]);
        return {
          releaseId: RELEASE_ID,
          catalogVersion: catalog.catalogVersion,
          catalogSha256: sha256Json(catalog),
          created: true,
          active: true,
        };
      },
      async captureSnapshot({ catalog }) {
        calls.push(['snapshot', catalog.catalogVersion]);
        return {
          snapshotId: SNAPSHOT_ID,
          overallStatus: 'healthy',
          externalWrites: 0,
        };
      },
    },
  });
  const result = await worker.runOnce();
  assert.deepEqual(calls, [
    ['publish', OBSERVABILITY_METRIC_CATALOG.catalogVersion],
    ['snapshot', OBSERVABILITY_METRIC_CATALOG.catalogVersion],
  ]);
  assert.equal(result.schemaVersion, 'observability-platform-worker-result.v1');
  assert.equal(result.readOnlyProjection, true);
  assert.equal(result.externalWrites, 0);
  assert.equal(result.catalog.metricCount, 12);
  assert.equal(result.snapshot.externalWrites, 0);
});

test('verify succeeds only when migration, guards, constraints and catalog are sound', async () => {
  const good = new ObservabilityPlatformService({
    pool: verificationPool({}),
    id: () => SNAPSHOT_ID,
    now: () => new Date(FIXED_TIME),
  });
  const goodResult = await good.verify();
  assert.equal(goodResult.ok, true);
  assert.equal(goodResult.checks.requiredTablesPresent, true);
  assert.equal(goodResult.checks.singleActiveCatalog, true);
  assert.equal(goodResult.checks.zeroExternalWriteConstraintPresent, true);

  const failures = [
    [{ migration_present: false }, /migrationPresent/],
    [{ required_table_count: 1 }, /requiredTablesPresent/],
    [{ metric_catalog_guard_present: false }, /metricCatalogGuardPresent/],
    [{ snapshot_append_only_guard_present: false }, /snapshotAppendOnlyGuardPresent/],
    [{ zero_write_constraint_present: false }, /zeroExternalWriteConstraintPresent/],
    [{ single_active_catalog_index_present: false }, /singleActiveCatalogIndexPresent/],
  ];
  for (const [verification, expectedCheck] of failures) {
    const service = new ObservabilityPlatformService({
      pool: verificationPool(verification),
      id: () => SNAPSHOT_ID,
      now: () => new Date(FIXED_TIME),
    });
    const result = await service.verify();
    assert.equal(result.ok, false);
    const failed = Object.entries(result.checks)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    assert.match(failed.join(','), expectedCheck);
  }

  const multipleCatalogs = new ObservabilityPlatformService({
    pool: verificationPool({}, { active_catalog_releases: 2 }),
    id: () => SNAPSHOT_ID,
    now: () => new Date(FIXED_TIME),
  });
  const multipleResult = await multipleCatalogs.verify();
  assert.equal(multipleResult.ok, false);
  assert.equal(multipleResult.checks.singleActiveCatalog, false);
});
