import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getPool } from './postgres.mjs';
import { getOpsStatus } from './ops-maintenance.mjs';
import { projectRoot } from './runtime.mjs';
import {
  SG_ADS_ADVERTISER_ID,
  SG_SHOP_ID,
} from './tiktok-ads-target.mjs';
import {
  COMMERCE_MODULE_NAMES,
  selectContentAuthorizationMetrics,
  selectFinanceCoverage,
} from './commerce-module-projection.mjs';
import {
  normalizeConnectionCoverage,
  wmsConnectionCoverageInternals,
} from './wms/core/connection-coverage.mjs';

export {
  selectContentAuthorizationMetrics,
  selectFinanceCoverage,
  selectOfficialAuthorizationState,
} from './commerce-module-projection.mjs';

const DEFAULT_OUTPUT_PATH = path.join(
  projectRoot,
  'reports',
  'ops-console',
  'index.html',
);
const [
  PRODUCT_MODULE_NAME,
  CONTENT_MODULE_NAME,
  ADS_MODULE_NAME,
  ORDER_FULFILLMENT_MODULE_NAME,
  INVENTORY_MODULE_NAME,
  CUSTOMER_SERVICE_MODULE_NAME,
  FINANCE_MODULE_NAME,
  OPERATIONS_MODULE_NAME,
] = COMMERCE_MODULE_NAMES;
const ADS_SHOP_BINDING_PATH = 'reports/SG-ads-shop-binding-v1.json';
const PARAMETER_CARD_PATH = 'pilot/SG-AD-PILOT-001/parameter-card.json';
const APPROVAL_PATHS = [
  {
    label: '开投审批',
    path: 'pilot/SG-AD-PILOT-001/approval-record.json',
  },
  {
    label: '创建暂停实体审批',
    path: 'pilot/SG-AD-PILOT-001/creation-approval-record.json',
  },
];

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatAge(seconds) {
  if (seconds === null || seconds === undefined) return 'unknown';
  const numeric = Number(seconds);
  if (!Number.isFinite(numeric)) return 'unknown';
  if (numeric < 60) return `${Math.floor(numeric)}s`;
  if (numeric < 3600) return `${Math.floor(numeric / 60)}m`;
  if (numeric < 86400) {
    return `${Math.floor(numeric / 3600)}h ${Math.floor((numeric % 3600) / 60)}m`;
  }
  return `${Math.floor(numeric / 86400)}d ${Math.floor((numeric % 86400) / 3600)}h`;
}

function formatDuration(startedAt, completedAt) {
  if (!startedAt || !completedAt) return '-';
  const milliseconds = new Date(completedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '-';
  if (milliseconds < 1000) return `${milliseconds}ms`;
  return `${(milliseconds / 1000).toFixed(1)}s`;
}

function formatMinor(minor) {
  const value = String(minor ?? '');
  if (!/^-?\d+$/.test(value)) return value || '-';
  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).padStart(3, '0');
  const whole = digits.slice(0, -2);
  const fraction = digits.slice(-2);
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

export function selectOfficialAccountRow(row) {
  if (!row) return null;
  return {
    advertiserId: row.advertiser_id ?? null,
    currency: row.currency ?? null,
    timeZone: row.timezone ?? null,
    displayTimeZone: row.display_timezone ?? null,
    status: row.account_status ?? null,
    fetchedAt: toIso(row.fetched_at),
  };
}

const WMS_DELIVERY_STATUSES = Object.freeze([
  'rejected',
  'queued',
  'processing',
  'processed',
  'failed',
  'ignored',
]);
const WMS_ACTION_STATUSES = Object.freeze([
  'queued',
  'processing',
  'completed',
  'failed',
  'ignored',
]);
const WMS_DETAIL_STATUSES = Object.freeze([
  'succeeded',
  'running',
  'failed',
  'partial',
]);

function wmsCountMap(statuses, rows) {
  const counts = Object.fromEntries(statuses.map((status) => [status, 0]));
  let total = 0;
  for (const row of rows ?? []) {
    const status = String(row.status ?? '');
    const count = Math.max(0, Number(row.count ?? 0));
    if (Object.hasOwn(counts, status) && Number.isFinite(count)) {
      counts[status] = count;
      total += count;
    }
  }
  return { ...counts, total };
}

function wmsSyncRun(row) {
  if (!row) return null;
  return {
    runId: String(row.run_id ?? ''),
    dataset: row.dataset ?? null,
    status: row.status ?? 'unknown',
    syncMode: row.sync_mode ?? null,
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    durationMs: row.duration_ms === null || row.duration_ms === undefined
      ? null
      : Number(row.duration_ms),
    pageCount: Number(row.page_count ?? 0),
    requestCount: Number(row.request_count ?? 0),
    recordCount: Number(row.record_count ?? 0),
    insertedCount: Number(row.inserted_count ?? 0),
    unchangedCount: Number(row.unchanged_count ?? 0),
    failedCount: Number(row.failed_count ?? 0),
    completePagination: row.complete_pagination === true,
  };
}

function wmsReconciliationRun(row) {
  if (!row) return null;
  return {
    runId: String(row.reconciliation_run_id ?? ''),
    kind: row.reconciliation_kind ?? null,
    status: row.status ?? 'unknown',
    windowStart: toIso(row.window_start),
    windowEnd: toIso(row.window_end),
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    matchedCount: Number(row.matched_count ?? 0),
    differenceCount: Number(row.difference_count ?? 0),
    unmatchedCount: Number(row.unmatched_count ?? 0),
  };
}

function wmsMaintenanceRun(row) {
  if (!row) return null;
  const health = row.health_summary ?? {};
  const mapping = row.mapping_summary ?? {};
  return {
    runId: String(row.maintenance_run_id ?? ''),
    triggerSource: row.trigger_source ?? null,
    status: row.status ?? 'unknown',
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    durationMs: nullableInteger(row.duration_ms),
    collectionOk: row.collection_summary?.ok === true,
    reconciliationOk: row.reconciliation_summary?.ok === true,
    findingCount: Number(health.findingCount ?? 0),
    detailBacklog: Number(health.detailBacklog ?? 0),
    rootMismatchDatasets: Number(health.rootMismatchDatasets ?? 0),
    errorPresent: row.error_summary !== null && row.error_summary !== undefined,
    mapping: {
      skuProposedCount: Number(mapping.skuProposedCount ?? 0),
      orderProposedCount: Number(mapping.orderProposedCount ?? 0),
      packageProposedCount: Number(mapping.packageProposedCount ?? 0),
      backfilledCount: Number(mapping.backfilledCount ?? 0),
      coverage: normalizeConnectionCoverage(mapping.coverage),
    },
  };
}

function wmsWorkOrder(row) {
  return {
    workOrderId: row.work_order_id ?? null,
    severity: row.severity ?? null,
    category: row.category ?? null,
    title: row.title ?? null,
    status: row.status ?? 'unknown',
    detectedAt: toIso(row.detected_at),
    lastSeenAt: toIso(row.last_seen_at),
    occurrenceCount: Number(row.occurrence_count ?? 0),
  };
}

export function selectWmsProjection(input = {}) {
  const account = (input.accounts ?? [])[0] ?? {};
  const reconciliationSource = input.reconciliations?.length
    ? input.reconciliations
    : input.reconciliation
      ? [input.reconciliation]
      : [];
  const reconciliations = reconciliationSource
    .map(wmsReconciliationRun)
    .sort((left, right) =>
      String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')),
    );
  const datasets = (input.datasets ?? [])
    .map((row) => ({
      dataset: String(row.dataset ?? ''),
      rowCount: Math.max(0, Number(row.row_count ?? 0)),
    }))
    .filter((row) => row.dataset.length > 0)
    .sort((left, right) => left.dataset.localeCompare(right.dataset));
  const latestByMode = new Map(
    (input.latestSync ?? []).map((row) => [row.sync_mode, row]),
  );
  const latestSnapshot = wmsSyncRun(latestByMode.get('full'));
  const latestDetail = wmsSyncRun(latestByMode.get('detail_refresh'));
  const detailProgress = wmsCountMap(
    WMS_DETAIL_STATUSES,
    (input.detailProgress ?? []).map((row) => ({
      status: row.status,
      count: row.count,
    })),
  );
  const mapping = (input.mappingCounts ?? [])[0] ?? {};
  const latestMaintenance = wmsMaintenanceRun(input.latestMaintenance);
  const latestCoverage =
    latestMaintenance?.mapping?.coverage ?? normalizeConnectionCoverage({});
  const liveAuthorityCoverage = input.authorityCoverage
    ? normalizeConnectionCoverage({
        inventoryAuthority: input.authorityCoverage,
      }).inventoryAuthority
    : latestCoverage.inventoryAuthority;
  return {
    accounts: {
      total: Number(account.total_count ?? 0),
      enabled: Number(account.enabled_count ?? 0),
    },
    datasets,
    datasetTotal: datasets.reduce(
      (total, dataset) => total + dataset.rowCount,
      0,
    ),
    latestSnapshot,
    latestDetail,
    detailProgress,
    skuMappings: {
      proposed: Number(mapping.sku_proposed_count ?? 0),
      approved: Number(mapping.sku_approved_count ?? 0),
      rejected: Number(mapping.sku_rejected_count ?? 0),
      retired: Number(mapping.sku_retired_count ?? 0),
    },
    warehouseMappings: {
      proposed: Number(mapping.warehouse_proposed_count ?? 0),
      approved: Number(mapping.warehouse_approved_count ?? 0),
      rejected: Number(mapping.warehouse_rejected_count ?? 0),
      retired: Number(mapping.warehouse_retired_count ?? 0),
    },
    authority: {
      proposed: Number(mapping.authority_proposed_count ?? 0),
      approved: Number(mapping.authority_approved_count ?? 0),
      rejected: Number(mapping.authority_rejected_count ?? 0),
      retired: Number(mapping.authority_retired_count ?? 0),
    },
    orderLinks: {
      proposed: Number(mapping.order_link_proposed_count ?? 0),
      approved: Number(mapping.order_link_approved_count ?? 0),
      rejected: Number(mapping.order_link_rejected_count ?? 0),
      retired: Number(mapping.order_link_retired_count ?? 0),
    },
    packageLinks: {
      proposed: Number(mapping.package_link_proposed_count ?? 0),
      approved: Number(mapping.package_link_approved_count ?? 0),
      rejected: Number(mapping.package_link_rejected_count ?? 0),
      retired: Number(mapping.package_link_retired_count ?? 0),
    },
    connectionCoverage: {
      ...latestCoverage,
      inventoryAuthority: liveAuthorityCoverage,
    },
    reconciliation: reconciliations[0] ?? null,
    reconciliations,
    webhookDeliveries: wmsCountMap(
      WMS_DELIVERY_STATUSES,
      input.webhookDeliveries ?? [],
    ),
    webhookActions: wmsCountMap(
      WMS_ACTION_STATUSES,
      input.webhookActions ?? [],
    ),
    latestMaintenance,
    openWorkOrders: (input.openWorkOrders ?? []).map(wmsWorkOrder),
  };
}

export function selectIncrementalCollectionStates(rows) {
  return rows
    .filter(
      (row) => String(row.advertiser_id ?? '') === SG_ADS_ADVERTISER_ID,
    )
    .map((row) => ({
      scopeKey: row.scope_key,
      advertiserId: row.advertiser_id,
      toolName: row.tool_name,
      lastAttemptAt: toIso(row.last_attempt_at),
      lastSuccessAt: toIso(row.last_success_at),
      lastReconcileSuccessAt: toIso(row.last_reconcile_success_at),
      lastSuccessBusinessDate: row.last_success_business_date
        ? String(row.last_success_business_date).slice(0, 10)
        : null,
      windowStart: row.last_window_start
        ? String(row.last_window_start).slice(0, 10)
        : null,
      windowEnd: row.last_window_end
        ? String(row.last_window_end).slice(0, 10)
        : null,
      lastRunId: row.last_run_id,
      consecutiveFailures: row.consecutive_failures,
      hasLastError: row.has_last_error === true,
    }));
}

export function selectApprovalRecord({
  label,
  recordPath,
  fileSha256,
  parameterCardSha256,
  record,
}) {
  const approvedHash = record?.approved_parameter_card_sha256 ?? null;
  return {
    label,
    recordPath,
    fileSha256,
    stage: record?.approval_stage ?? 'launch_and_spend',
    status: record?.status ?? 'unknown',
    approvedParameterCardSha256: approvedHash,
    bindsCurrentParameterCard:
      approvedHash !== null && approvedHash === parameterCardSha256,
    currency: record?.launch_limits?.currency ?? null,
    authorizedMaxCashSpendMinor:
      record?.launch_limits?.authorized_max_cash_spend_minor ?? null,
  };
}

export function selectIdentityCollectionRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id ?? null,
    command: row.command ?? null,
    status: row.status ?? 'unknown',
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    duration: formatDuration(row.started_at, row.completed_at),
    errorPresent: row.error_present === true,
    discoveredIdentityCount: Number(row.discovered_identity_count ?? 0),
    attemptedIdentityCount: Number(row.attempted_identity_count ?? 0),
    successResponseCount: Number(row.success_response_count ?? 0),
    failedResponseCount: Number(row.failed_response_count ?? 0),
    latestResponseAt: toIso(row.latest_response_at),
  };
}

function nullableInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function nullableDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function booleanTrue(value) {
  return value === true || value === 'true';
}

