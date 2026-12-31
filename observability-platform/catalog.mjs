import { assertNoCredentialFields } from '../lib/control-plane-contracts.mjs';
import { sha256Json } from '../lib/domain-crypto.mjs';

const CATALOG_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const METRIC_ID = /^[a-z][a-z0-9_]{2,79}$/;
const DOMAIN = /^[a-z][a-z0-9_]{2,79}$/;
const FORBIDDEN_KEY =
  /^(?:sql|query|statement|rawSql|url|uri|endpoint|webhook|callbackUrl|externalAction|action|command|mutation|shell)$/i;
const UNSAFE_TEXT =
  /https?:\/\/|(?:^|\s)(?:select|insert|update|delete|drop|alter|create)\s+/i;
const SG_SINGLE_SHOP_IDS = Object.freeze(['8647084055408379024']);

export const METRIC_IDS = Object.freeze([
  'data_ingestion_freshness',
  'data_open_quality_issues',
  'source_connector_health',
  'schedule_runtime_health',
  'business_open_backlog',
  'business_pending_approvals',
  'business_queued_dispatches',
  'operations_open_cases',
  'operations_risky_results',
  'control_plane_worker_health',
  'agent_workforce_health',
  'knowledge_review_backlog',
]);

export const OBSERVABILITY_SOURCE_TABLES = Object.freeze([
  'meta.ingestion_run',
  'meta.api_response',
  'meta.collection_cursor',
  'quality.issue',
  'source_platform.connector_catalog_release',
  'source_platform.connector_run',
  'scheduling_platform.task_catalog_release',
  'scheduling_platform.task_run',
  'business_platform.signal',
  'business_platform.business_card',
  'business_platform.approval_request',
  'business_platform.dispatch_outbox',
  'business_platform.result_receipt',
  'business_platform.safety_event',
  'tool_factory.execution_job',
  'tool_factory.result_outbox',
  'operations.signal',
  'operations.case_file',
  'ops.control_plane_worker_run',
  'intelligence.knowledge_review_proposal',
  'intelligence.policy_release',
  'agent_platform.workforce_catalog_release',
  'agent_platform.agent_run',
  'agent_platform.proposal',
  'agent_platform.capability_run',
]);

const TABLE_SET = new Set(OBSERVABILITY_SOURCE_TABLES);
const METRIC_ID_SET = new Set(METRIC_IDS);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function assertNoForbiddenCatalogFields(value, path = 'metricCatalog') {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoForbiddenCatalogFields(child, `${path}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Observability catalog field forbidden: ${path}.${key}`);
    }
    assertNoForbiddenCatalogFields(child, `${path}.${key}`);
  }
}

