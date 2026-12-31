import crypto from 'node:crypto';
import {
  OBSERVABILITY_METRIC_CATALOG,
  observabilityMetricCatalogSummary,
  validateObservabilityMetricCatalog,
} from './catalog.mjs';
import { canonicalJson, sha256Json } from '../lib/domain-crypto.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const STATUS_RANK = Object.freeze({
  healthy: 0,
  degraded: 1,
  critical: 2,
});
const DEFAULT_WORKER_LATEST_STATUSES = new Set([
  'running',
  'succeeded',
  'degraded',
  'failed',
  'unknown',
]);

export const CAPTURE_HEALTH_SQL = `
SELECT
  (SELECT max(completed_at)
     FROM meta.ingestion_run
    WHERE region = $2
      AND status = 'succeeded') AS latest_ingestion_success_at,
  (SELECT max(COALESCE(completed_at, started_at))
     FROM meta.ingestion_run
    WHERE region = $2) AS latest_ingestion_activity_at,
  (SELECT count(*)
     FROM meta.ingestion_run
    WHERE region = $2
      AND status = 'running'
      AND started_at < $1::timestamptz - interval '30 minutes')
    AS ingestion_running_runs,
  (SELECT count(*)
     FROM meta.ingestion_run
    WHERE region = $2
      AND status = 'running'
      AND started_at < $1::timestamptz - interval '30 minutes')
    AS ingestion_stuck_runs,
  (SELECT count(*)
     FROM meta.ingestion_run
    WHERE region = $2
      AND status IN ('failed', 'partial')
      AND COALESCE(completed_at, started_at)
          > $1::timestamptz - interval '24 hours')
    AS ingestion_failed_runs_24h,
  (SELECT count(*)
     FROM meta.ingestion_run run
    WHERE run.region = $2
      AND run.status IN ('failed', 'partial')
      AND COALESCE(run.completed_at, run.started_at)
          > COALESCE((
            SELECT max(COALESCE(success.completed_at, success.started_at))
              FROM meta.ingestion_run success
             WHERE success.region = run.region
               AND success.command = run.command
               AND success.status = 'succeeded'
          ), '-infinity'::timestamptz))
    AS ingestion_unrecovered_failed_runs,
  (SELECT max(fetched_at)
     FROM meta.api_response
    WHERE region = $2
      AND shop_id = $3) AS api_latest_fetched_at,
  (SELECT count(*)
     FROM meta.api_response
    WHERE region = $2
      AND shop_id = $3
      AND fetched_at > $1::timestamptz - interval '24 hours'
      AND (
        http_status < 200
        OR http_status >= 300
        OR COALESCE(api_code, 0) <> 0
      )) AS api_error_responses_24h,
  (SELECT max(COALESCE(last_success_at, updated_at))
     FROM meta.collection_cursor
    WHERE shop_id = $3) AS collection_cursor_latest_at,
  (SELECT count(*)
     FROM meta.collection_cursor
    WHERE shop_id = $3
      AND consecutive_failures > 0) AS collection_cursors_with_failures,
  (SELECT COALESCE(max(consecutive_failures), 0)
     FROM meta.collection_cursor
    WHERE shop_id = $3) AS collection_max_consecutive_failures,
  (SELECT max(issue.created_at)
     FROM quality.issue issue
     JOIN meta.ingestion_run run ON run.run_id = issue.run_id
    WHERE run.region = $2) AS quality_latest_created_at,
  (SELECT count(*)
     FROM quality.issue issue
     JOIN meta.ingestion_run run ON run.run_id = issue.run_id
    WHERE run.region = $2
      AND issue.resolved_at IS NULL) AS quality_open_total,
  (SELECT count(*)
     FROM quality.issue issue
     JOIN meta.ingestion_run run ON run.run_id = issue.run_id
    WHERE run.region = $2
      AND issue.resolved_at IS NULL
      AND issue.severity IN (
        'info', 'warning'
      )) AS quality_open_warning_count,
  (SELECT count(*)
     FROM quality.issue issue
     JOIN meta.ingestion_run run ON run.run_id = issue.run_id
    WHERE run.region = $2
      AND issue.resolved_at IS NULL
      AND issue.severity IN (
        'error', 'fatal'
      )) AS quality_open_error_count,
  (SELECT count(*)
     FROM source_platform.connector_catalog_release
    WHERE active = true) AS source_active_catalogs,
  (SELECT COALESCE(connector_count, 0)
     FROM source_platform.connector_catalog_release
    WHERE active = true
    LIMIT 1) AS source_connector_count,
  (SELECT COALESCE(enabled_read_capabilities, 0)
     FROM source_platform.connector_catalog_release
    WHERE active = true
    LIMIT 1) AS source_enabled_read_capabilities,
  (SELECT COALESCE(blocked_read_capabilities, 0)
     FROM source_platform.connector_catalog_release
    WHERE active = true
    LIMIT 1) AS source_blocked_read_capabilities,
  (SELECT max(COALESCE(finished_at, started_at))
     FROM source_platform.connector_run) AS source_latest_run_at,
  (SELECT count(*)
     FROM source_platform.connector_run
    WHERE status = 'running') AS source_running_runs,
  (SELECT count(*)
     FROM source_platform.connector_run
    WHERE status IN ('partial', 'failed', 'permission_required', 'blocked')
      AND started_at > $1::timestamptz - interval '24 hours')
    AS source_failed_runs_24h,
  (SELECT count(*)
     FROM source_platform.connector_run
    WHERE external_writes <> 0) AS source_external_write_runs,
  (SELECT count(*)
     FROM scheduling_platform.task_catalog_release
    WHERE active = true) AS schedule_active_catalogs,
  (SELECT COALESCE(task_count, 0)
     FROM scheduling_platform.task_catalog_release
    WHERE active = true
    LIMIT 1) AS schedule_task_count,
  (SELECT COALESCE(enabled_task_count, 0)
     FROM scheduling_platform.task_catalog_release
    WHERE active = true
    LIMIT 1) AS schedule_enabled_task_count,
  (SELECT COALESCE(blocked_task_count, 0)
     FROM scheduling_platform.task_catalog_release
    WHERE active = true
    LIMIT 1) AS schedule_blocked_task_count,
  (SELECT max(COALESCE(finished_at, started_at))
     FROM scheduling_platform.task_run) AS schedule_latest_run_at,
  (SELECT count(*)
     FROM scheduling_platform.task_run
    WHERE status = 'running') AS schedule_running_runs,
  (SELECT count(*)
     FROM scheduling_platform.task_run
    WHERE status IN ('partial', 'failed', 'blocked', 'skipped_overlap')
      AND started_at > $1::timestamptz - interval '24 hours')
    AS schedule_failed_runs_24h,
  (SELECT count(*)
     FROM scheduling_platform.task_run
    WHERE external_writes <> 0) AS schedule_external_write_runs,
  (SELECT max(received_at)
     FROM business_platform.signal
    WHERE shop_id = $3) AS business_latest_signal_at,
  (SELECT count(*)
     FROM business_platform.signal
    WHERE shop_id = $3
      AND status = 'received') AS business_received_signals,
  (SELECT min(received_at)
     FROM business_platform.signal
    WHERE shop_id = $3
      AND status = 'received') AS business_oldest_received_at,
  (SELECT max(card.updated_at)
     FROM business_platform.business_card card
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS business_latest_card_at,
  (SELECT count(*)
     FROM business_platform.business_card card
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND card.status NOT IN ('completed', 'rejected', 'failed'))
    AS business_open_cards,
  (SELECT count(*)
     FROM business_platform.business_card card
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND card.status NOT IN ('completed', 'rejected', 'failed')
      AND card.due_at IS NOT NULL
      AND card.due_at < $1::timestamptz) AS business_overdue_cards,
  (SELECT min(card.created_at)
     FROM business_platform.business_card card
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND card.status NOT IN ('completed', 'rejected', 'failed'))
    AS business_oldest_open_card_at,
  (SELECT max(approval.requested_at)
     FROM business_platform.approval_request approval
     JOIN business_platform.business_card card
       ON card.card_id = approval.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS approval_latest_requested_at,
  (SELECT count(*)
     FROM business_platform.approval_request approval
     JOIN business_platform.business_card card
       ON card.card_id = approval.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND approval.status = 'pending') AS approval_pending_count,
  (SELECT count(*)
     FROM business_platform.approval_request approval
     JOIN business_platform.business_card card
       ON card.card_id = approval.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND approval.status = 'pending'
      AND approval.expires_at IS NOT NULL
      AND approval.expires_at < $1::timestamptz)
    AS approval_expired_count,
  (SELECT min(approval.requested_at)
     FROM business_platform.approval_request approval
     JOIN business_platform.business_card card
       ON card.card_id = approval.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND approval.status = 'pending') AS approval_oldest_pending_at,
  (SELECT max(dispatch.created_at)
     FROM business_platform.dispatch_outbox dispatch
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS dispatch_latest_created_at,
  (SELECT count(*)
     FROM business_platform.dispatch_outbox dispatch
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND dispatch.status = 'queued') AS dispatch_queued_count,
  (SELECT min(dispatch.created_at)
     FROM business_platform.dispatch_outbox dispatch
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND dispatch.status = 'queued') AS dispatch_oldest_queued_at,
  (SELECT max(result.received_at)
     FROM business_platform.result_receipt result
     JOIN business_platform.dispatch_outbox dispatch
       ON dispatch.dispatch_id = result.dispatch_id
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS result_latest_received_at,
  (SELECT count(*)
     FROM business_platform.result_receipt result
     JOIN business_platform.dispatch_outbox dispatch
       ON dispatch.dispatch_id = result.dispatch_id
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND result.outcome IN (
        'outcome_unknown', 'failed_readback', 'blocked'
      ))
    AS result_risky_count,
  (SELECT max(safety.updated_at)
     FROM business_platform.safety_event safety
     JOIN business_platform.dispatch_outbox dispatch
       ON dispatch.dispatch_id = safety.dispatch_id
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS safety_latest_updated_at,
  (SELECT count(*)
     FROM business_platform.safety_event safety
     JOIN business_platform.dispatch_outbox dispatch
       ON dispatch.dispatch_id = safety.dispatch_id
     JOIN business_platform.business_card card
       ON card.card_id = dispatch.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND safety.status IN (
        'open', 'readback_requested'
      )) AS safety_open_events,
  (SELECT max(job.updated_at)
     FROM tool_factory.execution_job job
     JOIN business_platform.business_card card
       ON card.card_id = job.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS tool_job_latest_updated_at,
  (SELECT count(*)
     FROM tool_factory.execution_job job
     JOIN business_platform.business_card card
       ON card.card_id = job.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND job.status IN (
        'blocked_mapping', 'failed_readback', 'outcome_unknown'
      )) AS tool_blocked_jobs,
  (SELECT max(result.created_at)
     FROM tool_factory.result_outbox result
     JOIN tool_factory.execution_ledger ledger
       ON ledger.execution_id = result.execution_id
     JOIN tool_factory.execution_job job
       ON job.job_id = ledger.job_id
     JOIN business_platform.business_card card
       ON card.card_id = job.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3) AS tool_result_latest_created_at,
  (SELECT count(*)
     FROM tool_factory.result_outbox result
     JOIN tool_factory.execution_ledger ledger
       ON ledger.execution_id = result.execution_id
     JOIN tool_factory.execution_job job
       ON job.job_id = ledger.job_id
     JOIN business_platform.business_card card
       ON card.card_id = job.card_id
     JOIN business_platform.signal signal
       ON signal.signal_id = card.signal_id
    WHERE signal.shop_id = $3
      AND result.delivered_at IS NULL)
    AS tool_undelivered_results,
  (SELECT max(received_at)
     FROM operations.signal
    WHERE shop_id = $3) AS ops_signal_latest_received_at,
  (SELECT count(*)
     FROM operations.signal
    WHERE shop_id = $3
      AND category IN (
      'mapping_blocked', 'outcome_unknown', 'readback_failed',
      'dispatch_error', 'result_delivery_failed', 'collection_anomaly'
    )
      AND received_at > $1::timestamptz - interval '24 hours')
    AS ops_serious_signals_24h,
  (SELECT max(case_file.updated_at)
     FROM operations.case_file case_file
     JOIN operations.signal signal
       ON signal.signal_id = case_file.signal_id
    WHERE signal.shop_id = $3) AS ops_case_latest_updated_at,
  (SELECT count(*)
     FROM operations.case_file case_file
     JOIN operations.signal signal
       ON signal.signal_id = case_file.signal_id
    WHERE signal.shop_id = $3
      AND case_file.status IN (
        'open',
        'recovering',
        'awaiting_business_card',
        'awaiting_human'
      )) AS ops_open_cases,
  (SELECT min(case_file.created_at)
     FROM operations.case_file case_file
     JOIN operations.signal signal
       ON signal.signal_id = case_file.signal_id
    WHERE signal.shop_id = $3
      AND case_file.status IN (
        'open',
        'recovering',
        'awaiting_business_card',
        'awaiting_human'
      )) AS ops_oldest_open_case_at,
  (SELECT max(started_at)
     FROM ops.control_plane_worker_run) AS worker_latest_run_at,
  (SELECT status
     FROM ops.control_plane_worker_run
    ORDER BY started_at DESC, run_id DESC
    LIMIT 1) AS worker_latest_status,
  (SELECT count(*)
     FROM ops.control_plane_worker_run
    WHERE status = 'running') AS worker_running_runs,
  (SELECT count(*)
     FROM ops.control_plane_worker_run
    WHERE status IN ('degraded', 'failed')
      AND started_at > $1::timestamptz - interval '24 hours')
    AS worker_failed_runs_24h,
  (SELECT count(*)
     FROM ops.control_plane_worker_run run
    WHERE run.status IN ('degraded', 'failed')
      AND COALESCE(run.finished_at, run.started_at)
          > COALESCE((
            SELECT max(COALESCE(success.finished_at, success.started_at))
              FROM ops.control_plane_worker_run success
             WHERE success.status = 'succeeded'
          ), '-infinity'::timestamptz))
    AS worker_unrecovered_failed_runs,
  (SELECT count(*)
     FROM ops.control_plane_worker_run
    WHERE status = 'running'
      AND started_at < $1::timestamptz - interval '5 minutes')
    AS worker_stuck_runs,
  (SELECT max(published_at)
     FROM agent_platform.workforce_catalog_release)
    AS agent_latest_catalog_at,
  (SELECT count(*)
     FROM agent_platform.workforce_catalog_release
    WHERE active = true) AS agent_active_catalogs,
  (SELECT COALESCE(agent_count, 0)
     FROM agent_platform.workforce_catalog_release
    WHERE active = true
    LIMIT 1) AS agent_profile_count,
  (SELECT COALESCE(external_write_agent_count, 0)
     FROM agent_platform.workforce_catalog_release
    WHERE active = true
    LIMIT 1) AS agent_external_write_agent_count,
  (SELECT max(COALESCE(finished_at, started_at))
     FROM agent_platform.agent_run
    WHERE scope_region = $2
      AND scope_shop_id = $3) AS agent_latest_run_at,
  (SELECT count(*)
     FROM agent_platform.agent_run
    WHERE scope_region = $2
      AND scope_shop_id = $3
      AND status = 'running') AS agent_running_runs,
  (SELECT count(*)
     FROM agent_platform.agent_run
    WHERE scope_region = $2
      AND scope_shop_id = $3
      AND status IN ('failed', 'abstained')
      AND finished_at > $1::timestamptz - interval '24 hours')
    AS agent_failed_runs_24h,
  (SELECT count(*)
     FROM agent_platform.agent_run
    WHERE scope_region = $2
      AND scope_shop_id = $3
      AND external_writes <> 0) AS agent_external_write_runs,
  (SELECT max(proposal.created_at)
     FROM agent_platform.proposal proposal
     JOIN agent_platform.agent_run run
       ON run.run_id = proposal.run_id
    WHERE run.scope_region = $2
      AND run.scope_shop_id = $3) AS agent_latest_proposal_at,
  (SELECT count(*)
     FROM agent_platform.proposal proposal
     JOIN agent_platform.agent_run run
       ON run.run_id = proposal.run_id
    WHERE run.scope_region = $2
      AND run.scope_shop_id = $3
      AND proposal.created_at > $1::timestamptz - interval '24 hours')
    AS agent_proposals_24h,
  (SELECT max(COALESCE(finished_at, started_at))
     FROM agent_platform.capability_run)
    AS agent_latest_capability_at,
  (SELECT count(*)
     FROM agent_platform.capability_run
    WHERE status = 'running') AS agent_capability_running_runs,
  (SELECT count(*)
     FROM agent_platform.capability_run
    WHERE status = 'failed'
      AND finished_at > $1::timestamptz - interval '24 hours')
    AS agent_capability_failed_24h,
  (SELECT count(*)
     FROM agent_platform.capability_run
    WHERE status = 'running'
      AND lease_expires_at <= $1::timestamptz)
    AS agent_capability_expired_running,
  (SELECT count(*)
     FROM agent_platform.capability_run
    WHERE error_code = 'CAPABILITY_LEASE_EXPIRED'
      AND finished_at > $1::timestamptz - interval '24 hours')
    AS agent_capability_lease_expired_24h,
  (SELECT count(*)
     FROM agent_platform.capability_run
    WHERE external_writes <> 0) AS agent_capability_external_write_runs,
  (SELECT max(published_at)
     FROM intelligence.policy_release) AS policy_latest_published_at,
  (SELECT max(updated_at)
     FROM intelligence.knowledge_review_proposal)
    AS knowledge_latest_review_at,
  (SELECT count(*)
     FROM intelligence.knowledge_review_proposal
    WHERE status IN ('open', 'acknowledged')) AS knowledge_open_reviews,
  (SELECT count(*)
     FROM intelligence.knowledge_review_proposal
    WHERE status = 'open'
      AND review_by IS NOT NULL
      AND review_by < ($1::timestamptz AT TIME ZONE 'UTC')::date)
    AS knowledge_overdue_reviews
`;

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedDate(value, label) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${label} invalid`);
  }
  return parsed;
}

function checkedTimestamp(value, label) {
  return checkedDate(value, label).toISOString();
}

function storedTimestamp(value) {
  if (value === null || value === undefined) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function count(value, label) {
  if (value === null || value === undefined || value === '') return 0;
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < 0
  ) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return parsed;
}

function ageSeconds(value, capturedAt) {
  if (value === null || value === undefined) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  return Math.max(
    0,
    Math.floor((capturedAt.getTime() - parsed.getTime()) / 1_000),
  );
}

function newestTimestamp(...values) {
  const parsed = values
    .map((value) => new Date(value))
    .filter((value) => Number.isFinite(value.getTime()))
    .sort((left, right) => right.getTime() - left.getTime());
  return parsed[0]?.toISOString() ?? null;
}

function oldestTimestamp(...values) {
  const parsed = values
    .map((value) => new Date(value))
    .filter((value) => Number.isFinite(value.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  return parsed[0]?.toISOString() ?? null;
}

function worstStatus(...statuses) {
  return statuses.sort(
    (left, right) => STATUS_RANK[right] - STATUS_RANK[left],
  )[0] ?? 'healthy';
}

function metricValue({
  metricId,
  catalog,
  status,
  value,
  observedAt,
  measurements,
}) {
  const descriptor = catalog.metrics.find(
    (candidate) => candidate.metricId === metricId,
  );
  if (!descriptor) throw new Error(`Observability metric missing: ${metricId}`);
  return {
    metricId,
    domain: descriptor.domain,
    status,
    value,
    unit: descriptor.unit,
    observedAt,
    measurements,
  };
}

export function calculateObservationMetrics(
  row,
  {
    catalog = OBSERVABILITY_METRIC_CATALOG,
    capturedAt = new Date(),
  } = {},
) {
  validateObservabilityMetricCatalog(catalog);
  const captured = checkedDate(capturedAt, 'Observability capture time');
  const source = row ?? {};
  const latestIngestion = storedTimestamp(source.latest_ingestion_success_at);
  const ingestionAge = ageSeconds(latestIngestion, captured);
  const ingestionFailed = count(
    source.ingestion_failed_runs_24h,
    'ingestion_failed_runs_24h',
  );
  const ingestionUnrecoveredFailed = count(
    source.ingestion_unrecovered_failed_runs,
    'ingestion_unrecovered_failed_runs',
  );
  const ingestionStuck = count(
    source.ingestion_stuck_runs,
    'ingestion_stuck_runs',
  );
  const ingestionRunning = count(
    source.ingestion_running_runs,
    'ingestion_running_runs',
  );
  const apiErrors = count(
    source.api_error_responses_24h,
    'api_error_responses_24h',
  );
  const cursorFailures = count(
    source.collection_cursors_with_failures,
    'collection_cursors_with_failures',
  );
  const maxCursorFailures = count(
    source.collection_max_consecutive_failures,
    'collection_max_consecutive_failures',
  );
  const ingestionStatus = (
    latestIngestion === null
    || ingestionAge > 180_000
    || ingestionStuck > 0
      ? 'critical'
      : ingestionAge > 93_600
        || ingestionFailed > 0
        || ingestionUnrecoveredFailed > 0
        || apiErrors > 0
        || cursorFailures > 0
        ? 'degraded'
        : 'healthy'
  );

  const qualityOpen = count(source.quality_open_total, 'quality_open_total');
  const qualityWarnings = count(
    source.quality_open_warning_count,
    'quality_open_warning_count',
  );
  const qualityErrors = count(
    source.quality_open_error_count,
    'quality_open_error_count',
  );
  const qualityStatus = qualityErrors > 0
    ? 'critical'
    : qualityOpen > 0
      ? 'degraded'
      : 'healthy';

  const sourceActiveCatalogs = count(
    source.source_active_catalogs,
    'source_active_catalogs',
  );
  const sourceFailed = count(
    source.source_failed_runs_24h,
    'source_failed_runs_24h',
  );
  const sourceExternalWrites = count(
    source.source_external_write_runs,
    'source_external_write_runs',
  );
  const sourceStatus = (
    sourceActiveCatalogs !== 1 || sourceExternalWrites !== 0
      ? 'critical'
      : sourceFailed > 0
        ? 'degraded'
        : 'healthy'
  );

  const scheduleActiveCatalogs = count(
    source.schedule_active_catalogs,
    'schedule_active_catalogs',
  );
  const scheduleFailed = count(
    source.schedule_failed_runs_24h,
    'schedule_failed_runs_24h',
  );
  const scheduleExternalWrites = count(
    source.schedule_external_write_runs,
    'schedule_external_write_runs',
  );
  const scheduleStatus = (
    scheduleActiveCatalogs !== 1 || scheduleExternalWrites !== 0
      ? 'critical'
      : scheduleFailed > 0
        ? 'degraded'
        : 'healthy'
  );

  const receivedSignals = count(
    source.business_received_signals,
    'business_received_signals',
  );
  const openCards = count(
    source.business_open_cards,
    'business_open_cards',
  );
  const overdueCards = count(
    source.business_overdue_cards,
    'business_overdue_cards',
  );
  const businessBacklog = receivedSignals + openCards;
  const oldestReceivedAge = ageSeconds(
    source.business_oldest_received_at,
    captured,
  );
  const oldestOpenCardAge = ageSeconds(
    source.business_oldest_open_card_at,
    captured,
  );
  const oldestBacklogAge = [oldestReceivedAge, oldestOpenCardAge]
    .filter((value) => value !== null)
    .sort((left, right) => right - left)[0] ?? null;
  const businessStatus = (
    overdueCards > 0
    || (oldestBacklogAge !== null && oldestBacklogAge > 86_400)
      ? 'critical'
      : businessBacklog > 0
        ? 'degraded'
        : 'healthy'
  );

  const pendingApprovals = count(
    source.approval_pending_count,
    'approval_pending_count',
  );
  const expiredApprovals = count(
    source.approval_expired_count,
    'approval_expired_count',
  );
  const oldestApprovalAge = ageSeconds(
    source.approval_oldest_pending_at,
    captured,
  );
  const approvalStatus = (
    expiredApprovals > 0
    || (oldestApprovalAge !== null && oldestApprovalAge > 86_400)
      ? 'critical'
      : pendingApprovals > 0
        ? 'degraded'
        : 'healthy'
  );

  const queuedDispatches = count(
    source.dispatch_queued_count,
    'dispatch_queued_count',
  );
  const oldestDispatchAge = ageSeconds(
    source.dispatch_oldest_queued_at,
    captured,
  );
  const dispatchStatus = (
    queuedDispatches > 0
    && oldestDispatchAge !== null
    && oldestDispatchAge > 3_600
      ? 'critical'
      : queuedDispatches > 0
        ? 'degraded'
        : 'healthy'
  );

  const openCases = count(source.ops_open_cases, 'ops_open_cases');
  const openSafetyEvents = count(
    source.safety_open_events,
    'safety_open_events',
  );
  const oldestCaseAge = ageSeconds(source.ops_oldest_open_case_at, captured);
  const openCasesStatus = (
    openSafetyEvents > 0
    || (oldestCaseAge !== null && oldestCaseAge > 86_400)
      ? 'critical'
      : openCases > 0
        ? 'degraded'
        : 'healthy'
  );

  const riskyReceipts = count(
    source.result_risky_count,
    'result_risky_count',
  );
  const blockedJobs = count(
    source.tool_blocked_jobs,
    'tool_blocked_jobs',
  );
  const undeliveredResults = count(
    source.tool_undelivered_results,
    'tool_undelivered_results',
  );
  const seriousSignals = count(
    source.ops_serious_signals_24h,
    'ops_serious_signals_24h',
  );
  const riskyResultsStatus = (
    riskyReceipts > 0 || blockedJobs > 0
      ? 'critical'
      : undeliveredResults > 0 || seriousSignals > 0
        ? 'degraded'
        : 'healthy'
  );

  const workerFailed = count(
    source.worker_failed_runs_24h,
    'worker_failed_runs_24h',
  );
  const workerUnrecoveredFailed = count(
    source.worker_unrecovered_failed_runs,
    'worker_unrecovered_failed_runs',
  );
  const workerStuck = count(
    source.worker_stuck_runs,
    'worker_stuck_runs',
  );
  const workerRunning = count(
    source.worker_running_runs,
    'worker_running_runs',
  );
  const rawWorkerStatus = source.worker_latest_status;
  const workerLatestStatus = (
    typeof rawWorkerStatus === 'string'
    && DEFAULT_WORKER_LATEST_STATUSES.has(rawWorkerStatus)
  )
    ? rawWorkerStatus
    : 'unknown';
  const workerStatus = (
    workerUnrecoveredFailed > 0
    || workerStuck > 0
    || workerLatestStatus === 'failed'
      ? 'critical'
      : workerFailed > 0
        || workerLatestStatus === 'degraded'
        || workerLatestStatus === 'unknown'
        ? 'degraded'
        : 'healthy'
  );

  const agentActiveCatalogs = count(
    source.agent_active_catalogs,
    'agent_active_catalogs',
  );
  const agentExternalWriteAgents = count(
    source.agent_external_write_agent_count,
    'agent_external_write_agent_count',
  );
  const agentFailed = count(
    source.agent_failed_runs_24h,
    'agent_failed_runs_24h',
  );
  const agentExternalWrites = count(
    source.agent_external_write_runs,
    'agent_external_write_runs',
  );
  const agentCapabilityFailed = count(
    source.agent_capability_failed_24h,
    'agent_capability_failed_24h',
  );
  const agentCapabilityExpiredRunning = count(
    source.agent_capability_expired_running,
    'agent_capability_expired_running',
  );
  const agentCapabilityLeaseExpired = count(
    source.agent_capability_lease_expired_24h,
    'agent_capability_lease_expired_24h',
  );
  const agentCapabilityExternalWrites = count(
    source.agent_capability_external_write_runs,
    'agent_capability_external_write_runs',
  );
  const agentStatus = (
    agentActiveCatalogs !== 1
    || agentExternalWriteAgents !== 0
    || agentExternalWrites !== 0
    || agentCapabilityExternalWrites !== 0
    || agentCapabilityExpiredRunning !== 0
      ? 'critical'
      : agentFailed > 0
        || agentCapabilityFailed > 0
        || agentCapabilityLeaseExpired > 0
        ? 'degraded'
        : 'healthy'
  );

  const openReviews = count(
    source.knowledge_open_reviews,
    'knowledge_open_reviews',
  );
  const overdueReviews = count(
    source.knowledge_overdue_reviews,
    'knowledge_overdue_reviews',
  );
  const knowledgeStatus = overdueReviews > 0
    ? 'critical'
    : openReviews > 0
      ? 'degraded'
      : 'healthy';

  const values = [
    metricValue({
      metricId: 'data_ingestion_freshness',
      catalog,
      status: ingestionStatus,
      value: ingestionAge,
      observedAt: newestTimestamp(
        source.latest_ingestion_activity_at,
        source.api_latest_fetched_at,
        source.collection_cursor_latest_at,
      ),
      measurements: {
        latestSucceededAt: latestIngestion,
        runningRuns: ingestionRunning,
        stuckRuns: ingestionStuck,
        failedRuns24h: ingestionFailed,
        unrecoveredFailedRuns: ingestionUnrecoveredFailed,
        apiErrorResponses24h: apiErrors,
        cursorsWithFailures: cursorFailures,
        maxConsecutiveFailures: maxCursorFailures,
      },
    }),
    metricValue({
      metricId: 'data_open_quality_issues',
      catalog,
      status: qualityStatus,
      value: qualityOpen,
      observedAt: storedTimestamp(source.quality_latest_created_at),
      measurements: {
        warningIssues: qualityWarnings,
        errorIssues: qualityErrors,
      },
    }),
    metricValue({
      metricId: 'source_connector_health',
      catalog,
      status: sourceStatus,
      value: sourceFailed,
      observedAt: storedTimestamp(source.source_latest_run_at),
      measurements: {
        activeCatalogs: sourceActiveCatalogs,
        connectorCount: count(
          source.source_connector_count,
          'source_connector_count',
        ),
        enabledReadCapabilities: count(
          source.source_enabled_read_capabilities,
          'source_enabled_read_capabilities',
        ),
        blockedReadCapabilities: count(
          source.source_blocked_read_capabilities,
          'source_blocked_read_capabilities',
        ),
        runningRuns: count(
          source.source_running_runs,
          'source_running_runs',
        ),
        failedRuns24h: sourceFailed,
        externalWriteRuns: sourceExternalWrites,
      },
    }),
    metricValue({
      metricId: 'schedule_runtime_health',
      catalog,
      status: scheduleStatus,
      value: scheduleFailed,
      observedAt: storedTimestamp(source.schedule_latest_run_at),
      measurements: {
        activeCatalogs: scheduleActiveCatalogs,
        taskCount: count(source.schedule_task_count, 'schedule_task_count'),
        enabledTaskCount: count(
          source.schedule_enabled_task_count,
          'schedule_enabled_task_count',
        ),
        blockedTaskCount: count(
          source.schedule_blocked_task_count,
          'schedule_blocked_task_count',
        ),
        runningRuns: count(
          source.schedule_running_runs,
          'schedule_running_runs',
        ),
        failedRuns24h: scheduleFailed,
        externalWriteRuns: scheduleExternalWrites,
      },
    }),
    metricValue({
      metricId: 'business_open_backlog',
      catalog,
      status: businessStatus,
      value: businessBacklog,
      observedAt: newestTimestamp(
        source.business_latest_signal_at,
        source.business_latest_card_at,
      ),
      measurements: {
        receivedSignals,
        openCards,
        overdueCards,
        oldestBacklogAgeSeconds: oldestBacklogAge,
      },
    }),
    metricValue({
      metricId: 'business_pending_approvals',
      catalog,
      status: approvalStatus,
      value: pendingApprovals,
      observedAt: storedTimestamp(source.approval_latest_requested_at),
      measurements: {
        expiredApprovals,
        oldestPendingAgeSeconds: oldestApprovalAge,
      },
    }),
    metricValue({
      metricId: 'business_queued_dispatches',
      catalog,
      status: dispatchStatus,
      value: queuedDispatches,
      observedAt: storedTimestamp(source.dispatch_latest_created_at),
      measurements: {
        oldestQueuedAgeSeconds: oldestDispatchAge,
      },
    }),
    metricValue({
      metricId: 'operations_open_cases',
      catalog,
      status: openCasesStatus,
      value: openCases + openSafetyEvents,
      observedAt: newestTimestamp(
        source.ops_case_latest_updated_at,
        source.safety_latest_updated_at,
      ),
      measurements: {
        openCases,
        openSafetyEvents,
        oldestOpenCaseAgeSeconds: oldestCaseAge,
      },
    }),
    metricValue({
      metricId: 'operations_risky_results',
      catalog,
      status: riskyResultsStatus,
      value: riskyReceipts + blockedJobs + undeliveredResults,
      observedAt: newestTimestamp(
        source.result_latest_received_at,
        source.tool_job_latest_updated_at,
        source.tool_result_latest_created_at,
        source.ops_signal_latest_received_at,
      ),
      measurements: {
        riskyReceipts,
        blockedJobs,
        undeliveredResults,
        seriousSignals24h: seriousSignals,
      },
    }),
    metricValue({
      metricId: 'control_plane_worker_health',
      catalog,
      status: workerStatus,
      value: workerUnrecoveredFailed + workerStuck,
      observedAt: storedTimestamp(source.worker_latest_run_at),
      measurements: {
        latestStatus: workerLatestStatus,
        runningRuns: workerRunning,
        failedRuns24h: workerFailed,
        unrecoveredFailedRuns: workerUnrecoveredFailed,
        stuckRuns: workerStuck,
      },
    }),
    metricValue({
      metricId: 'agent_workforce_health',
      catalog,
      status: agentStatus,
      value: agentFailed + agentExternalWrites + agentCapabilityFailed
        + agentCapabilityExpiredRunning + agentCapabilityLeaseExpired
        + agentCapabilityExternalWrites,
      observedAt: newestTimestamp(
        source.agent_latest_catalog_at,
        source.agent_latest_run_at,
        source.agent_latest_proposal_at,
        source.agent_latest_capability_at,
      ),
      measurements: {
        activeCatalogs: agentActiveCatalogs,
        agentCount: count(
          source.agent_profile_count,
          'agent_profile_count',
        ),
        externalWriteAgents: agentExternalWriteAgents,
        runningRuns: count(
          source.agent_running_runs,
          'agent_running_runs',
        ),
        failedRuns24h: agentFailed,
        externalWriteRuns: agentExternalWrites,
        proposals24h: count(
          source.agent_proposals_24h,
          'agent_proposals_24h',
        ),
        capabilityRunningRuns: count(
          source.agent_capability_running_runs,
          'agent_capability_running_runs',
        ),
        capabilityFailed24h: agentCapabilityFailed,
        capabilityExpiredRunning: agentCapabilityExpiredRunning,
        capabilityLeaseExpired24h: agentCapabilityLeaseExpired,
        capabilityExternalWriteRuns: agentCapabilityExternalWrites,
      },
    }),
    metricValue({
      metricId: 'knowledge_review_backlog',
      catalog,
      status: knowledgeStatus,
      value: openReviews,
      observedAt: newestTimestamp(
        source.knowledge_latest_review_at,
        source.policy_latest_published_at,
      ),
      measurements: {
        overdueReviews,
      },
    }),
  ];

  const sourceTimestamps = [
    source.latest_ingestion_success_at,
    source.api_latest_fetched_at,
    source.collection_cursor_latest_at,
    source.quality_latest_created_at,
    source.source_latest_run_at,
    source.schedule_latest_run_at,
    source.business_latest_signal_at,
    source.business_latest_card_at,
    source.approval_latest_requested_at,
    source.dispatch_latest_created_at,
    source.result_latest_received_at,
    source.safety_latest_updated_at,
    source.tool_job_latest_updated_at,
    source.tool_result_latest_created_at,
    source.ops_signal_latest_received_at,
    source.ops_case_latest_updated_at,
    source.worker_latest_run_at,
    source.agent_latest_catalog_at,
    source.agent_latest_run_at,
    source.agent_latest_proposal_at,
    source.policy_latest_published_at,
    source.knowledge_latest_review_at,
  ];
  const oldestSourceWatermark = oldestTimestamp(...sourceTimestamps);
  const latestObservedAt = newestTimestamp(...sourceTimestamps);
  const overallStatus = worstStatus(
    ...values.map((entry) => entry.status),
  );
  const metrics = {
    schemaVersion: 'observability-metric-values.v1',
    catalogVersion: catalog.catalogVersion,
    scope: {
      region: catalog.scope.region,
      shopIds: [...catalog.scope.shopIds],
    },
    metrics: values,
  };
  return {
    capturedAt: captured.toISOString(),
    sourceWatermark: oldestSourceWatermark,
    oldestSourceWatermark,
    latestObservedAt,
    metrics,
    overallStatus,
  };
}

function snapshotRecord(row) {
  return {
    snapshotId: String(row.snapshot_id),
    catalogVersion: row.catalog_version,
    catalogSha256: row.catalog_sha256,
    capturedAt: storedTimestamp(row.captured_at),
    sourceWatermark: storedTimestamp(row.source_watermark),
    oldestSourceWatermark: storedTimestamp(
      row.oldest_source_watermark ?? row.source_watermark,
    ),
    latestObservedAt: storedTimestamp(row.latest_observed_at),
    metrics: row.metrics,
    metricsSha256: row.metrics_sha256,
    overallStatus: row.overall_status,
    externalWrites: Number(row.external_writes),
  };
}

function releaseRecord(row, summary, {
  created,
  catalogVersion,
  catalogSha256,
} = {}) {
  return {
    releaseId: String(row.release_id),
    catalogVersion: row.catalog_version ?? catalogVersion,
    catalogSha256: row.catalog_sha256 ?? catalogSha256,
    ...summary,
    created,
    active: row.active === true,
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

export class ObservabilityPlatformService {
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
        'Observability platform service requires PostgreSQL pool',
      );
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Observability platform service dependency invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
  }

  async publishMetricCatalog(catalog = OBSERVABILITY_METRIC_CATALOG) {
    validateObservabilityMetricCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const summary = observabilityMetricCatalogSummary(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_version, catalog_sha256, active
           FROM observability_platform.metric_catalog_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error(
            'Observability metric catalog version content changed',
          );
        }
        return releaseRecord(existing, summary, { created: false });
      }
      await client.query(
        `UPDATE observability_platform.metric_catalog_release
            SET active = false, superseded_at = $1
          WHERE active = true`,
        [checkedTimestamp(this.now(), 'Observability catalog time')],
      );
      const releaseId = requireUuid(
        this.id(),
        'Observability metric catalog release id',
      );
      const inserted = (await client.query(
        `INSERT INTO observability_platform.metric_catalog_release (
             release_id, catalog_version, catalog_sha256,
             metric_count, read_only_metric_count,
             external_write_metric_count, catalog, active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, true)
         RETURNING release_id, catalog_version, catalog_sha256,
                   metric_count, read_only_metric_count,
                   external_write_metric_count, active`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          summary.metricCount,
          summary.readOnlyMetricCount,
          summary.externalWriteMetricCount,
          JSON.stringify(catalog),
        ],
      )).rows[0];
      return releaseRecord(inserted, summary, { created: true });
    });
  }

  async captureSnapshot({
    catalog = OBSERVABILITY_METRIC_CATALOG,
    capturedAt = this.now(),
  } = {}) {
    validateObservabilityMetricCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const observedAt = checkedTimestamp(
      capturedAt,
      'Observability capture time',
    );
    return transaction(this.pool, async (client) => {
      const activeCatalog = (await client.query(
        `SELECT catalog_version, catalog_sha256, metric_count
           FROM observability_platform.metric_catalog_release
          WHERE active = true
          LIMIT 1
          FOR SHARE`,
      )).rows[0];
      if (
        !activeCatalog
        || activeCatalog.catalog_version !== catalog.catalogVersion
        || activeCatalog.catalog_sha256 !== catalogSha256
        || Number(activeCatalog.metric_count) !== catalog.metrics.length
      ) {
        throw new Error('Observability metric catalog not active');
      }
      const observationRow = (await client.query(
        CAPTURE_HEALTH_SQL,
        [
          observedAt,
          catalog.scope.region,
          catalog.scope.shopIds[0],
        ],
      )).rows[0];
      if (!observationRow) {
        throw new Error('Observability health query returned no row');
      }
      const calculated = calculateObservationMetrics(observationRow, {
        catalog,
        capturedAt: observedAt,
      });
      const metricsCanonical = canonicalJson(calculated.metrics);
      const metricsSha256 = sha256Json(calculated.metrics);
      const snapshotId = requireUuid(
        this.id(),
        'Observability snapshot id',
      );
      const inserted = (await client.query(
        `INSERT INTO observability_platform.health_snapshot (
             snapshot_id, catalog_version, catalog_sha256, captured_at,
             source_watermark, latest_observed_at, metrics,
             metrics_canonical, metrics_sha256, overall_status,
             external_writes
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, $7::jsonb,
             $8, $9, $10, 0
         )
         RETURNING snapshot_id, catalog_version, catalog_sha256,
                   captured_at, source_watermark, latest_observed_at,
                   metrics, metrics_sha256, overall_status, external_writes`,
        [
          snapshotId,
          catalog.catalogVersion,
          catalogSha256,
          calculated.capturedAt,
          calculated.sourceWatermark,
          calculated.latestObservedAt,
          JSON.stringify(calculated.metrics),
          metricsCanonical,
          metricsSha256,
          calculated.overallStatus,
        ],
      )).rows[0];
      return {
        ...snapshotRecord(inserted),
        oldestSourceWatermark: calculated.oldestSourceWatermark,
      };
    });
  }

  async latestSnapshot() {
    const row = (await this.pool.query(
      `SELECT snapshot_id, catalog_version, catalog_sha256, captured_at,
              source_watermark, latest_observed_at, metrics,
              metrics_sha256, overall_status, external_writes
         FROM observability_platform.health_snapshot
        ORDER BY captured_at DESC, snapshot_id DESC
        LIMIT 1`,
    )).rows[0];
    return row ? snapshotRecord(row) : null;
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT count(*)
             FROM observability_platform.metric_catalog_release
            WHERE active = true) AS active_catalog_releases,
          (SELECT catalog_version
             FROM observability_platform.metric_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_version,
          (SELECT count(*)
             FROM observability_platform.metric_catalog_release) AS releases,
          (SELECT count(*)
             FROM observability_platform.health_snapshot) AS snapshots,
          (SELECT count(*)
             FROM observability_platform.health_snapshot
            WHERE external_writes <> 0) AS external_write_snapshots,
          (SELECT overall_status
             FROM observability_platform.health_snapshot
            ORDER BY captured_at DESC, snapshot_id DESC
            LIMIT 1) AS latest_overall_status,
          (SELECT captured_at
             FROM observability_platform.health_snapshot
            ORDER BY captured_at DESC, snapshot_id DESC
            LIMIT 1) AS latest_captured_at`,
    )).rows[0];
    return {
      activeCatalogReleases: count(
        row.active_catalog_releases,
        'active_catalog_releases',
      ),
      activeCatalogVersion: row.active_catalog_version ?? null,
      releases: count(row.releases, 'observability_releases'),
      snapshots: count(row.snapshots, 'observability_snapshots'),
      externalWriteSnapshots: count(
        row.external_write_snapshots,
        'external_write_snapshots',
      ),
      latestOverallStatus: row.latest_overall_status ?? null,
      latestCapturedAt: storedTimestamp(row.latest_captured_at),
    };
  }

  async verify() {
    const row = (await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'observability_platform_001_foundation'
          ) AS migration_present,
          (SELECT count(*)::int
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'observability_platform'
              AND c.relkind IN ('r', 'p')
              AND c.relname = ANY($1::text[])) AS required_table_count,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'observability_platform'
               AND c.relname = 'metric_catalog_release'
               AND t.tgname = 'observability_metric_catalog_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS metric_catalog_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'observability_platform'
               AND c.relname = 'health_snapshot'
               AND t.tgname = 'observability_snapshot_guard'
               AND t.tgisinternal = false
               AND t.tgenabled <> 'D'
          ) AS snapshot_append_only_guard_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'observability_platform'
               AND c.relname = 'health_snapshot'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%external_writes = 0%'
          ) AS zero_write_constraint_present,
          EXISTS (
            SELECT 1
              FROM pg_indexes
             WHERE schemaname = 'observability_platform'
               AND tablename = 'metric_catalog_release'
               AND indexname = 'observability_metric_catalog_active_idx'
               AND indexdef LIKE '%WHERE (active = true)%'
          ) AS single_active_catalog_index_present`,
      [[
        'metric_catalog_release',
        'health_snapshot',
      ]],
    )).rows[0];
    const tablesPresent = Number(row.required_table_count) === 2;
    const stats = tablesPresent ? await this.snapshot() : {
      activeCatalogReleases: 0,
      activeCatalogVersion: null,
      releases: 0,
      snapshots: 0,
      externalWriteSnapshots: 0,
      latestOverallStatus: null,
      latestCapturedAt: null,
    };
    const checks = {
      migrationPresent: row.migration_present === true,
      requiredTablesPresent: tablesPresent,
      metricCatalogGuardPresent:
        row.metric_catalog_guard_present === true,
      snapshotAppendOnlyGuardPresent:
        row.snapshot_append_only_guard_present === true,
      zeroExternalWriteConstraintPresent:
        row.zero_write_constraint_present === true,
      singleActiveCatalogIndexPresent:
        row.single_active_catalog_index_present === true,
      singleActiveCatalog: stats.activeCatalogReleases === 1,
      noExternalWriteSnapshots: stats.externalWriteSnapshots === 0,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      schemaVersion: 'observability-platform-verification.v1',
      checks,
      snapshot: stats,
    };
  }
}