export function selectAdsWorkflowProjection({
  plans = [],
  dailyReports = [],
  weeklyReports = [],
  controlRequests = [],
  controlReviews = [],
} = {}) {
  return {
    plans: plans.map((row) => ({
      planId: row.plan_id,
      operation: row.operation,
      state: row.state ?? 'unknown',
      executionState: row.execution_state ?? null,
      campaignId:
        row.external_campaign_id ??
        row.campaign_id ??
        row.target_campaign_id ??
        null,
      cashCapMinor: nullableInteger(row.cash_cap_minor),
      approvalId: row.approval_id ?? null,
      approvedCapMinor: nullableInteger(row.approved_cap_minor),
      approvedAt: nullableDate(row.approved_at),
      expiresAt: nullableDate(row.expires_at),
      hasExecutionError: booleanTrue(row.has_execution_error),
      createdAt: nullableDate(row.created_at),
      updatedAt: nullableDate(row.updated_at),
    })),
    dailyReports: dailyReports.map((row) => ({
      reportId: row.report_id,
      reportSha256: row.report_sha256
        ? String(row.report_sha256).trim()
        : null,
      planId: row.plan_id,
      campaignId: row.campaign_id,
      businessDate: row.business_date
        ? String(row.business_date).slice(0, 10)
        : null,
      decision: row.decision ?? 'unknown',
      observedCashSpendMinor: nullableInteger(
        row.observed_cash_spend_minor,
      ),
      stopPlanId: row.stop_plan_id ?? null,
      createdAt: nullableDate(row.created_at),
    })),
    weeklyReports: weeklyReports.map((row) => ({
      weeklyReportId: row.weekly_report_id,
      weeklyReportSha256: row.weekly_report_sha256
        ? String(row.weekly_report_sha256).trim()
        : null,
      planId: row.plan_id,
      campaignId: row.campaign_id,
      periodStart: row.period_start
        ? String(row.period_start).slice(0, 10)
        : null,
      periodEnd: row.period_end
        ? String(row.period_end).slice(0, 10)
        : null,
      decision: row.decision ?? row.guardrail?.decision ?? 'unknown',
      cashStatus:
        row.cash_status ?? row.cash_reconciliation?.status ?? 'unknown',
      verifiedCashTotalMinor: nullableInteger(
        row.verified_cash_total_minor ??
          row.guardrail?.verified_cash_total_minor,
      ),
      daysPresent: nullableInteger(
        row.days_present ?? row.coverage?.days_present,
      ),
      gaps: Array.isArray(row.gaps) ? [...row.gaps] : [],
      createdAt: nullableDate(row.created_at),
    })),
    controlRequests: controlRequests.map((row) => ({
      controlRequestId: row.control_request_id,
      controlRequestSha256: row.control_request_sha256
        ? String(row.control_request_sha256).trim()
        : null,
      planId: row.plan_id,
      campaignId: row.campaign_id,
      weeklyReportId: row.weekly_report_id,
      action: row.action,
      materializedStopPlanId: row.materialized_stop_plan_id ?? null,
      approvalIsWriteAuthorization:
        booleanTrue(row.approval_is_write_authorization),
      materializationSupportedAfterApproval:
        booleanTrue(row.materialization_supported_after_approval),
      plannedOfficialTool: row.planned_official_tool ?? null,
      plannedOperationStatus: row.planned_operation_status ?? null,
      policyBlockers: Array.isArray(row.policy_blockers)
        ? [...row.policy_blockers]
        : [],
      requestedAt: nullableDate(row.requested_at),
      reviewId: row.review_id ?? null,
      reviewDecision: row.review_decision ?? null,
      reviewedAt: nullableDate(row.reviewed_at),
      createdAt: nullableDate(row.created_at),
    })),
    controlReviews: controlReviews.map((row) => ({
      reviewId: row.review_id,
      reviewSha256: row.review_sha256
        ? String(row.review_sha256).trim()
        : null,
      controlRequestId: row.control_request_id,
      action: row.action,
      decision: row.decision,
      approvalIsWriteAuthorization:
        booleanTrue(row.approval_is_write_authorization),
      reviewedAt: nullableDate(row.reviewed_at),
      createdAt: nullableDate(row.created_at),
    })),
  };
}

async function loadApprovalRecords() {
  const parameterBytes = await fs.readFile(
    path.join(projectRoot, PARAMETER_CARD_PATH),
  );
  const parameterCardSha256 = sha256(parameterBytes);
  const approvals = [];
  for (const approval of APPROVAL_PATHS) {
    const fullPath = path.join(projectRoot, approval.path);
    const bytes = await fs.readFile(fullPath);
    const record = JSON.parse(new TextDecoder().decode(bytes));
    approvals.push(
      selectApprovalRecord({
        label: approval.label,
        recordPath: approval.path,
        fileSha256: sha256(bytes),
        parameterCardSha256,
        record,
      }),
    );
  }
  return { parameterCardSha256, approvals };
}

async function loadShopAdsBinding() {
  const fullPath = path.join(projectRoot, ADS_SHOP_BINDING_PATH);
  try {
    const bytes = await fs.readFile(fullPath);
    const report = JSON.parse(new TextDecoder().decode(bytes));
    return {
      ...report,
      reportPath: ADS_SHOP_BINDING_PATH,
      reportFileSha256: sha256(bytes),
      available: true,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        available: false,
        reportPath: ADS_SHOP_BINDING_PATH,
        reportFileSha256: null,
        binding_status: 'blocked',
        s7_blocked: true,
        block_reasons: ['official_binding_report_missing'],
        official_lists: [],
      };
    }
    throw error;
  }
}