function assertSafeCatalogText(value, path = 'metricCatalog') {
  if (typeof value === 'string') {
    if (
      value.length === 0
      || value.length > 300
      || /[\u0000-\u001f\u007f]/.test(value)
      || UNSAFE_TEXT.test(value)
    ) {
      throw new Error(`Observability catalog text invalid: ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertSafeCatalogText(child, `${path}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    assertSafeCatalogText(child, `${path}.${key}`);
  }
}

function validThreshold(value) {
  if (!plainObject(value) || Object.keys(value).length === 0) return false;
  return Object.values(value).every((entry) => (
    Number.isSafeInteger(entry) && entry >= 0
  ));
}

function metric({
  metricId,
  domain,
  title,
  unit,
  severityRule,
  sourceRefs,
  threshold,
}) {
  return {
    metricId,
    domain,
    title,
    unit,
    severityRule,
    sourceRefs,
    threshold,
    readOnly: true,
    externalWriteAllowed: false,
  };
}

export const OBSERVABILITY_METRIC_CATALOG = deepFreeze({
  schemaVersion: 'observability-metric-catalog.v1',
  catalogVersion: '2026-12-31.1',
  scope: {
    region: 'SG',
    shopIds: [...SG_SINGLE_SHOP_IDS],
  },
  readOnly: true,
  externalWriteAllowed: false,
  networkAccessAllowed: false,
  arbitrarySqlAllowed: false,
  rawPayloadAllowed: false,
  metrics: [
    metric({
      metricId: 'data_ingestion_freshness',
      domain: 'data_platform',
      title: 'Latest successful ingestion freshness',
      unit: 'seconds',
      severityRule: 'freshness_age_and_collection_failures',
      sourceRefs: [
        'meta.ingestion_run',
        'meta.api_response',
        'meta.collection_cursor',
      ],
      threshold: {
        degradedAfterSeconds: 93_600,
        criticalAfterSeconds: 180_000,
      },
    }),
    metric({
      metricId: 'data_open_quality_issues',
      domain: 'data_platform',
      title: 'Open data quality issues',
      unit: 'count',
      severityRule: 'critical_on_error_issue_else_degraded_on_open_issue',
      sourceRefs: ['quality.issue'],
      threshold: { degradedAt: 1, criticalErrorCount: 1 },
    }),
    metric({
      metricId: 'source_connector_health',
      domain: 'source_platform',
      title: 'Source connector catalog and recent runs',
      unit: 'count',
      severityRule: 'critical_on_catalog_boundary_or_external_write_else_recent_failures',
      sourceRefs: [
        'source_platform.connector_catalog_release',
        'source_platform.connector_run',
      ],
      threshold: { degradedFailedRuns: 1 },
    }),
    metric({
      metricId: 'schedule_runtime_health',
      domain: 'scheduling_platform',
      title: 'Schedule catalog and recent task runs',
      unit: 'count',
      severityRule: 'critical_on_catalog_boundary_or_external_write_else_recent_failures',
      sourceRefs: [
        'scheduling_platform.task_catalog_release',
        'scheduling_platform.task_run',
      ],
      threshold: { degradedFailedRuns: 1 },
    }),
    metric({
      metricId: 'business_open_backlog',
      domain: 'business_platform',
      title: 'Signals and open business cards',
      unit: 'count',
      severityRule: 'critical_on_overdue_or_stale_backlog_else_degraded_on_backlog',
      sourceRefs: [
        'business_platform.signal',
        'business_platform.business_card',
      ],
      threshold: {
        degradedAt: 1,
        criticalBacklogAgeSeconds: 86_400,
      },
    }),
    metric({
      metricId: 'business_pending_approvals',
      domain: 'business_platform',
      title: 'Pending approval requests',
      unit: 'count',
      severityRule: 'critical_on_expired_or_stale_approval_else_degraded_on_pending',
      sourceRefs: ['business_platform.approval_request'],
      threshold: {
        degradedAt: 1,
        criticalApprovalAgeSeconds: 86_400,
      },
    }),
    metric({
      metricId: 'business_queued_dispatches',
      domain: 'business_platform',
      title: 'Queued business dispatches',
      unit: 'count',
      severityRule: 'critical_on_stale_dispatch_else_degraded_on_queue',
      sourceRefs: ['business_platform.dispatch_outbox'],
      threshold: {
        degradedAt: 1,
        criticalDispatchAgeSeconds: 3_600,
      },
    }),
    metric({
      metricId: 'operations_open_cases',
      domain: 'operations_platform',
      title: 'Open operations cases and safety events',
      unit: 'count',
      severityRule: 'critical_on_safety_event_or_stale_case_else_degraded_on_open_case',
      sourceRefs: [
        'operations.case_file',
        'business_platform.safety_event',
      ],
      threshold: {
        degradedAt: 1,
        criticalCaseAgeSeconds: 86_400,
      },
    }),
    metric({
      metricId: 'operations_risky_results',
      domain: 'operations_platform',
      title: 'Risky tool and business results',
      unit: 'count',
      severityRule: 'critical_on_risky_receipt_or_blocked_job_else_degraded_on_delivery_gap',
      sourceRefs: [
        'business_platform.result_receipt',
        'tool_factory.execution_job',
        'tool_factory.result_outbox',
        'operations.signal',
      ],
      threshold: {
        criticalRiskyReceiptCount: 1,
        criticalBlockedJobCount: 1,
        degradedUndeliveredCount: 1,
      },
    }),
    metric({
      metricId: 'control_plane_worker_health',
      domain: 'control_plane',
      title: 'Control-plane worker recent health',
      unit: 'count',
      severityRule: 'critical_on_unrecovered_or_stuck_worker_else_degraded_on_historical_failures',
      sourceRefs: ['ops.control_plane_worker_run'],
      threshold: {
        criticalUnrecoveredFailedRuns: 1,
        criticalStuckRuns: 1,
        degradedHistoricalFailedRuns: 1,
      },
    }),
    metric({
      metricId: 'agent_workforce_health',
      domain: 'agent_platform',
      title: 'Agent workforce registry, proposal and capability run health',
      unit: 'count',
      severityRule: 'critical_on_registry_boundary_or_external_write_else_recent_failure',
      sourceRefs: [
        'agent_platform.workforce_catalog_release',
        'agent_platform.agent_run',
        'agent_platform.proposal',
        'agent_platform.capability_run',
      ],
      threshold: {
        degradedFailedRuns: 1,
        criticalExpiredCapabilityRuns: 1,
        criticalCapabilityExternalWrites: 1,
        maxActiveCatalogs: 1,
      },
    }),
    metric({
      metricId: 'knowledge_review_backlog',
      domain: 'intelligence_platform',
      title: 'Knowledge review backlog',
      unit: 'count',
      severityRule: 'critical_on_overdue_review_else_degraded_on_open_review',
      sourceRefs: ['intelligence.knowledge_review_proposal'],
      threshold: { degradedAt: 1, criticalOverdueCount: 1 },
    }),
  ],
});

export const OBSERVABILITY_METRIC_CATALOG_SHA256 =
  sha256Json(OBSERVABILITY_METRIC_CATALOG);

export function validateObservabilityMetricCatalog(
  catalog = OBSERVABILITY_METRIC_CATALOG,
) {
  if (
    !plainObject(catalog)
    || catalog.schemaVersion !== 'observability-metric-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.catalogVersion)
    || !Array.isArray(catalog.metrics)
    || catalog.metrics.length !== METRIC_IDS.length
  ) {
    throw new Error('Observability metric catalog invalid');
  }
  assertNoCredentialFields(catalog, 'metricCatalog');
  assertNoForbiddenCatalogFields(catalog);
  if (
    !plainObject(catalog.scope)
    || catalog.scope.region !== 'SG'
    || !Array.isArray(catalog.scope.shopIds)
    || catalog.scope.shopIds.length !== 1
    || catalog.scope.shopIds[0] !== SG_SINGLE_SHOP_IDS[0]
    || catalog.readOnly !== true
    || catalog.externalWriteAllowed !== false
    || catalog.networkAccessAllowed !== false
    || catalog.arbitrarySqlAllowed !== false
    || catalog.rawPayloadAllowed !== false
  ) {
    throw new Error('Observability metric catalog scope or read-only boundary invalid');
  }

  const seen = new Set();
  for (const candidate of catalog.metrics) {
    if (
      !plainObject(candidate)
      || typeof candidate.metricId !== 'string'
      || !METRIC_ID.test(candidate.metricId)
      || !METRIC_ID_SET.has(candidate.metricId)
      || seen.has(candidate.metricId)
      || typeof candidate.domain !== 'string'
      || !DOMAIN.test(candidate.domain)
      || typeof candidate.title !== 'string'
      || candidate.title.length < 3
      || candidate.title.length > 120
      || !['seconds', 'count'].includes(candidate.unit)
      || typeof candidate.severityRule !== 'string'
      || candidate.severityRule.length < 5
      || candidate.severityRule.length > 120
      || !Array.isArray(candidate.sourceRefs)
      || candidate.sourceRefs.length === 0
      || candidate.sourceRefs.some(
        (ref) => typeof ref !== 'string' || !TABLE_SET.has(ref),
      )
      || new Set(candidate.sourceRefs).size !== candidate.sourceRefs.length
      || !validThreshold(candidate.threshold)
      || candidate.readOnly !== true
      || candidate.externalWriteAllowed !== false
    ) {
      throw new Error(
        `Observability metric descriptor invalid: ${candidate?.metricId ?? 'unknown'}`,
      );
    }
    seen.add(candidate.metricId);
  }
  if (!METRIC_IDS.every((metricId) => seen.has(metricId))) {
    throw new Error('Observability metric catalog is incomplete');
  }
  assertSafeCatalogText(catalog);
  return catalog;
}

export function observabilityMetricCatalogSummary(
  catalog = OBSERVABILITY_METRIC_CATALOG,
) {
  validateObservabilityMetricCatalog(catalog);
  return {
    metricCount: catalog.metrics.length,
    readOnlyMetricCount: catalog.metrics.filter(
      (candidate) => candidate.readOnly === true,
    ).length,
    externalWriteMetricCount: catalog.metrics.filter(
      (candidate) => candidate.externalWriteAllowed !== false,
    ).length,
  };
}