export async function getOpsConsoleModel() {
  const pool = getPool();
  const generatedAt = new Date().toISOString();
  const status = await getOpsStatus();
  const commands = [
    ...new Set(
      status.streams
        .map((stream) => stream.collector_command)
        .filter(Boolean),
    ),
  ];
  const identityStream = status.streams.find(
    (stream) => stream.stream_key === 'ads.account.identity_videos',
  );
  const skuIdentityStream = status.streams.find(
    (stream) => stream.stream_key === 'shop.sg.skus',
  );
  const [
    incremental,
    changes,
    recentRuns,
    officialAccount,
    approvalData,
    shopAdsBinding,
    identityRun,
    workflowPlans,
    workflowDailyReports,
    workflowWeeklyReports,
    workflowControlRequests,
    workflowControlReviews,
    contentAuthorizationCoverage,
    financeCoverage,
    wmsAccounts,
    wmsDatasets,
    wmsLatestSync,
    wmsDetailProgress,
    wmsMappingCounts,
    wmsReconciliation,
    wmsWebhookDeliveries,
    wmsWebhookActions,
    wmsMaintenance,
    wmsWorkOrders,
    wmsProviders,
  ] = await Promise.all([
    pool.query(
      `SELECT scope_key, advertiser_id, tool_name, last_attempt_at,
              last_success_at, last_reconcile_success_at,
              last_success_business_date, last_window_start, last_window_end,
              last_run_id::text AS last_run_id, consecutive_failures,
              last_error IS NOT NULL AS has_last_error
         FROM ads.incremental_collection_state
        WHERE advertiser_id = $1
        ORDER BY tool_name, scope_key`,
      [SG_ADS_ADVERTISER_ID],
    ),
    pool.query(
      `SELECT stream_key, count(*)::int AS transitions,
              min(current_first_seen_at) AS first_change_at,
              max(current_first_seen_at) AS last_change_at
         FROM ops.change_event
        WHERE current_first_seen_at >= now() - interval '24 hours'
        GROUP BY stream_key
        ORDER BY transitions DESC, stream_key`,
    ),
    commands.length === 0
      ? Promise.resolve({ rows: [] })
      : pool.query(
        `SELECT run_id::text, command, status, started_at, completed_at,
                (error_message IS NOT NULL) AS error_present
           FROM meta.ingestion_run
          WHERE command = ANY($1::text[])
          ORDER BY started_at DESC
          LIMIT 12`,
        [commands],
      ),
    pool.query(
      `SELECT payload->>'advertiser_id' AS advertiser_id,
              payload->>'currency' AS currency,
              payload->>'timezone' AS timezone,
              payload->>'display_timezone' AS display_timezone,
              payload->>'status' AS account_status,
              fetched_at
         FROM ads.official_record_version
        WHERE tool_name = 'advertiser_info_get'
          AND payload->>'advertiser_id' = $1
        ORDER BY fetched_at DESC
        LIMIT 1`,
      [SG_ADS_ADVERTISER_ID],
    ),
    loadApprovalRecords(),
    loadShopAdsBinding(),
    identityStream?.collector_command
      ? pool.query(
          `SELECT run_id::text, command, status, started_at, completed_at,
                  (error_message IS NOT NULL) AS error_present,
                  discovery.discovered_identity_count,
                  responses.attempted_identity_count,
                  responses.success_response_count,
                  responses.failed_response_count,
                  responses.latest_response_at
             FROM meta.ingestion_run run
             LEFT JOIN LATERAL (
               SELECT count(DISTINCT record_key)::int
                        AS discovered_identity_count
                 FROM ads.official_record_version
                WHERE tool_name = 'identity_get'
                  AND run_id = run.run_id
             ) discovery ON true
             LEFT JOIN LATERAL (
               SELECT count(
                        DISTINCT (
                          (r.query_params->>'identity_id') || ':' ||
                          (r.query_params->>'identity_type')
                        )
                      ) FILTER (WHERE r.api_code = 0)::int
                        AS attempted_identity_count,
                      count(*) FILTER (WHERE r.api_code = 0)::int
                        AS success_response_count,
                      count(*) FILTER (WHERE r.api_code <> 0)::int
                        AS failed_response_count,
                      max(r.fetched_at) AS latest_response_at
                 FROM meta.api_response r
                WHERE r.run_id = run.run_id
                  AND regexp_replace(r.endpoint, '^.*/', '') IN (
                    'identity_get',
                    'identity_video_get'
                  )
             ) responses ON true
            WHERE run.command = $1
            ORDER BY run.started_at DESC
            LIMIT 1`,
          [identityStream.collector_command],
        )
      : Promise.resolve({ rows: [] }),
    pool.query(
      `SELECT p.plan_id, p.operation, p.state,
              p.cash_cap_minor::text AS cash_cap_minor,
              p.created_at, p.updated_at,
              COALESCE(
                e.external_campaign_id,
                a.target_campaign_id,
                p.target_campaign_id
              ) AS campaign_id,
              e.external_campaign_id,
              e.state AS execution_state,
              (e.last_error IS NOT NULL) AS has_execution_error,
              a.approval_id,
              a.approved_cap_minor::text AS approved_cap_minor,
              a.approved_at, a.expires_at
         FROM ad_workflow.plan p
         LEFT JOIN ad_workflow.execution e ON e.plan_id = p.plan_id
         LEFT JOIN LATERAL (
           SELECT approval_id, approved_cap_minor, approved_at,
                  expires_at, target_campaign_id
             FROM ad_workflow.approval
            WHERE plan_id = p.plan_id
            ORDER BY approved_at DESC, approval_id DESC
            LIMIT 1
         ) a ON true
        ORDER BY p.created_at DESC, p.plan_id DESC
        LIMIT 25`,
    ),
    pool.query(
      `SELECT report_id, report_sha256, plan_id, campaign_id,
              business_date, decision, observed_cash_spend_minor::text
                AS observed_cash_spend_minor,
              stop_plan_id, created_at
         FROM ad_workflow.daily_report
        ORDER BY business_date DESC, created_at DESC, report_id DESC
        LIMIT 50`,
    ),
    pool.query(
      `SELECT weekly_report_id, weekly_report_sha256, plan_id, campaign_id,
              period_start, period_end,
              guardrail->>'decision' AS decision,
              cash_reconciliation->>'status' AS cash_status,
              guardrail->>'verified_cash_total_minor'
                AS verified_cash_total_minor,
              coverage->>'days_present' AS days_present,
              gaps, created_at
         FROM ad_workflow.weekly_report
        ORDER BY period_end DESC, created_at DESC, weekly_report_id DESC
        LIMIT 25`,
    ),
    pool.query(
      `SELECT r.control_request_id, r.control_request_sha256, r.plan_id,
              r.campaign_id, r.weekly_report_id, r.action,
              r.materialized_stop_plan_id, r.requested_at, r.created_at,
              r.request->'policy_evaluation'
                ->>'approval_is_write_authorization'
                AS approval_is_write_authorization,
              r.request->'policy_evaluation'
                ->>'materialization_supported_after_approval'
                AS materialization_supported_after_approval,
              r.request->'policy_evaluation'->>'planned_official_tool'
                AS planned_official_tool,
              r.request->'policy_evaluation'->>'planned_operation_status'
                AS planned_operation_status,
              r.request->'policy_evaluation'->'policy_blockers'
                AS policy_blockers,
              cr.review_id, cr.review_decision, cr.reviewed_at
         FROM ad_workflow.control_request r
         LEFT JOIN LATERAL (
           SELECT review_id, decision AS review_decision, reviewed_at
             FROM ad_workflow.control_review
            WHERE control_request_id = r.control_request_id
            ORDER BY reviewed_at DESC, review_id DESC
            LIMIT 1
         ) cr ON true
        ORDER BY r.requested_at DESC, r.control_request_id DESC
        LIMIT 50`,
    ),
    pool.query(
      `SELECT review_id, review_sha256, control_request_id, action,
              decision, approval_is_write_authorization,
              reviewed_at, created_at
         FROM ad_workflow.control_review
        ORDER BY reviewed_at DESC, review_id DESC
        LIMIT 50`,
    ),
    pool.query(
      `SELECT count(*)::int AS latest_record_count,
              count(*) FILTER (
                WHERE auth_info_present = true
                  AND ad_auth_status = 'AUTHORIZED'
              )::int AS authorized_count,
              count(*) FILTER (
                WHERE auth_info_present = true
                  AND ad_auth_status = 'NORESPONSE'
              )::int AS no_response_count,
              count(*) FILTER (
                WHERE auth_info_present = false
                   OR ad_auth_status IS NULL
              )::int AS unknown_auth_count,
              count(DISTINCT item_id)::int AS item_id_count,
              count(DISTINCT identity_id)::int AS identity_id_count,
              max(observed_at) AS latest_observed_at
         FROM ads.content_authorization_projection_v1
        WHERE advertiser_id = $1`,
      [SG_ADS_ADVERTISER_ID],
    ),
    pool.query(
      `SELECT count(*) FILTER (
                WHERE snapshot_kind = 'statement'
              )::int AS statement_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'transaction'
              )::int AS transaction_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'unsettled'
              )::int AS unsettled_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'payment'
              )::int AS payment_count,
              max(fetched_at) AS latest_fetched_at
         FROM (
           SELECT 'statement' AS snapshot_kind, fetched_at
             FROM core.finance_statement_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'transaction', fetched_at
             FROM core.finance_transaction_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'unsettled', fetched_at
             FROM core.finance_unsettled_transaction_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'payment', fetched_at
             FROM core.finance_payment_snapshot
            WHERE shop_id = $1
         ) AS finance_snapshots`,
      [SG_SHOP_ID],
    ),
    pool.query(
      `SELECT count(*)::int AS total_count,
              count(*) FILTER (WHERE enabled)::int AS enabled_count,
              (array_agg(source_account_id::text ORDER BY created_at)
                FILTER (WHERE enabled))[1] AS enabled_source_account_id
         FROM wms.source_account
        WHERE provider_code = 'boostware'`,
    ),
    pool.query(
      `SELECT dataset, count(*)::int AS row_count
         FROM (
           SELECT 'merchant'::text AS dataset
             FROM wms.merchant_current_v1
           UNION ALL
           SELECT 'warehouse'::text FROM wms.warehouse_current_v1
           UNION ALL
           SELECT 'item'::text FROM wms.item_current_v1
           UNION ALL
           SELECT 'inventory_balance'::text
             FROM wms.inventory_balance_current_v1
           UNION ALL
           SELECT 'inventory_lot'::text
             FROM wms.inventory_lot_current_v1
           UNION ALL
           SELECT 'inbound_order'::text
             FROM wms.inbound_order_current_v1
           UNION ALL
           SELECT 'inbound_line'::text
             FROM wms.inbound_line_current_v1
           UNION ALL
           SELECT 'receipt_line'::text
             FROM wms.receipt_line_current_v1
           UNION ALL
           SELECT 'outbound_order'::text
             FROM wms.outbound_order_current_v1
           UNION ALL
           SELECT 'outbound_line'::text
             FROM wms.outbound_line_current_v1
           UNION ALL
           SELECT 'shipment_package'::text
             FROM wms.shipment_package_current_v1
           UNION ALL
           SELECT 'shipment_package_line'::text
             FROM wms.shipment_package_line_current_v1
           UNION ALL
           SELECT 'tracking_event'::text
             FROM wms.tracking_event_current_v1
           UNION ALL
           SELECT 'return_order'::text
             FROM wms.return_order_current_v1
           UNION ALL
           SELECT 'return_line'::text
             FROM wms.return_line_current_v1
           UNION ALL
           SELECT 'return_receipt_line'::text
             FROM wms.return_receipt_line_current_v1
         ) AS current_wms_rows
        GROUP BY dataset
        ORDER BY dataset`,
    ),
    pool.query(
      `SELECT DISTINCT ON (sync_mode)
              run_id::text, dataset, status, sync_mode, started_at,
              completed_at,
              CASE
                WHEN completed_at IS NULL THEN NULL
                ELSE round(EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000)::bigint
              END AS duration_ms,
              page_count, request_count,
              record_count, inserted_count, unchanged_count, failed_count,
              complete_pagination
         FROM wms.sync_run
        WHERE sync_mode IN ('full', 'detail_refresh')
        ORDER BY sync_mode, started_at DESC`,
    ),
    pool.query(
      `SELECT status, count(*)::int AS count
         FROM wms.sync_run
        WHERE sync_mode = 'detail_refresh'
        GROUP BY status`,
    ),
    pool.query(
      `SELECT
          (SELECT count(*) FILTER (WHERE status = 'proposed')::int
             FROM wms.channel_catalog_mapping
            WHERE shop_id = $1) AS sku_proposed_count,
          (SELECT count(*) FILTER (WHERE status = 'approved')::int
             FROM wms.channel_catalog_mapping
            WHERE shop_id = $1) AS sku_approved_count,
          (SELECT count(*) FILTER (WHERE status = 'rejected')::int
             FROM wms.channel_catalog_mapping
            WHERE shop_id = $1) AS sku_rejected_count,
          (SELECT count(*) FILTER (WHERE status = 'retired')::int
             FROM wms.channel_catalog_mapping
            WHERE shop_id = $1) AS sku_retired_count,
          (SELECT count(*) FILTER (WHERE approval_status = 'proposed')::int
             FROM wms.warehouse_mapping
            WHERE provider_code = 'boostware') AS warehouse_proposed_count,
          (SELECT count(*) FILTER (WHERE approval_status = 'approved')::int
             FROM wms.warehouse_mapping
            WHERE provider_code = 'boostware') AS warehouse_approved_count,
          (SELECT count(*) FILTER (WHERE approval_status = 'rejected')::int
             FROM wms.warehouse_mapping
            WHERE provider_code = 'boostware') AS warehouse_rejected_count,
          (SELECT count(*) FILTER (WHERE approval_status = 'retired')::int
             FROM wms.warehouse_mapping
            WHERE provider_code = 'boostware') AS warehouse_retired_count,
          (SELECT count(*) FILTER (WHERE status = 'proposed')::int
             FROM wms.inventory_authority
            WHERE shop_id = $1) AS authority_proposed_count,
          (SELECT count(*) FILTER (WHERE status = 'approved')::int
             FROM wms.inventory_authority
            WHERE shop_id = $1) AS authority_approved_count,
          (SELECT count(*) FILTER (WHERE status = 'rejected')::int
             FROM wms.inventory_authority
            WHERE shop_id = $1) AS authority_rejected_count,
          (SELECT count(*) FILTER (WHERE status = 'retired')::int
             FROM wms.inventory_authority
            WHERE shop_id = $1) AS authority_retired_count,
          (SELECT count(*) FILTER (WHERE status = 'proposed')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'outbound_order'
              AND right_domain = 'tiktok'
              AND right_record_type = 'order') AS order_link_proposed_count,
          (SELECT count(*) FILTER (WHERE status = 'approved')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'outbound_order'
              AND right_domain = 'tiktok'
              AND right_record_type = 'order') AS order_link_approved_count,
          (SELECT count(*) FILTER (WHERE status = 'rejected')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'outbound_order'
              AND right_domain = 'tiktok'
              AND right_record_type = 'order') AS order_link_rejected_count,
          (SELECT count(*) FILTER (WHERE status = 'retired')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'outbound_order'
              AND right_domain = 'tiktok'
              AND right_record_type = 'order') AS order_link_retired_count,
          (SELECT count(*) FILTER (WHERE status = 'proposed')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'shipment_package'
              AND right_domain = 'tiktok'
              AND right_record_type = 'package') AS package_link_proposed_count,
          (SELECT count(*) FILTER (WHERE status = 'approved')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'shipment_package'
              AND right_domain = 'tiktok'
              AND right_record_type = 'package') AS package_link_approved_count,
          (SELECT count(*) FILTER (WHERE status = 'rejected')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'shipment_package'
              AND right_domain = 'tiktok'
              AND right_record_type = 'package') AS package_link_rejected_count,
          (SELECT count(*) FILTER (WHERE status = 'retired')::int
             FROM wms.external_record_link
            WHERE shop_id = $1
              AND left_domain = 'wms'
              AND left_record_type = 'shipment_package'
              AND right_domain = 'tiktok'
              AND right_record_type = 'package') AS package_link_retired_count`,
      [SG_SHOP_ID],
    ),
    pool.query(
      `SELECT reconciliation_run_id::text, reconciliation_kind, status,
              window_start, window_end, started_at, completed_at,
              matched_count, difference_count, unmatched_count
         FROM (
           SELECT DISTINCT ON (reconciliation_kind)
                  reconciliation_run_id, reconciliation_kind, status,
                  window_start, window_end, started_at, completed_at,
                  matched_count, difference_count, unmatched_count
             FROM wms.reconciliation_run
            WHERE shop_id = $1
            ORDER BY reconciliation_kind, started_at DESC,
                     reconciliation_run_id DESC
         ) latest_by_kind
        ORDER BY started_at DESC, reconciliation_run_id DESC`,
      [SG_SHOP_ID],
    ),
    pool.query(
      `SELECT processing_status AS status, count(*)::int AS count
         FROM wms.webhook_delivery
        WHERE provider_code = 'boostware'
        GROUP BY processing_status`,
    ),
    pool.query(
      `SELECT q.status, count(*)::int AS count
         FROM wms.webhook_action_queue q
         JOIN wms.webhook_delivery d ON d.delivery_id = q.delivery_id
        WHERE d.provider_code = 'boostware'
        GROUP BY q.status`,
    ),
    pool.query(
      `SELECT maintenance_run_id::text, trigger_source, status,
              started_at, completed_at, duration_ms,
              collection_summary, reconciliation_summary,
              health_summary, mapping_summary, error_summary
         FROM wms.maintenance_run
        WHERE COALESCE(health_summary->>'providerCode', 'boostware')
              = 'boostware'
        ORDER BY started_at DESC, maintenance_run_id::text DESC
        LIMIT 1`,
    ),
    pool.query(
      `SELECT work_order_id, severity, category, title, status,
              detected_at, last_seen_at, occurrence_count
         FROM ops.work_order
        WHERE status NOT IN ('resolved', 'closed')
          AND evidence->>'maintenanceDomain' = 'wms'
        ORDER BY
          CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1
                        WHEN 'P2' THEN 2 ELSE 3 END,
          last_seen_at DESC
        LIMIT 50`,
    ),
    pool.query(
      `SELECT p.provider_code,
              p.enabled AS provider_enabled,
              a.source_account_id::text,
              a.display_name,
              a.enabled AS account_enabled,
              COALESCE(o.stage, 'not_onboarded') AS onboarding_stage,
              (SELECT count(*)::int FROM wms.warehouse_current_v1 w
                WHERE w.source_account_id = a.source_account_id) AS warehouses,
              (SELECT count(*)::int FROM wms.item_current_v1 i
                WHERE i.source_account_id = a.source_account_id) AS items,
              (SELECT count(*)::int FROM wms.inventory_balance_current_v1 ib
                WHERE ib.source_account_id = a.source_account_id)
                AS inventory_rows,
              (SELECT count(*)::int FROM wms.provider_auxiliary_observation x
                WHERE x.source_account_id = a.source_account_id)
                AS auxiliary_rows,
              (SELECT count(*)::int FROM wms.channel_catalog_mapping m
                WHERE m.source_account_id = a.source_account_id
                  AND m.status = 'proposed') AS mappings_proposed,
              (SELECT count(*)::int FROM wms.channel_catalog_mapping m
                WHERE m.source_account_id = a.source_account_id
                  AND m.status = 'approved') AS mappings_approved,
              (SELECT count(*)::int FROM wms.inventory_authority ia
                WHERE ia.source_account_id = a.source_account_id
                  AND ia.status = 'approved') AS authorities_approved,
              (SELECT max(completed_at) FROM wms.sync_run sr
                WHERE sr.source_account_id = a.source_account_id
                  AND sr.status = 'succeeded') AS latest_success_at,
              (SELECT count(*)::int FROM wms.sync_run sr
                WHERE sr.source_account_id = a.source_account_id
                  AND sr.status = 'failed'
                  AND sr.started_at >= now() - interval '24 hours')
                AS failed_runs_24h,
              (SELECT count(*)::int FROM wms.controlled_write_plan wp
                WHERE wp.source_account_id = a.source_account_id
                  AND wp.status = 'proposed') AS write_plans_proposed,
              (SELECT count(*)::int FROM wms.controlled_write_plan wp
                WHERE wp.source_account_id = a.source_account_id
                  AND wp.status IN ('dispatching', 'succeeded',
                                    'outcome_unknown', 'readback_mismatch'))
                AS write_execution_attempts,
              latest_maintenance.status AS latest_maintenance_status,
              latest_maintenance.completed_at AS latest_maintenance_at
         FROM wms.provider p
         JOIN wms.source_account a ON a.provider_code = p.provider_code
         LEFT JOIN LATERAL (
           SELECT stage FROM wms.provider_onboarding
            WHERE provider_code = p.provider_code
            ORDER BY updated_at DESC
            LIMIT 1
         ) o ON true
         LEFT JOIN LATERAL (
           SELECT status, completed_at
             FROM wms.maintenance_run
            WHERE COALESCE(health_summary->>'providerCode', 'boostware')
                  = p.provider_code
            ORDER BY started_at DESC, maintenance_run_id::text DESC
            LIMIT 1
         ) latest_maintenance ON true
        ORDER BY p.provider_code, a.created_at`,
    ),
  ]);
  const account = selectOfficialAccountRow(officialAccount.rows[0]);
  const enabledSourceAccountId =
    wmsAccounts.rows[0]?.enabled_source_account_id ?? null;
  const enabledProviderCode =
    wmsAccounts.rows[0]?.provider_code ?? 'boostware';
  const authorityCoverage = enabledSourceAccountId
    ? (
        await pool.query(wmsConnectionCoverageInternals.AUTHORITY_SQL, [
          SG_SHOP_ID,
          enabledSourceAccountId,
          enabledProviderCode,
        ])
      ).rows[0]
    : null;
  const integrityDetails = skuIdentityStream?.integrity_details ?? null;
  const currencyConflicts = account?.currency
    ? approvalData.approvals
        .filter(
          (approval) =>
            approval.currency !== null &&
            approval.currency !== account.currency,
        )
        .map((approval) => ({
          approval: approval.label,
          recordPath: approval.recordPath,
          approvalCurrency: approval.currency,
          officialCurrency: account.currency,
        }))
    : [];

  return {
    generatedAt,
    mode: 'local_static_read_only',
    security: {
      sensitivePayloadsOmitted: true,
      writeOperationsAvailable: false,
    },
    status: {
      streamCounts: status.streams.reduce(
        (counts, stream) => {
          const key = stream.status ?? 'unknown';
          counts[key] = (counts[key] ?? 0) + 1;
          return counts;
        },
        {},
      ),
      workOrderCounts: status.workOrderCounts,
      lastMaintenanceRun: status.lastMaintenanceRun
        ? {
            maintenanceRunId: status.lastMaintenanceRun.maintenance_run_id,
            triggerSource: status.lastMaintenanceRun.trigger_source,
            status: status.lastMaintenanceRun.status,
            startedAt: toIso(status.lastMaintenanceRun.started_at),
            completedAt: toIso(status.lastMaintenanceRun.completed_at),
            durationMs: status.lastMaintenanceRun.duration_ms,
          }
        : null,
    },
    streams: status.streams.map((stream) => ({
      streamKey: stream.stream_key,
      domain: stream.domain,
      dataset: stream.dataset,
      status: stream.status ?? 'unknown',
      checkedAt: toIso(stream.checked_at),
      lastObservedAt: toIso(stream.last_observed_at),
      ageSeconds: stream.age_seconds === null ? null : Number(stream.age_seconds),
      slaSeconds: stream.sla_seconds === null ? null : Number(stream.sla_seconds),
      rowCount: Number(stream.row_count ?? 0),
      scheduleMinutes: stream.schedule_minutes,
      collectorScript: stream.collector_script,
      collectorArgs: stream.collector_args,
      latestRunId: stream.latest_run_id,
      integrityOk: stream.integrity_last_ok,
      integrityFindingCount: stream.integrity_finding_count,
      integrityCheckedAt: toIso(stream.integrity_last_checked_at),
      integrityDetails:
        stream.stream_key === 'shop.sg.skus'
          ? {
              identity: integrityDetails?.identity ?? null,
              findings: integrityDetails?.byCode ?? null,
              hardConflictSamples:
                integrityDetails?.identitySamples ?? [],
            }
          : null,
      changeScanError: stream.change_scan_error !== null,
    })),
    openWorkOrders: status.openWorkOrders.map((order) => ({
      workOrderId: order.work_order_id,
      severity: order.severity,
      category: order.category,
      streamKey: order.stream_key,
      title: order.title,
      status: order.status,
      detectedAt: toIso(order.detected_at),
      lastSeenAt: toIso(order.last_seen_at),
      occurrenceCount: order.occurrence_count,
    })),
    changes24h: changes.rows.map((row) => ({
      streamKey: row.stream_key,
      transitions: row.transitions,
      firstChangeAt: toIso(row.first_change_at),
      lastChangeAt: toIso(row.last_change_at),
    })),
    recentRuns: recentRuns.rows.map((run) => ({
      runId: run.run_id,
      command: run.command,
      status: run.status,
      startedAt: toIso(run.started_at),
      completedAt: toIso(run.completed_at),
      duration: formatDuration(run.started_at, run.completed_at),
      errorPresent: run.error_present === true,
    })),
    incrementalStates: selectIncrementalCollectionStates(incremental.rows),
    officialAdsAccount: account,
    identityCollection: identityRun.rows[0]
      ? {
          streamKey: identityStream.stream_key,
          ...selectIdentityCollectionRun(identityRun.rows[0]),
        }
      : null,
    contentAuthorization: selectContentAuthorizationMetrics(
      contentAuthorizationCoverage.rows[0],
    ),
    financeCoverage: selectFinanceCoverage(financeCoverage.rows[0]),
    wms: selectWmsProjection({
      accounts: wmsAccounts.rows,
      datasets: wmsDatasets.rows,
      latestSync: wmsLatestSync.rows,
      detailProgress: wmsDetailProgress.rows,
      mappingCounts: wmsMappingCounts.rows,
      reconciliations: wmsReconciliation.rows,
      webhookDeliveries: wmsWebhookDeliveries.rows,
      webhookActions: wmsWebhookActions.rows,
      latestMaintenance: wmsMaintenance.rows[0] ?? null,
      openWorkOrders: wmsWorkOrders.rows,
      authorityCoverage,
    }),
    wmsProviders: wmsProviders.rows.map((row) => ({
      providerCode: row.provider_code,
      providerEnabled: row.provider_enabled,
      sourceAccountId: row.source_account_id,
      displayName: row.display_name,
      accountEnabled: row.account_enabled,
      onboardingStage: row.onboarding_stage,
      warehouses: Number(row.warehouses ?? 0),
      items: Number(row.items ?? 0),
      inventoryRows: Number(row.inventory_rows ?? 0),
      auxiliaryRows: Number(row.auxiliary_rows ?? 0),
      mappingsProposed: Number(row.mappings_proposed ?? 0),
      mappingsApproved: Number(row.mappings_approved ?? 0),
      authoritiesApproved: Number(row.authorities_approved ?? 0),
      latestSuccessAt: toIso(row.latest_success_at),
      failedRuns24h: Number(row.failed_runs_24h ?? 0),
      writePlansProposed: Number(row.write_plans_proposed ?? 0),
      writeExecutionAttempts: Number(row.write_execution_attempts ?? 0),
      latestMaintenanceStatus: row.latest_maintenance_status ?? null,
      latestMaintenanceAt: toIso(row.latest_maintenance_at),
    })),
    shopAdsBinding,
    approvals: approvalData.approvals,
    parameterCard: {
      path: PARAMETER_CARD_PATH,
      sha256: approvalData.parameterCardSha256,
    },
    currencyConflicts,
    workflow: selectAdsWorkflowProjection({
      plans: workflowPlans.rows,
      dailyReports: workflowDailyReports.rows,
      weeklyReports: workflowWeeklyReports.rows,
      controlRequests: workflowControlRequests.rows,
      controlReviews: workflowControlReviews.rows,
    }),
  };
}

function statusClass(value) {
  if (
    value === 'fresh' ||
    value === 'succeeded' ||
    value === 'resolved' ||
    value === 'ok' ||
    value === 'verified' ||
    value === 'verified_complete' ||
    value === 'processed' ||
    value === 'completed' ||
    value === 'continue_monitoring' ||
    value === 'approve'
  ) {
    return 'ok';
  }
  if (
    value === 'late' ||
    value === 'partial' ||
    value === 'pending' ||
    value === 'running' ||
    value === 'draft' ||
    value === 'queued' ||
    value === 'proposed' ||
    value === 'approved' ||
    value === 'dispatching' ||
    value === 'dispatched' ||
    value === 'readback_pending' ||
    value === 'reconcile_required'
  ) {
    return 'warn';
  }
  if (
    value === 'failed' ||
    value === 'rejected' ||
    value === 'blocked' ||
    value === 'unknown' ||
    value === 'stop_required' ||
    value === 'reject'
  ) {
    return 'bad';
  }
  return 'bad';
}

function statusBadge(value) {
  return `<span class="badge ${statusClass(value)}">${escapeHtml(value)}</span>`;
}

function latestIso(values) {
  const timestamps = values
    .filter(Boolean)
    .map((value) => Date.parse(value))
    .filter(Number.isFinite);
  if (timestamps.length === 0) {
    return null;
  }
  return new Date(Math.max(...timestamps)).toISOString();
}

function summarizeStreams(streams) {
  const problemStatuses = new Set(['late', 'failed', 'blocked', 'unknown']);
  const problemCount = streams.filter((stream) =>
    problemStatuses.has(stream.status),
  ).length;
  const freshCount = streams.filter((stream) =>
    stream.status === 'fresh',
  ).length;
  return {
    total: streams.length,
    freshCount,
    problemCount,
    latestObservedAt: latestIso(
      streams.map((stream) => stream.lastObservedAt),
    ),
  };
}

function moduleBadge(label, tone) {
  return `<span class="module-badge ${tone}">${escapeHtml(label)}</span>`;
}

function moduleToneForStreams(summary) {
  if (summary.total === 0) {
    return 'pending';
  }
  if (summary.problemCount > 0) {
    return 'critical';
  }
  return summary.freshCount === summary.total ? 'ok' : 'pending';
}

function moduleLabelForStreams(summary) {
  if (summary.total === 0) {
    return '未接入';
  }
  if (summary.problemCount > 0) {
    return '需处理';
  }
  return summary.freshCount === summary.total ? '正常' : '运行中';
}

function renderTable(headers, rows, emptyText) {
  if (rows.length === 0) {
    return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  }
  return [
    '<div class="table-wrap"><table>',
    `<thead><tr>${headers
      .map((header) => `<th>${escapeHtml(header)}</th>`)
      .join('')}</tr></thead>`,
    `<tbody>${rows.join('')}</tbody>`,
    '</table></div>',
  ].join('');
}

function renderApproval(approval) {
  return [
    '<tr>',
    `<td><strong>${escapeHtml(approval.label)}</strong><div class="mono small">${escapeHtml(approval.recordPath)}</div></td>`,
    `<td>${statusBadge(approval.status)}</td>`,
    `<td>${escapeHtml(approval.stage)}</td>`,
    `<td>${approval.bindsCurrentParameterCard ? statusBadge('已绑定') : statusBadge('未绑定')}</td>`,
    `<td>${escapeHtml(approval.currency ?? '-')}</td>`,
    `<td>${escapeHtml(formatMinor(approval.authorizedMaxCashSpendMinor))} <span class="muted">(${escapeHtml(approval.authorizedMaxCashSpendMinor ?? '-')} minor)</span></td>`,
    `<td class="mono small">${escapeHtml(approval.fileSha256.slice(0, 16))}</td>`,
    '</tr>',
  ].join('');
}

export function renderOpsConsoleHtml(model) {
  const streamCounts = model.status.streamCounts;
  const orderCounts = model.status.workOrderCounts;
  const latest = model.status.lastMaintenanceRun;
  const skuIdentity = model.streams.find(
    (stream) => stream.streamKey === 'shop.sg.skus',
  )?.integrityDetails ?? null;
  const identityMetrics = skuIdentity?.identity ?? null;
  const identityFindings = skuIdentity?.findings ?? {};
  const identityConflictCount =
    identityMetrics?.identity_conflict_count ?? null;
  const identityWorkOrderCount = model.openWorkOrders.filter(
    (order) => order.streamKey === 'shop.sg.skus',
  ).length;
  const identityRun = model.identityCollection ?? null;
  const workflow = model.workflow ?? {
    plans: [],
    dailyReports: [],
    weeklyReports: [],
    controlRequests: [],
    controlReviews: [],
  };
  const contentAuthorization = model.contentAuthorization ?? {
    latestRecordCount: 0,
    authorizedCount: 0,
    noResponseCount: 0,
    unknownAuthCount: 0,
    itemIdCount: 0,
    identityIdCount: 0,
    latestObservedAt: null,
  };
  const financeCoverage = model.financeCoverage ?? {
    statementCount: 0,
    transactionCount: 0,
    unsettledCount: 0,
    paymentCount: 0,
    totalSnapshotCount: 0,
    latestFetchedAt: null,
  };
  const wms = model.wms ?? selectWmsProjection({});
  const wmsLatestMaintenance = wms.latestMaintenance ?? null;
  const wmsOpenWorkOrders = wms.openWorkOrders ?? [];
  const wmsProviderRows = (model.wmsProviders ?? []).map((provider) => [
    '<tr>',
    `<td><strong>${escapeHtml(provider.providerCode)}</strong><div class="muted small">${escapeHtml(provider.displayName ?? '-')}</div></td>`,
    `<td>${statusBadge(provider.providerEnabled && provider.accountEnabled ? 'ok' : 'blocked')}<div class="muted small">${escapeHtml(provider.onboardingStage ?? '-')}</div></td>`,
    `<td>${escapeHtml(provider.warehouses)} / ${escapeHtml(provider.items)} / ${escapeHtml(provider.inventoryRows)} / ${escapeHtml(provider.auxiliaryRows)}</td>`,
    `<td>${escapeHtml(provider.mappingsProposed)} / ${escapeHtml(provider.mappingsApproved)}</td>`,
    `<td>${escapeHtml(provider.authoritiesApproved)}</td>`,
    `<td>${escapeHtml(provider.failedRuns24h)}</td>`,
    `<td>${escapeHtml(provider.writePlansProposed)} / ${escapeHtml(provider.writeExecutionAttempts)}</td>`,
    `<td>${statusBadge(provider.latestMaintenanceStatus ?? 'never')}<div class="muted small">${escapeHtml(provider.latestMaintenanceAt ?? '-')}</div></td>`,
    `<td>${escapeHtml(provider.latestSuccessAt ?? '-')}</td>`,
    '</tr>',
  ]);
  const binding = model.shopAdsBinding ?? {
    available: false,
    reportPath: ADS_SHOP_BINDING_PATH,
    binding_status: 'blocked',
    s7_blocked: true,
    block_reasons: ['official_binding_report_missing'],
    official_lists: [],
  };
  const alertRows = [];
  if (model.currencyConflicts.length > 0) {
    alertRows.push(
      '<div class="alert critical"><strong>币种冲突，尚未解决。</strong> ' +
      '官方 Ads 账户币种与审批记录币种不一致。系统不自动换算、不修改记录、不放行广告操作。</div>',
    );
  }
  const pendingApprovals = model.approvals.filter(
    (approval) => approval.status !== 'approved',
  );
  if (pendingApprovals.length > 0) {
    alertRows.push(
      `<div class="alert warn"><strong>${pendingApprovals.length} 项审批仍待明确确认。</strong> 待确认不等于授权。</div>`,
    );
  }
  if (Number(orderCounts.open ?? 0) > 0) {
    alertRows.push(
      `<div class="alert critical"><strong>${escapeHtml(orderCounts.open)} 个未关闭工单。</strong> 先处理 P0/P1。</div>`,
    );
  }
  const unhealthyStreams = model.streams.filter((stream) =>
    ['late', 'failed', 'blocked', 'unknown'].includes(stream.status),
  );
  if (unhealthyStreams.length > 0) {
    alertRows.push(
      `<div class="alert critical"><strong>${escapeHtml(unhealthyStreams.length)} 条数据流超期或失败。</strong> 保留上次成功状态，等待受控修复。</div>`,
    );
  }
  const failedRecentRuns = model.recentRuns.filter(
    (run) => run.status === 'failed' || run.errorPresent === true,
  );
  if (failedRecentRuns.length > 0) {
    alertRows.push(
      `<div class="alert critical"><strong>最近采集有 ${escapeHtml(failedRecentRuns.length)} 次失败。</strong> 失败运行不推进增量水位。</div>`,
    );
  }
  if (binding.s7_blocked !== false) {
    const shopId = binding.shop?.shop_id ?? '-';
    alertRows.push(
      `<div class="alert critical"><strong>SG Shop 与官方 Ads Store list 绑定未通过，S7 已阻断。</strong> ` +
      `店铺 ID <span class="mono">${escapeHtml(shopId)}</span>。系统不推断归属，不绑定 Ads，不创建广告。</div>`,
    );
  }
  if (identityRun?.status === 'running') {
    alertRows.push(
      '<div class="alert warn"><strong>Identity 视频采集正在运行。</strong> 当前运行未完成，不能记为成功，也不终止该运行。</div>',
    );
  } else if (
    identityRun?.status === 'failed' ||
    identityRun?.errorPresent === true
  ) {
    alertRows.push(
      '<div class="alert critical"><strong>Identity 视频采集失败。</strong> 保留上次成功状态，等待受控重试。</div>',
    );
  }
  if (Number(identityConflictCount ?? 0) > 0) {
    alertRows.push(
      `<div class="alert critical"><strong>SKU 身份存在 ${escapeHtml(identityConflictCount)} 个硬冲突。</strong> 缺 Product ID、缺 SKU ID 或同 SKU 多 Product ID 会阻断 S5 结果。</div>`,
    );
  }
  const workflowWriteAuthorizationAnomalyCount = [
    ...workflow.controlRequests,
    ...workflow.controlReviews,
  ].filter((item) => item.approvalIsWriteAuthorization === true).length;
  const pendingControlApprovalCount = workflow.controlRequests.filter(
    (item) => item.reviewDecision === null,
  ).length;
  if (pendingControlApprovalCount > 0) {
    alertRows.push(
      `<div class="alert warn"><strong>${escapeHtml(pendingControlApprovalCount)} 项广告控制请求待确认。</strong> 控制请求和审批都不等于写授权。</div>`,
    );
  }
  if (workflow.plans.some((plan) => plan.hasExecutionError)) {
    alertRows.push(
      '<div class="alert critical"><strong>广告工作流存在执行错误。</strong> 以官方读回与现金门禁为准，不重复发送写操作。</div>',
    );
  }
  if (
    workflow.dailyReports.some(
      (report) => report.decision === 'stop_required',
    )
  ) {
    alertRows.push(
      '<div class="alert critical"><strong>日报触发停投条件。</strong> 停投草稿不等于已停止；需完成独立确认与官方读回。</div>',
    );
  }
  if (workflowWriteAuthorizationAnomalyCount > 0) {
    alertRows.push(
      '<div class="alert critical"><strong>审批写授权边界异常。</strong> 检测到审批记录声称具备写授权。系统不承认其为写授权，外部广告写入仍保持关闭。</div>',
    );
  }
  if (
    wmsLatestMaintenance?.status === 'failed' ||
    wmsLatestMaintenance?.status === 'partial'
  ) {
    alertRows.push(
      `<div class="alert ${wmsLatestMaintenance.status === 'failed' ? 'critical' : 'warn'}"><strong>WMS 最近维护${wmsLatestMaintenance.status === 'failed' ? '失败' : '部分完成'}。</strong> 保留上次成功快照；查看 WMS 工单和失败证据。</div>`,
    );
  }
  if (wmsOpenWorkOrders.length > 0) {
    alertRows.push(
      `<div class="alert critical"><strong>${escapeHtml(wmsOpenWorkOrders.length)} 个 WMS 工单未关闭。</strong> 优先处理 P1，不自动批准映射或库存权威。</div>`,
    );
  }

  const streamRows = model.streams.map(
    (stream) => [
      '<tr>',
      `<td><strong>${escapeHtml(stream.streamKey)}</strong><div class="muted small">${escapeHtml(stream.dataset)}</div></td>`,
      `<td>${statusBadge(stream.status)}</td>`,
      `<td>${escapeHtml(stream.lastObservedAt ?? '-')}</td>`,
      `<td>${escapeHtml(formatAge(stream.ageSeconds))} / ${escapeHtml(formatAge(stream.slaSeconds))}</td>`,
      `<td>${escapeHtml(stream.rowCount)}</td>`,
      `<td>${stream.integrityOk === true ? statusBadge('ok') : statusBadge(stream.integrityOk === false ? 'failed' : 'unknown')} <span class="muted small">${escapeHtml(stream.integrityFindingCount ?? '-')}</span></td>`,
      `<td class="mono small">${escapeHtml(stream.collectorScript ?? 'none')}</td>`,
      '</tr>',
    ].join(''),
  );

  const approvalRows = model.approvals.map(renderApproval);
  const workflowPlanRows = workflow.plans.map(
    (plan) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(plan.planId)}</td>`,
      `<td>${escapeHtml(plan.operation)}</td>`,
      `<td>${statusBadge(plan.state)}</td>`,
      `<td>${plan.executionState ? statusBadge(plan.executionState) : '-'}</td>`,
      `<td class="mono small">${escapeHtml(plan.campaignId ?? '-')}</td>`,
      `<td>${escapeHtml(formatMinor(plan.cashCapMinor))}</td>`,
      `<td>${plan.approvalId ? escapeHtml(String(plan.approvalId).slice(0, 12)) : '-'}`,
      `<td>${plan.hasExecutionError ? statusBadge('failed') : statusBadge('ok')}</td>`,
      '</tr>',
    ].join(''),
  );
  const workflowDailyRows = workflow.dailyReports.map(
    (report) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(report.reportId)}</td>`,
      `<td>${escapeHtml(report.businessDate ?? '-')}</td>`,
      `<td>${escapeHtml(report.campaignId)}</td>`,
      `<td>${statusBadge(report.decision)}</td>`,
      `<td>${report.observedCashSpendMinor === null ? '-' : escapeHtml(formatMinor(report.observedCashSpendMinor))}</td>`,
      `<td class="mono small">${escapeHtml(report.reportSha256?.slice(0, 16) ?? '-')}</td>`,
      `<td class="mono small">${escapeHtml(report.stopPlanId ?? '-')}</td>`,
      '</tr>',
    ].join(''),
  );
  const workflowWeeklyRows = workflow.weeklyReports.map(
    (report) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(report.weeklyReportId)}</td>`,
      `<td>${escapeHtml(report.periodStart ?? '-')} → ${escapeHtml(report.periodEnd ?? '-')}</td>`,
      `<td>${statusBadge(report.cashStatus)}</td>`,
      `<td>${report.verifiedCashTotalMinor === null ? '-' : escapeHtml(formatMinor(report.verifiedCashTotalMinor))}</td>`,
      `<td>${escapeHtml(report.daysPresent ?? '-')} / 7</td>`,
      `<td>${statusBadge(report.decision)}</td>`,
      `<td class="mono small">${escapeHtml(report.gaps.join(', ') || '-')}</td>`,
      '</tr>',
    ].join(''),
  );
  const workflowControlRows = workflow.controlRequests.map(
    (request) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(request.controlRequestId)}</td>`,
      `<td>${escapeHtml(request.action)}</td>`,
      `<td>${request.reviewDecision ? statusBadge(request.reviewDecision) : statusBadge('pending')}</td>`,
      `<td>${escapeHtml(request.materializedStopPlanId ?? '-')}</td>`,
      `<td class="mono small">${escapeHtml(request.plannedOfficialTool ?? '-')} / ${escapeHtml(request.plannedOperationStatus ?? '-')}</td>`,
      `<td class="mono small">${escapeHtml(request.policyBlockers.join(', ') || '-')}</td>`,
      `<td>${request.approvalIsWriteAuthorization ? '<span class="badge bad">边界异常</span>' : '否'}</td>`,
      '</tr>',
    ].join(''),
  );
  const orderRows = model.openWorkOrders.map(
    (order) => [
      '<tr>',
      `<td>${escapeHtml(order.severity)}</td>`,
      `<td>${escapeHtml(order.category)}</td>`,
      `<td>${escapeHtml(order.streamKey ?? '-')}</td>`,
      `<td>${escapeHtml(order.title)}</td>`,
      `<td>${statusBadge(order.status)}</td>`,
      `<td>${escapeHtml(order.lastSeenAt ?? '-')}</td>`,
      `<td>${escapeHtml(order.occurrenceCount)}</td>`,
      '</tr>',
    ].join(''),
  );
  const incrementalRows = model.incrementalStates.map(
    (item) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(item.scopeKey)}</td>`,
      `<td>${escapeHtml(item.toolName)}</td>`,
      `<td>${escapeHtml(item.lastSuccessAt ?? '-')}</td>`,
      `<td>${escapeHtml(item.windowStart ?? '-')} → ${escapeHtml(item.windowEnd ?? '-')}</td>`,
      `<td>${escapeHtml(item.lastSuccessBusinessDate ?? '-')}</td>`,
      `<td>${escapeHtml(item.lastReconcileSuccessAt ?? '-')}</td>`,
      `<td>${item.consecutiveFailures === 0 ? statusBadge('ok') : statusBadge('failed')} <span class="muted small">${escapeHtml(item.consecutiveFailures)}</span></td>`,
      `<td>${item.hasLastError ? statusBadge('failed') : statusBadge('ok')}</td>`,
      '</tr>',
    ].join(''),
  );
  const runRows = model.recentRuns.map(
    (run) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(String(run.runId).slice(0, 8))}</td>`,
      `<td class="mono small">${escapeHtml(run.command)}</td>`,
      `<td>${statusBadge(run.status)}</td>`,
      `<td>${escapeHtml(run.startedAt ?? '-')}</td>`,
      `<td>${escapeHtml(run.duration)}</td>`,
      `<td>${run.errorPresent ? statusBadge('failed') : statusBadge('ok')}</td>`,
      '</tr>',
    ].join(''),
  );
  const changeRows = model.changes24h.map(
    (change) => [
      '<tr>',
      `<td>${escapeHtml(change.streamKey)}</td>`,
      `<td>${escapeHtml(change.transitions)}</td>`,
      `<td>${escapeHtml(change.firstChangeAt ?? '-')}</td>`,
      `<td>${escapeHtml(change.lastChangeAt ?? '-')}</td>`,
      '</tr>',
    ].join(''),
  );
  const account = model.officialAdsAccount;
  const accountContent = account
    ? [
        `<dt>Advertiser ID</dt><dd class="mono">${escapeHtml(account.advertiserId)}</dd>`,
        `<dt>官方币种</dt><dd>${escapeHtml(account.currency)}</dd>`,
        `<dt>官方时区</dt><dd>${escapeHtml(account.timeZone ?? account.displayTimeZone)}</dd>`,
        `<dt>账户状态</dt><dd>${escapeHtml(account.status)}</dd>`,
        `<dt>官方记录时间</dt><dd>${escapeHtml(account.fetchedAt)}</dd>`,
      ].join('')
    : '<dt>状态</dt><dd>暂无官方账户记录</dd>';
  const contentAuthorizationContent = [
    `<dt>最新授权事实</dt><dd>${escapeHtml(contentAuthorization.latestRecordCount)}</dd>`,
    `<dt>官方 AUTHORIZED</dt><dd>${escapeHtml(contentAuthorization.authorizedCount)}</dd>`,
    `<dt>官方 NORESPONSE</dt><dd>${escapeHtml(contentAuthorization.noResponseCount)}</dd>`,
    `<dt>未知授权</dt><dd>${escapeHtml(contentAuthorization.unknownAuthCount)}</dd>`,
    `<dt>涉及 Item ID</dt><dd>${escapeHtml(contentAuthorization.itemIdCount)}</dd>`,
    `<dt>涉及 Identity</dt><dd>${escapeHtml(contentAuthorization.identityIdCount)}</dd>`,
    `<dt>最近官方观测</dt><dd>${escapeHtml(contentAuthorization.latestObservedAt ?? '-')}</dd>`,
  ].join('');
  const financeCoverageContent = [
    `<dt>Statement 快照</dt><dd>${escapeHtml(financeCoverage.statementCount)}</dd>`,
    `<dt>Transaction 快照</dt><dd>${escapeHtml(financeCoverage.transactionCount)}</dd>`,
    `<dt>未结算快照</dt><dd>${escapeHtml(financeCoverage.unsettledCount)}</dd>`,
    `<dt>支付快照</dt><dd>${escapeHtml(financeCoverage.paymentCount)}</dd>`,
    `<dt>快照总数</dt><dd>${escapeHtml(financeCoverage.totalSnapshotCount)}</dd>`,
    `<dt>最近抓取</dt><dd>${escapeHtml(financeCoverage.latestFetchedAt ?? '-')}</dd>`,
  ].join('');
  const conflictContent = model.currencyConflicts.length === 0
    ? '<p class="empty">未发现币种冲突。</p>'
    : `<ul class="conflicts">${model.currencyConflicts
        .map(
          (conflict) =>
            `<li><strong>${escapeHtml(conflict.approval)}</strong>: ` +
            `审批 ${escapeHtml(conflict.approvalCurrency)}，官方 ${escapeHtml(conflict.officialCurrency)}。` +
            `<div class="mono small">${escapeHtml(conflict.recordPath)}</div></li>`,
        )
        .join('')}</ul>`;
  const identityContent = identityMetrics
    ? [
        `<dt>官方订单身份 SKU</dt><dd>${escapeHtml(identityMetrics.official_order_identity_sku_count)}</dd>`,
        `<dt>当前目录 SKU</dt><dd>${escapeHtml(identityMetrics.current_catalog_sku_count)}</dd>`,
        `<dt>仅历史订单身份</dt><dd>${escapeHtml(identityMetrics.historical_order_only_sku_count)} <span class="muted">（预期口径）</span></dd>`,
        `<dt>身份硬冲突</dt><dd>${escapeHtml(identityMetrics.identity_conflict_count)}</dd>`,
        `<dt>缺失 Product ID</dt><dd>${escapeHtml(identityFindings.sku_identity_missing_product_id ?? identityMetrics.missing_product_id_count)}</dd>`,
        `<dt>缺失 SKU ID</dt><dd>${escapeHtml(identityFindings.sku_identity_missing_sku_id ?? identityMetrics.missing_sku_id_count)}</dd>`,
        `<dt>同 SKU 多 Product ID</dt><dd>${escapeHtml(identityFindings.sku_identity_multiple_product_ids ?? identityMetrics.multiple_product_id_conflict_count)}</dd>`,
      ].join('')
    : '<dt>状态</dt><dd>暂无 SKU 身份巡检指标</dd>';
  const bindingRows = (binding.official_lists ?? []).map(
    (item) => [
      '<tr>',
      `<td class="mono small">${escapeHtml(item.tool_name)}</td>`,
      `<td>${escapeHtml(item.fetched_at ?? '-')}</td>`,
      `<td class="mono small">${escapeHtml((item.store_ids ?? []).join(', ') || '-')}</td>`,
      `<td>${item.shop_present === true ? statusBadge('ok') : statusBadge('blocked')}</td>`,
      '</tr>',
    ].join(''),
  );
  const identityRunContent = identityRun
    ? [
        '<dl class="facts">',
        `<dt>Run</dt><dd class="mono">${escapeHtml(identityRun.runId)}</dd>`,
        `<dt>状态</dt><dd>${statusBadge(identityRun.status)}</dd>`,
        `<dt>开始</dt><dd>${escapeHtml(identityRun.startedAt ?? '-')}</dd>`,
        `<dt>完成</dt><dd>${escapeHtml(identityRun.completedAt ?? '-')}</dd>`,
        `<dt>耗时</dt><dd>${escapeHtml(identityRun.duration ?? '-')}</dd>`,
        `<dt>错误</dt><dd>${identityRun.errorPresent || identityRun.status === 'failed' ? statusBadge('failed') : statusBadge(identityRun.status === 'running' ? 'running' : 'ok')}</dd>`,
        `<dt>已发现身份</dt><dd>${escapeHtml(identityRun.discoveredIdentityCount ?? 0)}</dd>`,
        `<dt>已尝试身份</dt><dd>${escapeHtml(identityRun.attemptedIdentityCount ?? 0)} / ${escapeHtml(identityRun.discoveredIdentityCount ?? 0)}</dd>`,
        `<dt>成功响应</dt><dd>${escapeHtml(identityRun.successResponseCount ?? 0)}</dd>`,
        `<dt>失败响应</dt><dd>${escapeHtml(identityRun.failedResponseCount ?? 0)}</dd>`,
        `<dt>最近响应</dt><dd>${escapeHtml(identityRun.latestResponseAt ?? '-')}</dd>`,
        '</dl>',
      ].join('')
    : '<p class="empty">暂无 Identity 采集运行记录。</p>';

  const productStreamKeys = new Set([
    'shop.sg.products',
    'shop.sg.skus',
  ]);
  const contentStreamKeys = new Set(['ads.account.identity_videos']);
  const orderFulfillmentStreamKeys = new Set([
    'shop.sg.orders',
    'shop.sg.order_lines',
    'shop.sg.fulfillment_packages',
    'shop.sg.tracking',
  ]);
  const inventoryStreamKeys = new Set(['shop.sg.inventory']);
  const customerServiceStreamKeys = new Set([
    'shop.sg.returns',
    'shop.sg.customer_conversations',
    'shop.sg.customer_messages',
  ]);
  const productStreams = model.streams.filter((stream) =>
    productStreamKeys.has(stream.streamKey),
  );
  const contentStreams = model.streams.filter((stream) =>
    contentStreamKeys.has(stream.streamKey),
  );
  const adsStreams = model.streams.filter(
    (stream) =>
      String(stream.streamKey ?? '').startsWith('ads.account.') &&
      !contentStreamKeys.has(stream.streamKey),
  );
  const orderFulfillmentStreams = model.streams.filter((stream) =>
    orderFulfillmentStreamKeys.has(stream.streamKey),
  );
  const inventoryStreams = model.streams.filter((stream) =>
    inventoryStreamKeys.has(stream.streamKey),
  );
  const customerServiceStreams = model.streams.filter((stream) =>
    customerServiceStreamKeys.has(stream.streamKey),
  );
  const productSummary = summarizeStreams(productStreams);
  const contentSummary = summarizeStreams(contentStreams);
  const adsSummary = summarizeStreams(adsStreams);
  const orderFulfillmentSummary = summarizeStreams(orderFulfillmentStreams);
  const inventorySummary = summarizeStreams(inventoryStreams);
  const customerServiceSummary = summarizeStreams(customerServiceStreams);
  const operationsSummary = summarizeStreams(model.streams);
  const pendingControlCount = workflow.controlRequests.filter(
    (item) => item.reviewDecision === null,
  ).length;
  const failedRunCount = model.recentRuns.filter(
    (run) => run.status === 'failed' || run.errorPresent === true,
  ).length;
  const workflowNeedsAttention =
    workflow.plans.some((plan) => plan.hasExecutionError) ||
    workflow.dailyReports.some((report) => report.decision === 'stop_required') ||
    pendingControlCount > 0 ||
    workflowWriteAuthorizationAnomalyCount > 0;
  const contentNeedsAttention =
    identityRun?.status === 'failed' ||
    identityRun?.errorPresent === true ||
    contentSummary.problemCount > 0;
  const adsNeedsAttention =
    binding.s7_blocked !== false ||
    model.currencyConflicts.length > 0 ||
    workflowNeedsAttention ||
    adsSummary.problemCount > 0;
  const opsNeedsAttention =
    Number(orderCounts.open ?? 0) > 0 ||
    pendingApprovals.length > 0 ||
    failedRunCount > 0 ||
    model.streams.some((stream) =>
      ['late', 'failed', 'blocked', 'unknown'].includes(stream.status),
    );
  const productNeedsAttention =
    Number(identityConflictCount ?? 0) > 0 || identityWorkOrderCount > 0;
  const contentAvailable =
    contentAuthorization.latestRecordCount > 0 ||
    contentAuthorization.latestObservedAt !== null ||
    contentSummary.total > 0;
  const financeAvailable = financeCoverage.totalSnapshotCount > 0;
  const latestOfficialFact = latestIso([
    model.officialAdsAccount?.fetchedAt,
    contentAuthorization.latestObservedAt,
    financeCoverage.latestFetchedAt,
    wms.latestSnapshot?.completedAt,
    wms.latestDetail?.completedAt,
    wmsLatestMaintenance?.completedAt,
    ...(wms.reconciliations ?? []).map((run) => run.completedAt),
    ...model.streams.map((stream) => stream.lastObservedAt),
  ]);
  const wmsPendingMappingCount =
    wms.skuMappings.proposed +
    wms.warehouseMappings.proposed +
    wms.authority.proposed +
    wms.orderLinks.proposed +
    wms.packageLinks.proposed;
  const wmsConnected = wms.accounts.enabled > 0;
  const wmsNeedsAttention =
    wms.latestSnapshot?.status === 'failed' ||
    wms.latestSnapshot?.status === 'partial' ||
    wms.latestDetail?.status === 'failed' ||
    wms.latestDetail?.status === 'partial' ||
    wms.detailProgress.failed > 0 ||
    wms.webhookDeliveries.failed > 0 ||
    wms.webhookActions.failed > 0 ||
    ['failed', 'partial'].includes(wmsLatestMaintenance?.status) ||
    wmsOpenWorkOrders.length > 0 ||
    (wms.reconciliations ?? []).some(
      (run) => run.status === 'failed' || run.status === 'partial',
    );
  const wmsPending =
    wmsPendingMappingCount > 0 ||
    wms.detailProgress.running > 0 ||
    (wms.reconciliations ?? []).length === 0;
  const wmsReconciliationRuns = wms.reconciliations ??
    (wms.reconciliation ? [wms.reconciliation] : []);
  const wmsReconciliationSummary = wmsReconciliationRuns.length === 0
    ? '尚未对账'
    : wmsReconciliationRuns.some((run) => run.status !== 'succeeded')
      ? `状态 ${wmsReconciliationRuns
          .filter((run) => run.status !== 'succeeded')
          .map((run) => `${run.kind}:${run.status}`)
          .join('、')}`
      : wmsReconciliationRuns.length > 1
        ? `${wmsReconciliationRuns.length} 类已运行 · 差异 ${
            wmsReconciliationRuns.reduce(
              (sum, run) => sum + run.differenceCount,
              0,
            )
          } · 未匹配 ${
            wmsReconciliationRuns.reduce(
              (sum, run) => sum + run.unmatchedCount,
              0,
            )
          }`
        : wmsReconciliationRuns[0].differenceCount === 0 &&
            wmsReconciliationRuns[0].unmatchedCount === 0
          ? '一致'
          : `差异 ${wmsReconciliationRuns[0].differenceCount} · 未匹配 ${
              wmsReconciliationRuns[0].unmatchedCount
            }`;
  const wmsDatasetRows = wms.datasets.map((dataset) => [
    '<tr>',
    `<td>${escapeHtml(dataset.dataset)}</td>`,
    `<td>${escapeHtml(dataset.rowCount)}</td>`,
    '</tr>',
  ].join(''));
  const wmsDeliveryRows = WMS_DELIVERY_STATUSES.map((status) => [
    '<tr>',
    `<td>${statusBadge(status)}</td>`,
    `<td>${escapeHtml(wms.webhookDeliveries[status] ?? 0)}</td>`,
    '</tr>',
  ].join(''));
  const wmsActionRows = WMS_ACTION_STATUSES.map((status) => [
    '<tr>',
    `<td>${statusBadge(status)}</td>`,
    `<td>${escapeHtml(wms.webhookActions[status] ?? 0)}</td>`,
    '</tr>',
  ].join(''));
  const wmsDetailRows = WMS_DETAIL_STATUSES.map((status) => [
    '<tr>',
    `<td>${statusBadge(status)}</td>`,
    `<td>${escapeHtml(wms.detailProgress[status] ?? 0)}</td>`,
    '</tr>',
  ].join(''));
  const wmsMappingRows = [
    ['SKU 精确映射', wms.skuMappings],
    ['仓库范围映射', wms.warehouseMappings],
    ['库存权威映射', wms.authority],
    ['订单外部记录', wms.orderLinks],
    ['包裹外部记录', wms.packageLinks],
  ].map(([label, counts]) => [
    '<tr>',
    `<td>${escapeHtml(label)}</td>`,
    `<td>${escapeHtml(counts.proposed)}</td>`,
    `<td>${escapeHtml(counts.approved)}</td>`,
    `<td>${escapeHtml(counts.rejected)}</td>`,
    `<td>${escapeHtml(counts.retired)}</td>`,
    '</tr>',
  ].join(''));
  const coverage = wms.connectionCoverage;
  const wmsCoverageRows = [
    ['SKU', coverage.sku],
    ['出库订单', coverage.order],
    ['包裹', coverage.package],
  ].map(([label, counts]) => [
    '<tr>',
    `<td>${escapeHtml(label)}</td>`,
    `<td>${escapeHtml(counts.tiktok_total)}</td>`,
    `<td>${escapeHtml(counts.wms_total)}</td>`,
    `<td>${escapeHtml(counts.unique_candidates)}</td>`,
    `<td>${escapeHtml(counts.ambiguous_tiktok_records)} / ${escapeHtml(counts.ambiguous_wms_records)}</td>`,
    `<td>${escapeHtml(counts.unmatched_tiktok_records)} / ${escapeHtml(counts.unmatched_wms_records)}</td>`,
    `<td>${escapeHtml(counts.approved)}</td>`,
    `<td>${escapeHtml(counts.approved_target_missing)}</td>`,
    '</tr>',
  ].join(''));
  const returnCoverage = coverage.return;
  wmsCoverageRows.push([
    '<tr>',
    '<td>退货（需父订单）</td>',
    `<td>${escapeHtml(returnCoverage.tiktok_total)}</td>`,
    `<td>${escapeHtml(returnCoverage.wms_total)}</td>`,
    `<td>${escapeHtml(returnCoverage.direct_candidates)}</td>`,
    '<td>- / -</td>',
    '<td>- / -</td>',
    `<td>${escapeHtml(returnCoverage.approved)}</td>`,
    `<td>${escapeHtml(returnCoverage.approved_target_missing)}</td>`,
    '</tr>',
  ].join(''));
  const authorityCoverage = coverage.inventoryAuthority;
  const wmsAuthorityCoverageRows = [
    [
      '<tr>',
      `<td>${escapeHtml(authorityCoverage.inventory_warehouses)}</td>`,
      `<td>${escapeHtml(authorityCoverage.covered_warehouses)}</td>`,
      `<td>${escapeHtml(authorityCoverage.missing_warehouses)}</td>`,
      `<td>${escapeHtml(authorityCoverage.proposed)}</td>`,
      `<td>${escapeHtml(authorityCoverage.approved)}</td>`,
      `<td>${escapeHtml(authorityCoverage.rejected)}</td>`,
      `<td>${escapeHtml(authorityCoverage.retired)}</td>`,
      '</tr>',
    ].join(''),
  ];
  const wmsWorkOrderRows = wmsOpenWorkOrders.map((order) => [
    '<tr>',
    `<td>${escapeHtml(order.severity ?? '-')}</td>`,
    `<td>${escapeHtml(order.category ?? '-')}</td>`,
    `<td>${escapeHtml(order.title ?? '-')}</td>`,
    `<td>${statusBadge(order.status)}</td>`,
    `<td>${escapeHtml(order.lastSeenAt ?? '-')}</td>`,
    `<td>${escapeHtml(order.occurrenceCount)}</td>`,
    '</tr>',
  ].join(''));
  const wmsMaintenanceContent = wmsLatestMaintenance
    ? [
        '<dl class="facts">',
        `<dt>状态</dt><dd>${statusBadge(wmsLatestMaintenance.status)}</dd>`,
        `<dt>触发来源</dt><dd>${escapeHtml(wmsLatestMaintenance.triggerSource ?? '-')}</dd>`,
        `<dt>开始</dt><dd>${escapeHtml(wmsLatestMaintenance.startedAt ?? '-')}</dd>`,
        `<dt>完成</dt><dd>${escapeHtml(wmsLatestMaintenance.completedAt ?? '-')}</dd>`,
        `<dt>耗时</dt><dd>${escapeHtml(formatDuration(wmsLatestMaintenance.startedAt, wmsLatestMaintenance.completedAt))}</dd>`,
        `<dt>采集成功</dt><dd>${wmsLatestMaintenance.collectionOk ? statusBadge('ok') : statusBadge('failed')}</dd>`,
        `<dt>只读对账成功</dt><dd>${wmsLatestMaintenance.reconciliationOk ? statusBadge('ok') : statusBadge('failed')}</dd>`,
        `<dt>发现项</dt><dd>${escapeHtml(wmsLatestMaintenance.findingCount)}</dd>`,
        `<dt>详情待补</dt><dd>${escapeHtml(wmsLatestMaintenance.detailBacklog)}</dd>`,
        `<dt>根集合差异数据集</dt><dd>${escapeHtml(wmsLatestMaintenance.rootMismatchDatasets)}</dd>`,
        `<dt>字段回填</dt><dd>${escapeHtml(wmsLatestMaintenance.mapping.backfilledCount)}</dd>`,
        `<dt>新候选（SKU / 订单 / 包裹）</dt><dd>${escapeHtml(wmsLatestMaintenance.mapping.skuProposedCount)} / ${escapeHtml(wmsLatestMaintenance.mapping.orderProposedCount)} / ${escapeHtml(wmsLatestMaintenance.mapping.packageProposedCount)}</dd>`,
        `<dt>存在错误</dt><dd>${wmsLatestMaintenance.errorPresent ? statusBadge('failed') : statusBadge('ok')}</dd>`,
        '</dl>',
      ].join('')
    : '<p class="empty">尚无 WMS 自动维护记录。</p>';
  const renderWmsRun = (run, emptyText) => {
    if (!run) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
    return [
      '<dl class="facts">',
      `<dt>Run</dt><dd class="mono">${escapeHtml(run.runId || '-')}</dd>`,
      `<dt>数据集</dt><dd>${escapeHtml(run.dataset ?? '-')}</dd>`,
      `<dt>状态</dt><dd>${statusBadge(run.status)}</dd>`,
      `<dt>开始</dt><dd>${escapeHtml(run.startedAt ?? '-')}</dd>`,
      `<dt>完成</dt><dd>${escapeHtml(run.completedAt ?? '-')}</dd>`,
      `<dt>耗时</dt><dd>${escapeHtml(formatDuration(run.startedAt, run.completedAt))}</dd>`,
      `<dt>分页 / 请求</dt><dd>${escapeHtml(run.pageCount)} / ${escapeHtml(run.requestCount)}</dd>`,
      `<dt>观测 / 新增</dt><dd>${escapeHtml(run.recordCount)} / ${escapeHtml(run.insertedCount)}</dd>`,
      `<dt>未变 / 失败</dt><dd>${escapeHtml(run.unchangedCount)} / ${escapeHtml(run.failedCount)}</dd>`,
      `<dt>分页完整</dt><dd>${run.completePagination ? '是' : '否'}</dd>`,
      '</dl>',
    ].join('');
  };
  const reconciliationRows = wmsReconciliationRuns.map((run) => [
    run.kind ?? '-',
    run.status,
    run.matchedCount,
    run.differenceCount,
    run.unmatchedCount,
    run.completedAt ?? '-',
  ]);
  const wmsReconciliationContent = wmsReconciliationRuns.length === 1
    ? [
        '<dl class="facts">',
        `<dt>Run</dt><dd class="mono">${escapeHtml(wmsReconciliationRuns[0].runId || '-')}</dd>`,
        `<dt>类型</dt><dd>${escapeHtml(wmsReconciliationRuns[0].kind ?? '-')}</dd>`,
        `<dt>状态</dt><dd>${statusBadge(wmsReconciliationRuns[0].status)}</dd>`,
        `<dt>窗口</dt><dd>${escapeHtml(wmsReconciliationRuns[0].windowStart ?? '-')} → ${escapeHtml(wmsReconciliationRuns[0].windowEnd ?? '-')}</dd>`,
        `<dt>匹配</dt><dd>${escapeHtml(wmsReconciliationRuns[0].matchedCount)}</dd>`,
        `<dt>差异</dt><dd>${escapeHtml(wmsReconciliationRuns[0].differenceCount)}</dd>`,
        `<dt>未匹配</dt><dd>${escapeHtml(wmsReconciliationRuns[0].unmatchedCount)}</dd>`,
        `<dt>完成</dt><dd>${escapeHtml(wmsReconciliationRuns[0].completedAt ?? '-')}</dd>`,
        '</dl>',
      ].join('')
    : wmsReconciliationRuns.length > 1
      ? renderTable(
          ['类型', '状态', '匹配', '差异', '未匹配', '完成'],
          reconciliationRows,
          '尚无 WMS 对账运行。',
        )
      : '<p class="empty">尚无 WMS 对账运行。</p>';
  const moduleCards = [
    {
      number: '01',
      name: PRODUCT_MODULE_NAME,
      label: productNeedsAttention
        ? '需处理'
        : moduleLabelForStreams(productSummary),
      tone: productNeedsAttention
        ? 'critical'
        : moduleToneForStreams(productSummary),
      value: productSummary.total === 0
        ? '未发现商品或 SKU 数据流'
        : `${productSummary.freshCount} / ${productSummary.total} 条商品相关数据流新鲜`,
      note: identityConflictCount === null
        ? '商品目录与 SKU 身份；库存单列。'
        : `SKU 身份硬冲突 ${identityConflictCount}；库存单列。`,
    },
    {
      number: '02',
      name: CONTENT_MODULE_NAME,
      label: contentNeedsAttention
        ? '需处理'
        : contentAvailable
          ? '部分可用'
          : '未接入',
      tone: contentNeedsAttention
        ? 'critical'
        : contentAvailable
          ? 'pending'
          : 'pending',
      value: contentAvailable
        ? `${contentAuthorization.latestRecordCount} 条最新授权事实；AUTHORIZED ${contentAuthorization.authorizedCount}`
        : '暂无官方授权投影',
      note: `未知授权 ${contentAuthorization.unknownAuthCount}；AUTHORIZED 只代表官方授权字段，不代表广告资格。拍摄、剪辑、发布尚未接入。`,
    },
    {
      number: '03',
      name: ADS_MODULE_NAME,
      label: adsNeedsAttention
        ? '需处理'
        : adsSummary.total === 0 &&
            !model.officialAdsAccount &&
            workflow.plans.length === 0
          ? '未接入'
          : '部分可用',
      tone: adsNeedsAttention
        ? 'critical'
        : adsSummary.total === 0 &&
            !model.officialAdsAccount &&
            workflow.plans.length === 0
          ? 'pending'
          : 'ok',
      value: model.officialAdsAccount
        ? `官方账户 ${model.officialAdsAccount.currency}/${model.officialAdsAccount.timeZone ?? model.officialAdsAccount.displayTimeZone ?? '-'}`
        : '暂无官方 Ads 账户快照',
      note: `绑定 ${binding.s7_blocked === false ? '通过' : '阻断'}；计划 ${workflow.plans.length}；待控制审批 ${pendingControlCount}。`,
    },
    {
      number: '04',
      name: ORDER_FULFILLMENT_MODULE_NAME,
      label: moduleLabelForStreams(orderFulfillmentSummary),
      tone: moduleToneForStreams(orderFulfillmentSummary),
      value: orderFulfillmentSummary.total === 0
        ? '未发现订单、包裹或轨迹数据流'
        : `${orderFulfillmentSummary.freshCount} / ${orderFulfillmentSummary.total} 条订单履约数据流新鲜`,
      note: '覆盖订单、明细、包裹与轨迹；不产生买家隐私展示。',
    },
    {
      number: '05',
      name: INVENTORY_MODULE_NAME,
      label: wmsNeedsAttention
        ? '需处理'
        : wmsConnected || inventorySummary.total > 0
          ? '部分可用'
          : '未接入',
      tone: wmsNeedsAttention ? 'critical' : 'pending',
      value: wmsConnected
        ? `WMS ${wms.accounts.enabled}/${wms.accounts.total} 已接入；当前视图 ${wms.datasetTotal} 行`
        : inventorySummary.total === 0
          ? '暂无官方库存数据流'
          : `${inventorySummary.freshCount} / ${inventorySummary.total} 条库存数据流新鲜`,
      note: wmsConnected
        ? `SKU 待审映射 ${wms.skuMappings.proposed}；仓库范围待审 ${wms.warehouseMappings.proposed}；WMS 对账：${wmsReconciliationSummary}。`
        : '采购单、在途、供应商与多仓调拨尚未接入。',
    },
    {
      number: '06',
      name: CUSTOMER_SERVICE_MODULE_NAME,
      label: moduleLabelForStreams(customerServiceSummary),
      tone: moduleToneForStreams(customerServiceSummary),
      value: customerServiceSummary.total === 0
        ? '未发现客服/售后数据流'
        : `${customerServiceSummary.freshCount} / ${customerServiceSummary.total} 条客服/售后数据流新鲜`,
      note: '客服仅接入 A1 脱敏会话与消息元数据，不包含回复、改单等业务写操作；完成退款只认官方完成状态。',
    },
    {
      number: '07',
      name: FINANCE_MODULE_NAME,
      label: financeAvailable ? '部分可用' : '未接入',
      tone: 'pending',
      value: financeAvailable
        ? `${financeCoverage.totalSnapshotCount} 个官方平台财务快照`
        : '暂无官方平台财务快照',
      note: '真实采购成本、人工、仓储、银行到账与净利润保持 NULL；平台结算不等于真实利润。',
    },
    {
      number: '08',
      name: OPERATIONS_MODULE_NAME,
      label: opsNeedsAttention ? '需处理' : '运行中',
      tone: opsNeedsAttention ? 'critical' : 'ok',
      value: `${model.streams.length} 条数据流；${pendingApprovals.length} 项待确认审批`,
      note: latest
        ? `最近维护 ${latest.status}；运行 ${failedRunCount} 个失败；审批记录不等于写授权。`
        : `暂无最近维护记录；审批记录不等于写授权。`,
    },
  ];

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>数据中台只读运维审批台</title>
<style>
:root{color-scheme:light;--bg:#f3f5f7;--panel:#fff;--ink:#17212b;--muted:#5f6b76;--line:#dce2e7;--ok:#147a4a;--warn:#9a6200;--bad:#b42318;--accent:#175cd3}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:1500px;margin:0 auto;padding:24px}h1{margin:0 0 4px;font-size:25px}h2{margin:0 0 14px;font-size:18px}h3{margin:18px 0 8px;font-size:15px}
header{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;margin-bottom:16px}.muted{color:var(--muted)}.small{font-size:12px}.mono{font-family:Consolas,"Cascadia Mono",monospace;overflow-wrap:anywhere}
.pill{display:inline-block;border:1px solid var(--line);background:#fff;border-radius:999px;padding:5px 10px;font-weight:600}
.cards{display:grid;grid-template-columns:repeat(5,minmax(150px,1fr));gap:12px;margin:14px 0}.card,.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;box-shadow:0 1px 2px rgba(16,24,40,.04)}
.card{padding:14px}.card .value{font-size:24px;font-weight:700;margin-top:4px}.panel{padding:18px;margin:14px 0}
.alert{padding:12px 14px;border-radius:8px;margin:9px 0;border-left:5px solid}.alert.warn{background:#fff7e6;border-color:var(--warn)}.alert.critical{background:#fff0ee;border-color:var(--bad)}
.badge{display:inline-block;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:700}.badge.ok{color:var(--ok);background:#e9f8f0}.badge.warn{color:var(--warn);background:#fff3d6}.badge.bad{color:var(--bad);background:#ffebe8}
.modules{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.module{position:relative;min-height:166px;padding:16px;border:1px solid var(--line);border-top:4px solid #98a2b3;border-radius:10px;background:#fff}.module.ok{border-top-color:var(--ok)}.module.pending{border-top-color:#98a2b3}.module.critical{border-top-color:var(--bad);background:#fffafa}
.module-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}.module-number{margin-right:6px;color:var(--muted);font-size:12px;font-weight:700}.module h3{margin:0;font-size:16px}.module-badge{display:inline-block;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:700}.module-badge.ok{color:var(--ok);background:#e9f8f0}.module-badge.pending{color:#475467;background:#eef0f3}.module-badge.critical{color:var(--bad);background:#ffebe8}
.module-value{margin:18px 0 8px;font-size:16px;font-weight:700}.module-note{margin:0;color:var(--muted);font-size:13px}
.details-stack{display:grid;gap:10px}.detail{background:var(--panel);border:1px solid var(--line);border-radius:10px}.detail>summary{cursor:pointer;padding:14px 16px;font-weight:700;list-style-position:inside}.detail>summary .muted{font-weight:400}.detail[open]>summary{border-bottom:1px solid var(--line)}.detail-body{padding:16px}.detail-body h3:first-child{margin-top:0}
.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:8px}table{border-collapse:collapse;width:100%;min-width:900px}th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#f8f9fb;font-size:12px;color:var(--muted);position:sticky;top:0}tr:last-child td{border-bottom:0}
.empty{color:var(--muted);padding:8px 0}.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.facts{display:grid;grid-template-columns:150px 1fr;gap:7px 12px;margin:0}.facts dt{color:var(--muted)}.facts dd{margin:0}.conflicts{margin:0;padding-left:20px}.conflicts li+li{margin-top:8px}.note{background:#eef4ff;border-left:4px solid var(--accent);padding:10px 12px;border-radius:6px}
@media(max-width:1000px){.cards{grid-template-columns:repeat(2,1fr)}.modules{grid-template-columns:repeat(2,1fr)}.grid{grid-template-columns:1fr}header{display:block}.pill{margin-top:8px}}
@media(max-width:640px){.modules{grid-template-columns:1fr}}
</style>
</head>
<body>
<main>
<header>
  <div><h1>数据中台只读运维审批台</h1><div class="muted">生成时间 ${escapeHtml(model.generatedAt)}</div></div>
  <div class="pill">本地静态页 · 零端口 · 无写操作</div>
</header>
<section class="panel" id="flow-overview">
  <h2>电商全流程模块</h2>
  <p class="muted">先看业务闭环，再看异常和证据。页面只显示已采集到的官方事实；没有事实的模块明确标为“未接入”。最新官方快照：${escapeHtml(latestOfficialFact ?? '暂无')}。</p>
  <div class="modules">
    ${moduleCards.map((module) => `
    <article class="module ${module.tone}">
      <div class="module-head"><h3><span class="module-number">${module.number}</span>${escapeHtml(module.name)}</h3>${moduleBadge(module.label, module.tone)}</div>
      <div class="module-value">${escapeHtml(module.value)}</div>
      <p class="module-note">${escapeHtml(module.note)}</p>
    </article>`).join('')}
  </div>
</section>
<div class="note"><strong>审批边界与入口：</strong>本页是无脚本、无表单的只读快照，不支持批准、修改预算、创建、启用、暂停或停投广告。需要人工审批、白名单指令或安全事件处理时，请使用受控操作台 <span class="mono">http://127.0.0.1:3210/</span>；操作仍须绑定精确对象、参数卡哈希、币种和金额上限，并经过独立审批与官方回读。</div>
<section class="panel">
  <h2>现在需要处理</h2>
  ${alertRows.length > 0 ? alertRows.join('') : '<p class="empty">当前没有阻塞告警。空记录不代表全部业务已完成，只表示没有已记录异常。</p>'}
</section>
<section class="panel">
  <h2>模块明细</h2>
  <p class="muted">已完成、空记录和普通历史默认折叠；失败、待审批、超期和冲突自动展开。页面每次重建都覆盖旧快照，不追加历史行。</p>
  <div class="details-stack">
    <details class="detail" ${workflowNeedsAttention ? 'open' : ''}>
      <summary>广告投放控制工作流（只读） <span class="muted">计划 ${escapeHtml(workflow.plans.length)} · 待控制审批 ${escapeHtml(pendingControlCount)}</span></summary>
      <div class="detail-body">
        <div class="alert warn"><strong>官方广告写入已接入受控执行链。</strong> 本页仍为只读。真实发送只由受控 CLI 在精确计划、独立审批和计划 SHA-256 确认后执行；本页、控制请求和审批都不构成写授权。</div>
        <h3>计划、审批与执行</h3>
        ${renderTable(['Plan', '操作', '计划状态', '执行状态', 'Campaign', 'USD 上限', 'Approval', '执行错误'], workflowPlanRows, '暂无广告工作流计划。')}
        <h3>不可变日报</h3>
        ${renderTable(['日报', '业务日', 'Campaign', '结论', '已核验现金 USD', '哈希', '停投草稿'], workflowDailyRows, '暂无日报。')}
        <h3>七日报表</h3>
        ${renderTable(['周报', '周期', '现金对账', '已核验现金 USD', '覆盖', '结论', '缺口'], workflowWeeklyRows, '暂无周报。')}
        <h3>调参意图与控制审批</h3>
        ${renderTable(['控制请求', '动作', '审批', '停投草稿', '预演官方工具 / 状态', '策略阻断', '是写授权'], workflowControlRows, '暂无控制请求。')}
      </div>
    </details>
    <details class="detail" ${pendingApprovals.length > 0 || model.currencyConflicts.length > 0 ? 'open' : ''}>
      <summary>审批与官方 Ads 账户 <span class="muted">待确认 ${escapeHtml(pendingApprovals.length)} · 币种冲突 ${escapeHtml(model.currencyConflicts.length)}</span></summary>
      <div class="detail-body">
        <div class="grid">
          <div><h3>官方账户事实</h3><dl class="facts">${accountContent}</dl></div>
          <div><h3>审批冲突检查</h3>${conflictContent}</div>
        </div>
        <h3>参数卡</h3>
        <div class="mono small">${escapeHtml(model.parameterCard.path)}</div>
        <div class="mono small">SHA-256: ${escapeHtml(model.parameterCard.sha256)}</div>
        <h3>审批记录</h3>
        ${renderTable(['记录', '状态', '阶段', '参数卡绑定', '币种', '上限', '文件哈希'], approvalRows, '无审批记录。')}
      </div>
    </details>
    <details class="detail" ${productNeedsAttention || binding.s7_blocked !== false || identityRun?.status === 'failed' || identityRun?.errorPresent === true ? 'open' : ''}>
      <summary>商品与库存 · SKU 身份与 Ads 店铺绑定 <span class="muted">身份硬冲突 ${escapeHtml(identityConflictCount ?? '-')} · 绑定 ${binding.s7_blocked === false ? '通过' : '阻断'}</span></summary>
      <div class="detail-body">
        <div class="grid">
          <div>
            <h3>SKU 身份巡检</h3>
            <dl class="facts">${identityContent}</dl>
            <p class="note">仅官方订单历史可见、当前目录没有的 SKU 属于预期历史身份。它不伪造为当前在售，不进入当前目录分层或候选排名。</p>
            <p class="muted">SKU 身份开放工单：${escapeHtml(identityWorkOrderCount)}</p>
          </div>
          <div>
            <h3>SG Shop 与官方 Store list</h3>
            <dl class="facts">
              <dt>SG Shop ID</dt><dd class="mono">${escapeHtml(binding.shop?.shop_id ?? '-')}</dd>
              <dt>Ads Advertiser ID</dt><dd class="mono">${escapeHtml(binding.advertiser?.advertiser_id ?? '-')}</dd>
              <dt>绑定结论</dt><dd>${binding.s7_blocked === false ? statusBadge('ok') : statusBadge('blocked')}</dd>
              <dt>阻断原因</dt><dd class="mono small">${escapeHtml((binding.block_reasons ?? []).join(', ') || '-')}</dd>
              <dt>报告</dt><dd class="mono small">${escapeHtml(binding.reportPath ?? ADS_SHOP_BINDING_PATH)}</dd>
            </dl>
            ${renderTable(['官方工具', '观测时间', 'Store IDs', 'SG Shop 是否出现'], bindingRows, '无官方 Store list 绑定证据。')}
            <h3>Identity 最新采集</h3>
            ${identityRunContent}
          </div>
        </div>
      </div>
    </details>
    <details class="detail" ${wmsNeedsAttention ? 'open' : ''}>
      <summary>WMS 仓库只读投影 <span class="muted">接入 ${escapeHtml(wms.accounts.enabled)} / ${escapeHtml(wms.accounts.total)} · 观测 ${escapeHtml(wms.datasetTotal)} 行 · 待审映射 ${escapeHtml(wmsPendingMappingCount)} · 对账 ${escapeHtml(wmsReconciliationSummary)} · 维护 ${escapeHtml(wmsLatestMaintenance?.status ?? '-')} · 工单 ${escapeHtml(wmsOpenWorkOrders.length)}</span></summary>
      <div class="detail-body">
        <div class="alert warn"><strong>WMS 受控边界。</strong> 采集保持只读；写入只能走精确计划、独立审批、单次发送和官方回读。TikTok 与 WMS 库存分账保存，不自动求和；待审映射不算已批准。</div>
        <h3>WMS 服务商与账户隔离</h3>
        ${renderTable(
          ['Provider', '状态 / onboarding', '仓 / SKU / 库存 / 辅助', '映射待审 / 已批', '权威已批', '24h 失败', '写计划 / 执行尝试', '最近维护', '最近成功'],
          wmsProviderRows,
          '暂无 WMS 服务商账户。',
        )}
        <h3>最近自动维护</h3>
        ${wmsMaintenanceContent}
        <h3>WMS 未关闭工单</h3>
        ${renderTable(['级别', '类别', '标题', '状态', '最近出现', '次数'], wmsWorkOrderRows, '无 WMS 未关闭工单。')}
        <div class="grid">
          <div><h3>最近全量快照</h3>${renderWmsRun(wms.latestSnapshot, '尚无 WMS 全量快照。')}</div>
          <div><h3>最近详情刷新</h3>${renderWmsRun(wms.latestDetail, '尚无 WMS 详情刷新。')}</div>
        </div>
        <h3>当前视图观测数</h3>
        ${renderTable(['WMS 当前视图', '行数'], wmsDatasetRows, '暂无 WMS 观测。')}
        <div class="grid">
          <div><h3>详情补数进度</h3>${renderTable(['状态', '项目数'], wmsDetailRows, '暂无详情补数记录。')}</div>
          <div><h3>WMS 对账（各类型最新）</h3>${wmsReconciliationContent}</div>
        </div>
        <h3>映射审批边界</h3>
        ${renderTable(['映射', '待审', '已批准', '已拒绝', '已退役'], wmsMappingRows, '暂无映射记录。')}
        <h3>连接覆盖（最新维护）</h3>
        ${renderTable(
          ['对象', 'TikTok', 'WMS', '唯一候选', '多候选 T / W', '未匹配 T / W', '已批准', '批准目标缺失'],
          wmsCoverageRows,
          '暂无连接覆盖审计。',
        )}
        <h3>库存权威覆盖（实时只读）</h3>
        ${renderTable(
          ['库存仓', '已覆盖', '缺口', '待审', '已批准', '已拒绝', '已退役'],
          wmsAuthorityCoverageRows,
          '暂无库存权威覆盖审计。',
        )}
        <div class="grid">
          <div><h3>Webhook 投递</h3>${renderTable(['状态', '次数'], wmsDeliveryRows, '暂无 Webhook 投递。')}</div>
          <div><h3>只读刷新队列</h3>${renderTable(['状态', '次数'], wmsActionRows, '暂无刷新队列记录。')}</div>
        </div>
      </div>
    </details>
    <details class="detail" ${contentNeedsAttention ? 'open' : ''}>
      <summary>内容授权投影 <span class="muted">最新事实 ${escapeHtml(contentAuthorization.latestRecordCount)} · 未知授权 ${escapeHtml(contentAuthorization.unknownAuthCount)}</span></summary>
      <div class="detail-body">
        <dl class="facts">${contentAuthorizationContent}</dl>
        <p class="note">未知授权不等于未授权。官方 AUTHORIZED 只代表授权字段，不代表广告资格、可投放性或已有可用视频数量。</p>
        <p class="muted">当前仅投影官方视频授权事实；拍摄、剪辑、批量生产、上传与发布尚未接入。</p>
      </div>
    </details>
    <details class="detail">
      <summary>官方平台财务覆盖 <span class="muted">快照 ${escapeHtml(financeCoverage.totalSnapshotCount)} · 最近抓取 ${escapeHtml(financeCoverage.latestFetchedAt ?? '-')}</span></summary>
      <div class="detail-body">
        <dl class="facts">${financeCoverageContent}</dl>
        <p class="note">平台结算只作经营参考。真实采购成本、人工、仓储、银行到账、现金净消耗与净利润保持 NULL；平台结算不等于真实利润。</p>
      </div>
    </details>
    <details class="detail" ${unhealthyStreams.length > 0 ? 'open' : ''}>
      <summary>数据流时效与完整性 <span class="muted">${escapeHtml(model.streams.length)} 条数据流 · 异常 ${escapeHtml(unhealthyStreams.length)}</span></summary>
      <div class="detail-body">
        ${renderTable(['数据流', '状态', '最近官方观测', '已过 / SLA', '记录数', '完整性', '采集器'], streamRows, '无数据流。')}
      </div>
    </details>
    <details class="detail" ${model.incrementalStates.some((item) => item.consecutiveFailures > 0 || item.hasLastError) ? 'open' : ''}>
      <summary>Ads 增量水位 <span class="muted">${escapeHtml(model.incrementalStates.length)} 个作用域</span></summary>
      <div class="detail-body">
        <p class="muted">只有完整成功、未截断且无失败作用域时才推进。失败时保留上次成功窗口。</p>
        ${renderTable(['作用域', '工具', '最近成功', '成功窗口', '业务日', '最近对账成功', '连续失败', '存在错误'], incrementalRows, '暂无增量水位。')}
      </div>
    </details>
    <details class="detail" ${model.openWorkOrders.length > 0 ? 'open' : ''}>
      <summary>未关闭工单 <span class="muted">${escapeHtml(orderCounts.open ?? 0)} 个</span></summary>
      <div class="detail-body">
        ${renderTable(['级别', '类别', '数据流', '标题', '状态', '最近出现', '次数'], orderRows, '无未关闭工单。')}
      </div>
    </details>
    <details class="detail" ${failedRecentRuns.length > 0 ? 'open' : ''}>
      <summary>运行与变化记录 <span class="muted">最近运行 ${escapeHtml(model.recentRuns.length)} · 失败 ${escapeHtml(failedRecentRuns.length)}</span></summary>
      <div class="detail-body">
        <div class="grid">
          <div><h3>最近采集运行</h3>${renderTable(['Run', '命令', '状态', '开始', '耗时', '错误'], runRows, '暂无运行记录。')}</div>
          <div><h3>近 24 小时哈希变化</h3>${renderTable(['数据流', '变化数', '首次变化', '最近变化'], changeRows, '无新变化。')}</div>
        </div>
      </div>
    </details>
    <details class="detail">
      <summary>安全与数据边界</summary>
      <div class="detail-body">
        <ul>
          <li>页面不展示 Token、Cookie、授权码、签名 URL、联系人、公司证照或官方原始响应。</li>
          <li>错误只显示发生与否，不把可能含敏感参数的外部错误文本写入静态页。</li>
          <li>原始官方响应仍保存在不可变对象库；页面只是运维派生视图。</li>
        </ul>
      </div>
    </details>
  </div>
</section>
</main>
</body>
</html>
`;
}

export async function writeOpsConsole({
  outputPath = DEFAULT_OUTPUT_PATH,
  model,
} = {}) {
  const consoleModel = model ?? await getOpsConsoleModel();
  const html = renderOpsConsoleHtml(consoleModel);
  const target = path.resolve(outputPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, html, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  await fs.rename(temporary, target);
  return {
    outputPath: target,
    generatedAt: consoleModel.generatedAt,
    bytes: Buffer.byteLength(html, 'utf8'),
    readOnly: true,
  };
}
