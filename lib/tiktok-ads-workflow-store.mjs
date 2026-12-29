import crypto from 'node:crypto';
import { getPool, withTransaction } from './postgres.mjs';
import {
  canonicalJson,
  sha256Canonical,
  validateApproval,
  validateControlRequest,
  validateControlReview,
  validatePlan,
  validateWeeklyReport,
  workflowStates,
} from './tiktok-ads-workflow.mjs';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function defaultId() {
  return crypto.randomUUID();
}

function findCampaignId(value, seen = new Set()) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return findCampaignId(JSON.parse(trimmed), seen);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (typeof value.campaign_id === 'string' && value.campaign_id.trim() !== '') {
    return value.campaign_id;
  }
  for (const child of Object.values(value)) {
    const found = findCampaignId(child, seen);
    if (found) {
      return found;
    }
  }
  return null;
}

function findSessionId(value, seen = new Set()) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return findSessionId(JSON.parse(trimmed), seen);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (typeof value.session_id === 'string' && value.session_id.trim() !== '') {
    return value.session_id;
  }
  for (const child of Object.values(value)) {
    const found = findSessionId(child, seen);
    if (found) {
      return found;
    }
  }
  return null;
}

function assertTransition(actual, allowed, message) {
  if (!allowed.includes(actual)) {
    throw new Error(`${message}: current state is ${actual}`);
  }
}

export function planFromStoredRecord(record) {
  if (!record) {
    return null;
  }
  const createdAt =
    record.created_at instanceof Date
      ? record.created_at.toISOString()
      : record.created_at;
  return {
    schema_version: record.schema_version,
    plan_id: record.plan_id,
    created_at: createdAt,
    created_by: record.created_by,
    operation: record.operation,
    advertiser_id: record.advertiser_id,
    shop_id: record.shop_id,
    store_id: record.store_id,
    store_authorized_bc_id: record.store_authorized_bc_id,
    currency:
      typeof record.currency === 'string'
        ? record.currency.trim()
        : record.currency,
    cash_cap_minor: Number(record.cash_cap_minor),
    request_id: record.request_id,
    planned_days: Number(record.planned_days),
    expected_operation_status: record.expected_operation_status,
    target_campaign_id: record.target_campaign_id,
    parameters: clone(record.parameters),
  };
}

function dateText(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('stored business date is invalid');
    }
    const year = String(value.getFullYear()).padStart(4, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

function summarizeVerifiedCashPosition(evidenceRows) {
  const evidenceByDay = new Map();
  for (const evidence of evidenceRows) {
    const key = `${evidence.campaign_id}:${dateText(evidence.business_date)}`;
    const rows = evidenceByDay.get(key) ?? [];
    rows.push(evidence);
    evidenceByDay.set(key, rows);
  }
  if (evidenceRows.length === 0) {
    return {
      status: 'missing',
      evidence_days: 0,
      verified_total_minor: 0,
      conflict_days: 0,
    };
  }
  let total = 0;
  let conflictDays = 0;
  for (const rows of evidenceByDay.values()) {
    let latestTimestamp = Number.NEGATIVE_INFINITY;
    let latestAmounts = new Set();
    let invalid = false;
    for (const evidence of rows) {
      const amount = Number(evidence.net_spend_minor);
      if (
        evidence.currency !== 'USD' ||
        !Number.isSafeInteger(amount) ||
        amount < 0
      ) {
        invalid = true;
        continue;
      }
      const rawVerifiedAt =
        evidence.verified_at instanceof Date
          ? evidence.verified_at.toISOString()
          : evidence.verified_at;
      const timestamp = Date.parse(rawVerifiedAt);
      if (!Number.isFinite(timestamp)) {
        invalid = true;
        continue;
      }
      if (timestamp > latestTimestamp) {
        latestTimestamp = timestamp;
        latestAmounts = new Set([amount]);
      } else if (timestamp === latestTimestamp) {
        latestAmounts.add(amount);
      }
    }
    if (invalid || latestAmounts.size !== 1) {
      conflictDays += 1;
      continue;
    }
    total += [...latestAmounts][0];
  }
  if (conflictDays > 0) {
    return {
      status: 'conflict',
      evidence_days: evidenceByDay.size,
      verified_total_minor: null,
      conflict_days: conflictDays,
    };
  }
  if (!Number.isSafeInteger(total)) {
    throw new Error('Verified cumulative cash exceeds the safe integer range');
  }
  return {
    status: 'verified',
    evidence_days: evidenceByDay.size,
    verified_total_minor: total,
    conflict_days: 0,
  };
}

function monitorSnapshotFromRow(row) {
  return {
    monitoring_run_id: row.monitoring_run_id,
    tool_name: row.tool_name,
    advertiser_id: row.advertiser_id,
    campaign_id: row.campaign_id,
    timezone: row.timezone,
    business_date: dateText(row.business_date),
    currency:
      typeof row.currency === 'string' ? row.currency.trim() : row.currency,
    raw_response_sha256: String(row.raw_response_sha256).trim(),
    metrics: clone(row.metrics),
    dimensions: clone(row.dimensions),
    gaps: clone(row.gaps),
    source_kind: row.source_kind,
    captured_at: new Date(row.captured_at).toISOString(),
  };
}

function dailyReportFromRow(row) {
  return {
    report_id: row.report_id,
    report_sha256: String(row.report_sha256).trim(),
    plan_id: row.plan_id,
    campaign_id: row.campaign_id,
    business_date: dateText(row.business_date),
    decision: row.decision,
    observed_cash_spend_minor: Number(row.observed_cash_spend_minor),
    report: clone(row.report),
    stop_plan_id: row.stop_plan_id,
    created_at: new Date(row.created_at).toISOString(),
  };
}

function weeklyReportFromRow(row) {
  return {
    weekly_report_id: row.weekly_report_id,
    weekly_report_sha256: String(row.weekly_report_sha256).trim(),
    plan_id: row.plan_id,
    campaign_id: row.campaign_id,
    period_start: dateText(row.period_start),
    period_end: dateText(row.period_end),
    decision: row.guardrail?.decision ?? null,
    cash_status: row.cash_reconciliation?.status ?? null,
    report: clone(row.report),
    created_at: new Date(row.created_at).toISOString(),
  };
}

function controlRequestFromRow(row) {
  return {
    control_request_id: row.control_request_id,
    control_request_sha256: String(row.control_request_sha256).trim(),
    plan_id: row.plan_id,
    campaign_id: row.campaign_id,
    weekly_report_id: row.weekly_report_id,
    action: row.action,
    requested_by: row.requested_by,
    requested_at: new Date(row.requested_at).toISOString(),
    materialized_stop_plan_id: row.materialized_stop_plan_id,
    request: clone(row.request),
    created_at: new Date(row.created_at).toISOString(),
  };
}

function controlReviewFromRow(row) {
  return {
    review_id: row.review_id,
    review_sha256: String(row.review_sha256).trim(),
    control_request_id: row.control_request_id,
    decision: row.decision,
    reviewed_by: row.reviewed_by,
    reviewed_at: new Date(row.reviewed_at).toISOString(),
    review: clone(row.review),
    created_at: new Date(row.created_at).toISOString(),
  };
}

export class InMemoryAdsWorkflowRepository {
  constructor({ idFactory = defaultId } = {}) {
    this.idFactory = idFactory;
    this.plans = new Map();
    this.approvals = new Map();
    this.executions = new Map();
    this.executionsByPlan = new Map();
    this.monitorSnapshots = [];
    this.cashEvidence = new Map();
    this.dailyReports = new Map();
    this.weeklyReports = new Map();
    this.controlRequests = new Map();
    this.controlReviews = new Map();
    this.auditEvents = [];
  }

  async savePlan(plan) {
    const checked = validatePlan(plan);
    const existing = this.plans.get(plan.plan_id);
    if (existing) {
      if (existing.plan_sha256 !== checked.plan_sha256) {
        throw new Error('plan_id already exists with different content');
      }
      return existing;
    }
    const record = {
      ...clone(plan),
      plan_sha256: checked.plan_sha256,
      state: workflowStates.draft,
    };
    this.plans.set(plan.plan_id, record);
    this.auditEvents.push({
      event_type: 'plan_saved',
      plan_id: plan.plan_id,
      occurred_at: plan.created_at,
    });
    return clone(record);
  }

  async saveApproval(approval) {
    const storedPlan = this.plans.get(approval.plan_id);
    if (!storedPlan) {
      throw new Error(`plan not found: ${approval.plan_id}`);
    }
    const {
      plan_sha256: storedPlanSha256,
      state: storedPlanState,
      ...plan
    } = clone(storedPlan);
    validateApproval(plan, approval, new Date(approval.approved_at));
    if (this.approvals.has(approval.approval_id)) {
      const existing = this.approvals.get(approval.approval_id);
      if (existing.approval_record_sha256 !== approval.approval_record_sha256) {
        throw new Error('approval_id already exists with different content');
      }
      return clone(existing);
    }
    this.approvals.set(approval.approval_id, clone(approval));
    if (storedPlanState === workflowStates.draft) {
      storedPlan.state = workflowStates.approved;
    }
    this.auditEvents.push({
      event_type: 'approval_saved',
      plan_id: plan.plan_id,
      occurred_at: approval.approved_at,
    });
    return clone(approval);
  }

  async claimDispatch(plan, approval, invocationSha256, now) {
    const planCheck = validatePlan(plan);
    const approvalCheck = validateApproval(plan, approval, now);
    if (
      planCheck.invocation_sha256 !== invocationSha256 ||
      approvalCheck.invocation_sha256 !== invocationSha256
    ) {
      throw new Error('Dispatch invocation SHA-256 does not match the exact plan');
    }
    const storedPlan = this.plans.get(plan.plan_id);
    if (!storedPlan) {
      throw new Error(`plan not found: ${plan.plan_id}`);
    }
    if (storedPlan.plan_sha256 !== approval.plan_sha256) {
      throw new Error('stored plan hash does not match approval');
    }
    const existingId = this.executionsByPlan.get(plan.plan_id);
    if (existingId) {
      return {
        shouldDispatch: false,
        execution: clone(this.executions.get(existingId)),
      };
    }
    const storedApproval = this.approvals.get(approval.approval_id);
    if (
      !storedApproval ||
      storedApproval.approval_record_sha256 !==
        approval.approval_record_sha256 ||
      canonicalJson(storedApproval) !== canonicalJson(approval)
    ) {
      throw new Error('approval is missing from the workflow ledger or differs');
    }
    assertTransition(
      storedPlan.state,
      [workflowStates.draft, workflowStates.approved],
      'plan cannot enter dispatch',
    );
    const execution = {
      execution_id: this.idFactory(),
      plan_id: plan.plan_id,
      approval_id: approval.approval_id,
      request_id: plan.request_id,
      invocation_sha256: invocationSha256,
      state: workflowStates.dispatching,
      dispatch_attempts: 1,
      dispatch_started_at: new Date(now).toISOString(),
      dispatch_completed_at: null,
      response_sha256: null,
      response: null,
      external_campaign_id: null,
      external_session_id: null,
      readback_sha256: null,
      readback: null,
      last_error: null,
      recorded_spend_minor: 0,
    };
    this.executions.set(execution.execution_id, execution);
    this.executionsByPlan.set(plan.plan_id, execution.execution_id);
    storedPlan.state = workflowStates.dispatching;
    return { shouldDispatch: true, execution: clone(execution) };
  }

  async markDispatched(executionId, response, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [workflowStates.dispatching],
      'execution cannot be marked dispatched',
    );
    execution.state = workflowStates.dispatched;
    execution.response = clone(response);
    execution.response_sha256 = sha256Canonical(response);
    execution.external_campaign_id = findCampaignId(response);
    execution.external_session_id = findSessionId(response);
    execution.dispatch_completed_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.dispatched;
    return clone(execution);
  }

  async beginReadback(executionId, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [workflowStates.dispatched, workflowStates.readbackPending],
      'execution cannot enter readback',
    );
    execution.state = workflowStates.readbackPending;
    execution.readback_started_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.readbackPending;
    return clone(execution);
  }

  async markReadbackPending(executionId, error, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [workflowStates.dispatched, workflowStates.readbackPending],
      'execution cannot remain pending readback',
    );
    execution.state = workflowStates.readbackPending;
    execution.last_error = clone(error);
    execution.updated_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.readbackPending;
    return clone(execution);
  }

  async markVerified(executionId, verified, actual, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [
        workflowStates.dispatching,
        workflowStates.dispatched,
        workflowStates.readbackPending,
        workflowStates.unknown,
      ],
      'execution cannot be verified',
    );
    execution.state = workflowStates.verified;
    execution.external_campaign_id = verified.campaign_id;
    if (verified.session_id !== undefined) {
      execution.external_session_id = verified.session_id;
    }
    execution.readback_sha256 = verified.readback_sha256;
    execution.readback = clone(actual);
    execution.last_error = null;
    execution.updated_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.verified;
    return clone(execution);
  }

  async markUncertain(executionId, requestId, error, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [workflowStates.dispatching],
      'execution cannot be marked uncertain',
    );
    if (execution.request_id !== requestId) {
      throw new Error('uncertain dispatch request_id mismatch');
    }
    execution.state = workflowStates.unknown;
    execution.last_error = clone(error);
    execution.updated_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.unknown;
    return clone(execution);
  }

  async markUnknown(executionId, error, actual, now) {
    const execution = this.#execution(executionId);
    assertTransition(
      execution.state,
      [
        workflowStates.dispatching,
        workflowStates.dispatched,
        workflowStates.readbackPending,
        workflowStates.unknown,
      ],
      'execution cannot be marked unknown',
    );
    execution.state = workflowStates.unknown;
    execution.last_error = clone(error);
    execution.readback = clone(actual);
    execution.updated_at = new Date(now).toISOString();
    this.plans.get(execution.plan_id).state = workflowStates.unknown;
    return clone(execution);
  }

  async recordMonitorSnapshot(snapshot) {
    const existing = this.monitorSnapshots.find(
      (item) =>
        item.monitoring_run_id === snapshot.monitoring_run_id &&
        item.tool_name === snapshot.tool_name,
    );
    if (existing) {
      if (existing.raw_response_sha256 !== snapshot.raw_response_sha256) {
        throw new Error('monitor snapshot key exists with different raw response');
      }
      return clone(existing);
    }
    this.monitorSnapshots.push(clone(snapshot));
    return clone(snapshot);
  }

  async saveCashEvidence(evidence) {
    const existing = this.cashEvidence.get(evidence.evidence_id);
    if (existing) {
      if (existing.evidence_sha256 !== evidence.evidence_sha256) {
        throw new Error('cash evidence_id already exists with different content');
      }
      return clone(existing);
    }
    this.cashEvidence.set(evidence.evidence_id, clone(evidence));
    return clone(evidence);
  }

  async listMonitorSnapshotsForDay({
    advertiserId,
    campaignId,
    businessDate,
  }) {
    return this.monitorSnapshots
      .filter(
        (snapshot) =>
          snapshot.advertiser_id === advertiserId &&
          snapshot.campaign_id === campaignId &&
          dateText(snapshot.business_date) === businessDate,
      )
      .map(clone);
  }

  async listCashEvidenceForDay({
    advertiserId,
    campaignId,
    businessDate,
  }) {
    return [...this.cashEvidence.values()]
      .filter(
        (evidence) =>
          evidence.advertiser_id === advertiserId &&
          evidence.campaign_id === campaignId &&
          dateText(evidence.business_date) === businessDate,
      )
      .map(clone);
  }

  async getVerifiedCashPosition({ advertiserId }) {
    const rows = [...this.cashEvidence.values()].filter(
      (evidence) => evidence.advertiser_id === advertiserId,
    );
    return summarizeVerifiedCashPosition(rows);
  }

  async listDailyReportsForRange({
    planId,
    campaignId,
    startDate,
    endDate,
  }) {
    return [...this.dailyReports.values()]
      .filter((record) => {
        const date = dateText(record.business_date);
        return (
          record.plan_id === planId &&
          record.campaign_id === campaignId &&
          date >= startDate &&
          date <= endDate
        );
      })
      .sort((left, right) =>
        left.created_at.localeCompare(right.created_at),
      )
      .map(clone);
  }

  async saveDailyReport(report) {
    const existing = this.dailyReports.get(report.report_id);
    if (existing) {
      if (existing.report_sha256 !== report.report_sha256) {
        throw new Error('daily report_id already exists with different content');
      }
      return clone(existing);
    }
    const recorded = {
      report_id: report.report_id,
      report_sha256: report.report_sha256,
      plan_id: report.plan_id,
      campaign_id: report.campaign_id,
      business_date: report.business_date,
      decision: report.guardrail.decision,
      observed_cash_spend_minor:
        report.guardrail.observed_cash_spend_minor,
      report: clone(report),
      stop_plan_id: null,
      created_at: new Date().toISOString(),
    };
    this.dailyReports.set(report.report_id, recorded);
    return clone(recorded);
  }

  async saveWeeklyReport(report) {
    const checked = validateWeeklyReport(report);
    const storedPlan = this.plans.get(report.plan_id);
    if (!storedPlan) {
      throw new Error(`plan not found: ${report.plan_id}`);
    }
    if (String(storedPlan.plan_sha256).trim() !== report.plan_sha256) {
      throw new Error('stored plan hash does not match weekly report');
    }
    if (
      storedPlan.operation !== 'gmv_max_create' ||
      storedPlan.advertiser_id !== report.advertiser_id ||
      storedPlan.shop_id !== report.shop_id ||
      Number(storedPlan.cash_cap_minor) !== report.cash_cap_minor
    ) {
      throw new Error('weekly report does not bind the stored plan');
    }
    const executionId = this.executionsByPlan.get(report.plan_id);
    const execution = executionId
      ? this.executions.get(executionId)
      : null;
    if (
      !execution ||
      execution.state !== workflowStates.verified ||
      execution.external_campaign_id !== report.campaign_id
    ) {
      throw new Error(
        'weekly report requires a verified execution and exact campaign binding',
      );
    }
    const existing = this.weeklyReports.get(report.weekly_report_id);
    if (existing) {
      if (existing.weekly_report_sha256 !== checked.weekly_report_sha256) {
        throw new Error(
          'weekly report_id already exists with different content',
        );
      }
      return clone(existing);
    }
    const recorded = {
      weekly_report_id: report.weekly_report_id,
      weekly_report_sha256: checked.weekly_report_sha256,
      plan_id: report.plan_id,
      campaign_id: report.campaign_id,
      period_start: report.period_start,
      period_end: report.period_end,
      decision: report.guardrail.decision,
      cash_status: report.cash_reconciliation.status,
      report: clone(report),
      created_at: new Date().toISOString(),
    };
    this.weeklyReports.set(report.weekly_report_id, recorded);
    this.auditEvents.push({
      event_type: 'weekly_report_saved',
      plan_id: report.plan_id,
      occurred_at: recorded.created_at,
    });
    return clone(recorded);
  }

  async getWeeklyReport(weeklyReportId) {
    const record = this.weeklyReports.get(weeklyReportId);
    return record ? clone(record) : null;
  }

  async listWeeklyReports({ limit = 100 } = {}) {
    return [...this.weeklyReports.values()]
      .sort((left, right) =>
        right.created_at.localeCompare(left.created_at),
      )
      .slice(0, limit)
      .map(clone);
  }

  async saveControlRequest(request) {
    const checked = validateControlRequest(request);
    const storedPlan = this.plans.get(request.plan_id);
    if (!storedPlan) {
      throw new Error(`plan not found: ${request.plan_id}`);
    }
    if (String(storedPlan.plan_sha256).trim() !== request.plan_sha256) {
      throw new Error('stored plan hash does not match control request');
    }
    if (
      storedPlan.operation !== 'gmv_max_create' ||
      storedPlan.advertiser_id !== request.advertiser_id ||
      storedPlan.shop_id !== request.shop_id ||
      Number(storedPlan.cash_cap_minor) !== request.cash_cap_minor
    ) {
      throw new Error('control request does not bind the stored plan');
    }
    const executionId = this.executionsByPlan.get(request.plan_id);
    const execution = executionId
      ? this.executions.get(executionId)
      : null;
    if (
      !execution ||
      execution.state !== workflowStates.verified ||
      execution.external_campaign_id !== request.campaign_id
    ) {
      throw new Error(
        'control request requires a verified execution and exact campaign binding',
      );
    }
    const weekly = this.weeklyReports.get(request.weekly_report_id);
    if (
      !weekly ||
      weekly.weekly_report_sha256 !== request.weekly_report_sha256 ||
      weekly.report?.plan_id !== request.plan_id ||
      weekly.report?.plan_sha256 !== request.plan_sha256 ||
      weekly.report?.campaign_id !== request.campaign_id ||
      weekly.report?.period_start !== request.period_start ||
      weekly.report?.period_end !== request.period_end
    ) {
      throw new Error(
        'control request requires the exact stored weekly report',
      );
    }
    const existing = this.controlRequests.get(request.control_request_id);
    if (existing) {
      if (existing.control_request_sha256 !== checked.control_request_sha256) {
        throw new Error(
          'control_request_id already exists with different content',
        );
      }
      return clone(existing);
    }
    const recorded = {
      control_request_id: request.control_request_id,
      control_request_sha256: checked.control_request_sha256,
      plan_id: request.plan_id,
      campaign_id: request.campaign_id,
      weekly_report_id: request.weekly_report_id,
      action: request.action,
      requested_by: request.requested_by,
      requested_at: request.requested_at,
      materialized_stop_plan_id: null,
      request: clone(request),
      created_at: new Date().toISOString(),
    };
    this.controlRequests.set(request.control_request_id, recorded);
    this.auditEvents.push({
      event_type: 'control_request_saved',
      plan_id: request.plan_id,
      occurred_at: recorded.created_at,
    });
    return clone(recorded);
  }

  async getControlRequest(controlRequestId) {
    const record = this.controlRequests.get(controlRequestId);
    return record ? clone(record) : null;
  }

  async listControlRequests({ limit = 100 } = {}) {
    return [...this.controlRequests.values()]
      .sort((left, right) =>
        right.created_at.localeCompare(left.created_at),
      )
      .slice(0, limit)
      .map(clone);
  }

  async saveControlReview(review) {
    const requestRecord = this.controlRequests.get(review.control_request_id);
    if (!requestRecord) {
      throw new Error(
        `control request not found: ${review.control_request_id}`,
      );
    }
    validateControlRequest(requestRecord.request);
    const checked = validateControlReview(requestRecord.request, review);
    const existing = this.controlReviews.get(review.review_id);
    if (existing) {
      if (existing.review_sha256 !== checked.review_sha256) {
        throw new Error('review_id already exists with different content');
      }
      return clone(existing.review);
    }
    const existingForRequest = [...this.controlReviews.values()].find(
      (item) => item.control_request_id === review.control_request_id,
    );
    if (existingForRequest) {
      throw new Error(
        'control request already has an immutable review record',
      );
    }
    const recorded = {
      review_id: review.review_id,
      review_sha256: checked.review_sha256,
      control_request_id: review.control_request_id,
      decision: review.decision,
      reviewed_by: review.reviewed_by,
      reviewed_at: review.reviewed_at,
      review: clone(review),
      created_at: new Date().toISOString(),
    };
    this.controlReviews.set(review.review_id, recorded);
    this.auditEvents.push({
      event_type: 'control_review_saved',
      plan_id: requestRecord.plan_id,
      occurred_at: recorded.created_at,
    });
    return clone(review);
  }

  async getControlReviewForRequest(controlRequestId) {
    const record = [...this.controlReviews.values()].find(
      (item) => item.control_request_id === controlRequestId,
    );
    return record ? clone(record) : null;
  }

  async listControlReviews({ limit = 100 } = {}) {
    return [...this.controlReviews.values()]
      .sort((left, right) =>
        right.created_at.localeCompare(left.created_at),
      )
      .slice(0, limit)
      .map(clone);
  }

  async createStopPlanForControlRequest(
    controlRequestId,
    plan,
    now = new Date(),
  ) {
    const requestRecord = this.controlRequests.get(controlRequestId);
    if (!requestRecord) {
      throw new Error(`control request not found: ${controlRequestId}`);
    }
    const request = requestRecord.request;
    validateControlRequest(request);
    const updateActions = new Set([
      'decrease_budget',
      'increase_budget',
      'set_target_roas',
    ]);
    if (
      request.action !== 'prepare_stop'
      && !updateActions.has(request.action)
    ) {
      throw new Error(
        'only an approved stop or update control request can materialize a plan',
      );
    }
    const reviewRecord = [...this.controlReviews.values()].find(
      (item) => item.control_request_id === controlRequestId,
    );
    if (!reviewRecord || reviewRecord.decision !== 'approve') {
      throw new Error(
        'control plan materialization requires an approved immutable control review',
      );
    }
    validateControlReview(request, reviewRecord.review);
    const weekly = this.weeklyReports.get(request.weekly_report_id);
    if (request.action === 'prepare_stop' && (
      !weekly ||
      weekly.report?.guardrail?.decision !== 'stop_required'
    )) {
      throw new Error(
        'prepare_stop requires a stored stop_required weekly report',
      );
    }
    if (
      requestRecord.materialized_stop_plan_id &&
      this.plans.has(requestRecord.materialized_stop_plan_id)
    ) {
      return {
        created: false,
        plan: clone(this.plans.get(requestRecord.materialized_stop_plan_id)),
      };
    }
    const expectedOperation =
      request.action === 'prepare_stop'
        ? 'gmv_max_stop'
        : 'gmv_max_update';
    if (
      plan.operation !== expectedOperation ||
      plan.target_campaign_id !== request.campaign_id
    ) {
      throw new Error(
        'materialized plan does not bind the control request campaign and action',
      );
    }
    const saved = await this.savePlan(plan);
    requestRecord.materialized_stop_plan_id = plan.plan_id;
    this.auditEvents.push({
      event_type: `${plan.operation}_plan_prepared_from_control_request`,
      plan_id: plan.plan_id,
      occurred_at: new Date(now).toISOString(),
    });
    return {
      created: true,
      plan: clone(saved),
    };
  }

  async createStopPlanForReport(reportId, plan, now = new Date()) {
    const report = this.dailyReports.get(reportId);
    if (!report) {
      throw new Error(`daily report not found: ${reportId}`);
    }
    if (report.decision !== 'stop_required') {
      throw new Error('stop plan can only be created for a stop_required daily report');
    }
    if (
      plan.operation !== 'gmv_max_stop' ||
      plan.target_campaign_id !== report.campaign_id
    ) {
      throw new Error('stop plan does not bind the daily report campaign');
    }
    if (report.stop_plan_id) {
      const existingPlan = this.plans.get(report.stop_plan_id);
      return {
        created: false,
        plan: clone(existingPlan),
      };
    }
    validatePlan(plan);
    const saved = await this.savePlan(plan);
    report.stop_plan_id = plan.plan_id;
    return {
      created: true,
      plan: clone(saved),
    };
  }

  async getDailyReport(reportId) {
    const report = this.dailyReports.get(reportId);
    return report ? clone(report) : null;
  }

  async getPlan(planId) {
    return planFromStoredRecord(this.plans.get(planId));
  }

  async getStoredPlan(planId) {
    return clone(this.plans.get(planId));
  }

  async getApproval(approvalId) {
    return clone(this.approvals.get(approvalId));
  }

  async getExecutionByPlan(planId) {
    const executionId = this.executionsByPlan.get(planId);
    return executionId ? clone(this.executions.get(executionId)) : null;
  }

  #execution(executionId) {
    const execution = this.executions.get(executionId);
    if (!execution) {
      throw new Error(`execution not found: ${executionId}`);
    }
    return execution;
  }
}

function executionFromRow(row) {
  return {
    execution_id: row.execution_id,
    plan_id: row.plan_id,
    approval_id: row.approval_id,
    request_id: row.request_id,
    invocation_sha256: row.invocation_sha256,
    state: row.state,
    dispatch_attempts: row.dispatch_attempts,
    dispatch_started_at: row.dispatch_started_at,
    dispatch_completed_at: row.dispatch_completed_at,
    response_sha256: row.response_sha256,
    response: row.response,
    external_campaign_id: row.external_campaign_id,
    external_session_id: row.external_session_id ?? null,
    readback_sha256: row.readback_sha256,
    readback: row.readback,
    last_error: row.last_error,
    recorded_spend_minor: Number(row.recorded_spend_minor),
  };
}

export class PostgresAdsWorkflowRepository {
  constructor({
    idFactory = defaultId,
    database = getPool(),
    transaction = withTransaction,
  } = {}) {
    this.idFactory = idFactory;
    this.database = database;
    this.transaction = transaction;
  }

  async savePlan(plan) {
    const checked = validatePlan(plan);
    const result = await this.database.query(
      `INSERT INTO ad_workflow.plan (
         plan_id, schema_version, plan_sha256, operation, advertiser_id,
         shop_id, store_id, store_authorized_bc_id, currency, cash_cap_minor,
         request_id, planned_days, expected_operation_status,
         target_campaign_id, parameters, state, created_by, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15::jsonb, 'draft', $16, $17
       )
       ON CONFLICT (plan_id) DO NOTHING
       RETURNING *`,
      [
        plan.plan_id,
        plan.schema_version,
        checked.plan_sha256,
        plan.operation,
        plan.advertiser_id,
        plan.shop_id,
        plan.store_id,
        plan.store_authorized_bc_id,
        plan.currency,
        plan.cash_cap_minor,
        plan.request_id,
        plan.planned_days,
        plan.expected_operation_status,
        plan.target_campaign_id,
        canonicalJson(plan.parameters),
        plan.created_by,
        plan.created_at,
      ],
    );
    if (result.rowCount === 1) {
      return result.rows[0];
    }
    const existing = await this.database.query(
      'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
      [plan.plan_id],
    );
    if (existing.rows[0]?.plan_sha256.trim() !== checked.plan_sha256) {
      throw new Error('plan_id already exists with different content');
    }
    return existing.rows[0];
  }

  async saveApproval(approval) {
    return this.transaction(async (client) => {
      const planResult = await client.query(
        'SELECT * FROM ad_workflow.plan WHERE plan_id = $1 FOR UPDATE',
        [approval.plan_id],
      );
      const storedPlan = planResult.rows[0];
      if (!storedPlan) {
        throw new Error(`plan not found: ${approval.plan_id}`);
      }
      const plan = {
        schema_version: storedPlan.schema_version,
        plan_id: storedPlan.plan_id,
        created_at: new Date(storedPlan.created_at).toISOString(),
        created_by: storedPlan.created_by,
        operation: storedPlan.operation,
        advertiser_id: storedPlan.advertiser_id,
        shop_id: storedPlan.shop_id,
        store_id: storedPlan.store_id,
        store_authorized_bc_id: storedPlan.store_authorized_bc_id,
        currency: storedPlan.currency.trim(),
        cash_cap_minor: Number(storedPlan.cash_cap_minor),
        request_id: storedPlan.request_id,
        planned_days: storedPlan.planned_days,
        expected_operation_status: storedPlan.expected_operation_status,
        target_campaign_id: storedPlan.target_campaign_id,
        parameters: storedPlan.parameters,
      };
      validateApproval(plan, approval, new Date(approval.approved_at));
      await client.query(
        `INSERT INTO ad_workflow.approval (
           approval_id, schema_version, approval_record_sha256, plan_id,
           plan_sha256, operation, advertiser_id, shop_id, store_id,
           store_authorized_bc_id, target_campaign_id, approved_currency,
           approved_cap_minor, allowed_tool, auto_budget_enabled,
           auto_next_round, approved_by, approved_at, expires_at, status, approval
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
           $13, $14, false, false, $15, $16, $17, $18, $19::jsonb
         )
         ON CONFLICT (approval_id) DO NOTHING`,
        [
          approval.approval_id,
          approval.schema_version,
          approval.approval_record_sha256,
          approval.plan_id,
          approval.plan_sha256,
          approval.operation,
          approval.advertiser_id,
          approval.shop_id,
          approval.store_id,
          approval.store_authorized_bc_id,
          approval.target_campaign_id,
          approval.approved_currency,
          approval.approved_cap_minor,
          approval.allowed_tool,
          approval.approved_by,
          approval.approved_at,
          approval.expires_at,
          approval.status,
          canonicalJson(approval),
        ],
      );
      const saved = await client.query(
        'SELECT approval FROM ad_workflow.approval WHERE approval_id = $1',
        [approval.approval_id],
      );
      if (
        saved.rows[0]?.approval?.approval_record_sha256 !==
        approval.approval_record_sha256
      ) {
        throw new Error('approval_id already exists with different content');
      }
      await client.query(
        `UPDATE ad_workflow.plan
         SET state = 'approved', updated_at = now()
         WHERE plan_id = $1 AND state = 'draft'`,
        [approval.plan_id],
      );
      return saved.rows[0].approval;
    });
  }

  async claimDispatch(plan, approval, invocationSha256, now) {
    const planCheck = validatePlan(plan);
    const approvalCheck = validateApproval(plan, approval, now);
    if (
      planCheck.invocation_sha256 !== invocationSha256 ||
      approvalCheck.invocation_sha256 !== invocationSha256
    ) {
      throw new Error('Dispatch invocation SHA-256 does not match the exact plan');
    }
    return this.transaction(async (client) => {
      const planResult = await client.query(
        'SELECT * FROM ad_workflow.plan WHERE plan_id = $1 FOR UPDATE',
        [plan.plan_id],
      );
      const storedPlan = planResult.rows[0];
      if (!storedPlan) {
        throw new Error(`plan not found: ${plan.plan_id}`);
      }
      if (storedPlan.plan_sha256.trim() !== approval.plan_sha256) {
        throw new Error('stored plan hash does not match approval');
      }
      const existing = await client.query(
        'SELECT * FROM ad_workflow.execution WHERE plan_id = $1 FOR UPDATE',
        [plan.plan_id],
      );
      if (existing.rows[0]) {
        return {
          shouldDispatch: false,
          execution: executionFromRow(existing.rows[0]),
        };
      }
      const approvalResult = await client.query(
        `SELECT approval_id, approval_record_sha256, approval
         FROM ad_workflow.approval
         WHERE approval_id = $1 AND plan_id = $2 AND status = 'active'`,
        [approval.approval_id, plan.plan_id],
      );
      const storedApproval = approvalResult.rows[0]?.approval;
      if (
        !storedApproval ||
        approvalResult.rows[0].approval_record_sha256.trim() !==
          approval.approval_record_sha256 ||
        canonicalJson(storedApproval) !== canonicalJson(approval)
      ) {
        throw new Error('approval is missing from the workflow ledger or differs');
      }
      assertTransition(
        storedPlan.state,
        [workflowStates.draft, workflowStates.approved],
        'plan cannot enter dispatch',
      );
      const executionId = this.idFactory();
      const inserted = await client.query(
        `INSERT INTO ad_workflow.execution (
           execution_id, plan_id, approval_id, request_id, invocation_sha256,
           state, dispatch_attempts, dispatch_started_at
         ) VALUES ($1, $2, $3, $4, $5, 'dispatching', 1, $6)
         RETURNING *`,
        [
          executionId,
          plan.plan_id,
          approval.approval_id,
          plan.request_id,
          invocationSha256,
          now,
        ],
      );
      await client.query(
        `UPDATE ad_workflow.plan
         SET state = 'dispatching', updated_at = now()
         WHERE plan_id = $1`,
        [plan.plan_id],
      );
      await client.query(
        `INSERT INTO ad_workflow.audit_event
           (plan_id, execution_id, event_type, actor, payload, occurred_at)
         VALUES ($1, $2, 'dispatch_claimed', $3, '{}'::jsonb, $4)`,
        [plan.plan_id, executionId, approval.approved_by, now],
      );
      return {
        shouldDispatch: true,
        execution: executionFromRow(inserted.rows[0]),
      };
    });
  }

  async markDispatched(executionId, response, now) {
    const responseJson = canonicalJson(response);
    const responseHash = sha256Canonical(response);
    const campaignId = findCampaignId(response);
    const sessionId = findSessionId(response);
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'dispatched', response = $2::jsonb,
           response_sha256 = $3, external_campaign_id = $4,
           external_session_id = $5,
           dispatch_completed_at = $6, updated_at = now()
       WHERE execution_id = $1 AND state = 'dispatching'
       RETURNING *`,
      [executionId, responseJson, responseHash, campaignId, sessionId, now],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot be marked dispatched');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'dispatched', updated_at = now()
       WHERE plan_id = $1`,
      [result.rows[0].plan_id],
    );
    return executionFromRow(result.rows[0]);
  }

  async beginReadback(executionId, now) {
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'readback_pending', updated_at = now()
       WHERE execution_id = $1
         AND state IN ('dispatched', 'readback_pending')
       RETURNING *`,
      [executionId],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot enter readback');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'readback_pending', updated_at = $2
       WHERE plan_id = $1`,
      [result.rows[0].plan_id, now],
    );
    return executionFromRow(result.rows[0]);
  }

  async markReadbackPending(executionId, error, now) {
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'readback_pending', last_error = $2::jsonb,
           updated_at = $3
       WHERE execution_id = $1
         AND state IN ('dispatched', 'readback_pending')
       RETURNING *`,
      [executionId, canonicalJson(error), now],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot remain pending readback');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'readback_pending', updated_at = $2
       WHERE plan_id = $1`,
      [result.rows[0].plan_id, now],
    );
    return executionFromRow(result.rows[0]);
  }

  async markVerified(executionId, verified, actual, now) {
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'verified', external_campaign_id = $2,
           external_session_id = COALESCE($3, external_session_id),
           readback_sha256 = $4, readback = $5::jsonb,
           last_error = NULL, updated_at = $6
       WHERE execution_id = $1
         AND state IN ('dispatching', 'dispatched', 'readback_pending', 'unknown')
       RETURNING *`,
      [
        executionId,
        verified.campaign_id,
        verified.session_id ?? null,
        verified.readback_sha256,
        canonicalJson(actual),
        now,
      ],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot be verified');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'verified', updated_at = $2
       WHERE plan_id = $1`,
      [result.rows[0].plan_id, now],
    );
    return executionFromRow(result.rows[0]);
  }

  async markUncertain(executionId, requestId, error, now) {
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'unknown', last_error = $3::jsonb, updated_at = $4
       WHERE execution_id = $1 AND request_id = $2 AND state = 'dispatching'
       RETURNING *`,
      [executionId, requestId, canonicalJson(error), now],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot be marked uncertain');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'unknown', updated_at = $2
       WHERE plan_id = $1`,
      [result.rows[0].plan_id, now],
    );
    return executionFromRow(result.rows[0]);
  }

  async markUnknown(executionId, error, actual, now) {
    const result = await this.database.query(
      `UPDATE ad_workflow.execution
       SET state = 'unknown', last_error = $2::jsonb,
           readback = $3::jsonb, updated_at = $4
       WHERE execution_id = $1
         AND state IN ('dispatching', 'dispatched', 'readback_pending', 'unknown')
       RETURNING *`,
      [executionId, canonicalJson(error), canonicalJson(actual), now],
    );
    if (!result.rows[0]) {
      throw new Error('execution cannot be marked unknown');
    }
    await this.database.query(
      `UPDATE ad_workflow.plan
       SET state = 'unknown', updated_at = $2
       WHERE plan_id = $1`,
      [result.rows[0].plan_id, now],
    );
    return executionFromRow(result.rows[0]);
  }

  async recordMonitorSnapshot(snapshot) {
    const result = await this.database.query(
      `INSERT INTO ad_workflow.monitor_snapshot (
         monitoring_run_id, tool_name, advertiser_id, campaign_id, timezone,
         business_date, currency, raw_response_sha256, metrics, dimensions,
         gaps, source_kind, captured_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
         $10::jsonb, $11::jsonb, $12, $13
       )
       ON CONFLICT (monitoring_run_id, tool_name) DO NOTHING
       RETURNING *`,
      [
        snapshot.monitoring_run_id,
        snapshot.tool_name,
        snapshot.advertiser_id,
        snapshot.campaign_id,
        snapshot.timezone,
        snapshot.business_date,
        snapshot.currency,
        snapshot.raw_response_sha256,
        canonicalJson(snapshot.metrics),
        canonicalJson(snapshot.dimensions),
        canonicalJson(snapshot.gaps),
        snapshot.source_kind,
        snapshot.captured_at,
      ],
    );
    if (result.rows[0]) {
      return result.rows[0];
    }
    const existing = await this.database.query(
      `SELECT * FROM ad_workflow.monitor_snapshot
       WHERE monitoring_run_id = $1 AND tool_name = $2`,
      [snapshot.monitoring_run_id, snapshot.tool_name],
    );
    if (existing.rows[0]?.raw_response_sha256.trim() !== snapshot.raw_response_sha256) {
      throw new Error('monitor snapshot key exists with different raw response');
    }
    return existing.rows[0];
  }

  async saveCashEvidence(evidence) {
    const result = await this.database.query(
      `INSERT INTO ad_workflow.cash_evidence (
         evidence_id, evidence_sha256, schema_version, source_kind,
         source_reference, source_file_sha256, advertiser_id, campaign_id,
         business_date, currency, net_spend_minor, verified_by, verified_at,
         normalized_payload
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb
       )
       ON CONFLICT (evidence_id) DO NOTHING
       RETURNING normalized_payload`,
      [
        evidence.evidence_id,
        evidence.evidence_sha256,
        evidence.schema_version,
        evidence.source_kind,
        evidence.source_reference,
        evidence.source_file_sha256,
        evidence.advertiser_id,
        evidence.campaign_id,
        evidence.business_date,
        evidence.currency,
        evidence.net_spend_minor,
        evidence.verified_by,
        evidence.verified_at,
        canonicalJson(evidence),
      ],
    );
    if (result.rows[0]) {
      return result.rows[0].normalized_payload;
    }
    const existing = await this.database.query(
      `SELECT evidence_sha256, normalized_payload
       FROM ad_workflow.cash_evidence WHERE evidence_id = $1`,
      [evidence.evidence_id],
    );
    if (existing.rows[0]?.evidence_sha256.trim() !== evidence.evidence_sha256) {
      throw new Error('cash evidence_id already exists with different content');
    }
    return existing.rows[0].normalized_payload;
  }

  async listMonitorSnapshotsForDay({
    advertiserId,
    campaignId,
    businessDate,
  }) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.monitor_snapshot
       WHERE advertiser_id = $1 AND campaign_id = $2 AND business_date = $3
       ORDER BY captured_at DESC, monitoring_run_id DESC, tool_name DESC`,
      [advertiserId, campaignId, businessDate],
    );
    return result.rows.map(monitorSnapshotFromRow);
  }

  async listCashEvidenceForDay({
    advertiserId,
    campaignId,
    businessDate,
  }) {
    const result = await this.database.query(
      `SELECT normalized_payload FROM ad_workflow.cash_evidence
       WHERE advertiser_id = $1 AND campaign_id = $2 AND business_date = $3
       ORDER BY verified_at DESC, evidence_id DESC`,
      [advertiserId, campaignId, businessDate],
    );
    return result.rows.map((row) => row.normalized_payload);
  }

  async getVerifiedCashPosition({ advertiserId }) {
    const result = await this.database.query(
      `SELECT normalized_payload
       FROM ad_workflow.cash_evidence
       WHERE advertiser_id = $1
       ORDER BY business_date ASC, campaign_id ASC, verified_at DESC`,
      [advertiserId],
    );
    return summarizeVerifiedCashPosition(
      result.rows.map((row) => row.normalized_payload),
    );
  }

  async listDailyReportsForRange({
    planId,
    campaignId,
    startDate,
    endDate,
  }) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.daily_report
       WHERE plan_id = $1
         AND campaign_id = $2
         AND business_date BETWEEN $3 AND $4
       ORDER BY created_at ASC, report_id ASC`,
      [planId, campaignId, startDate, endDate],
    );
    return result.rows.map(dailyReportFromRow);
  }

  async saveDailyReport(report) {
    const result = await this.database.query(
      `INSERT INTO ad_workflow.daily_report (
         report_id, report_sha256, schema_version, plan_id, campaign_id,
         business_date, decision, observed_cash_spend_minor, report
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (report_id) DO NOTHING
       RETURNING *`,
      [
        report.report_id,
        report.report_sha256,
        report.schema_version,
        report.plan_id,
        report.campaign_id,
        report.business_date,
        report.guardrail.decision,
        report.guardrail.observed_cash_spend_minor,
        canonicalJson(report),
      ],
    );
    if (result.rows[0]) {
      return dailyReportFromRow(result.rows[0]);
    }
    const existing = await this.database.query(
      `SELECT * FROM ad_workflow.daily_report WHERE report_id = $1`,
      [report.report_id],
    );
    if (existing.rows[0]?.report_sha256.trim() !== report.report_sha256) {
      throw new Error('daily report_id already exists with different content');
    }
    return dailyReportFromRow(existing.rows[0]);
  }

  async saveWeeklyReport(report) {
    const checked = validateWeeklyReport(report);
    return this.transaction(async (client) => {
      const planResult = await client.query(
        'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
        [report.plan_id],
      );
      if (!planResult.rows[0]) {
        throw new Error(`plan not found: ${report.plan_id}`);
      }
      const storedPlan = planFromStoredRecord(planResult.rows[0]);
      const planCheck = validatePlan(storedPlan);
      if (planCheck.plan_sha256 !== report.plan_sha256) {
        throw new Error('stored plan hash does not match weekly report');
      }
      if (
        storedPlan.operation !== 'gmv_max_create' ||
        storedPlan.advertiser_id !== report.advertiser_id ||
        storedPlan.shop_id !== report.shop_id ||
        storedPlan.cash_cap_minor !== report.cash_cap_minor
      ) {
        throw new Error('weekly report does not bind the stored plan');
      }
      const executionResult = await client.query(
        'SELECT * FROM ad_workflow.execution WHERE plan_id = $1',
        [report.plan_id],
      );
      const execution = executionResult.rows[0];
      if (
        !execution ||
        execution.state !== workflowStates.verified ||
        execution.external_campaign_id !== report.campaign_id
      ) {
        throw new Error(
          'weekly report requires a verified execution and exact campaign binding',
        );
      }
      const inserted = await client.query(
        `INSERT INTO ad_workflow.weekly_report (
           weekly_report_id, weekly_report_sha256, schema_version, plan_id,
           plan_sha256, advertiser_id, shop_id, campaign_id, period_start,
           period_end, timezone, currency, cash_cap_minor, coverage,
           official_metrics, cash_reconciliation, gaps, guardrail, report
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::jsonb,
           $17::jsonb, $18::jsonb, $19::jsonb
         )
         ON CONFLICT (weekly_report_id) DO NOTHING
         RETURNING *`,
        [
          report.weekly_report_id,
          checked.weekly_report_sha256,
          report.schema_version,
          report.plan_id,
          report.plan_sha256,
          report.advertiser_id,
          report.shop_id,
          report.campaign_id,
          report.period_start,
          report.period_end,
          report.timezone,
          report.currency,
          report.cash_cap_minor,
          canonicalJson(report.coverage),
          canonicalJson(report.official_metrics),
          canonicalJson(report.cash_reconciliation),
          canonicalJson(report.gaps),
          canonicalJson(report.guardrail),
          canonicalJson(report),
        ],
      );
      if (inserted.rows[0]) {
        await client.query(
          `INSERT INTO ad_workflow.audit_event
             (plan_id, event_type, actor, payload, occurred_at)
           VALUES ($1, 'weekly_report_saved', $2, $3::jsonb, now())`,
          [
            report.plan_id,
            report.plan_id,
            canonicalJson({
              weekly_report_id: report.weekly_report_id,
              weekly_report_sha256: checked.weekly_report_sha256,
            }),
          ],
        );
        return weeklyReportFromRow(inserted.rows[0]);
      }
      const existing = await client.query(
        `SELECT * FROM ad_workflow.weekly_report
         WHERE weekly_report_id = $1`,
        [report.weekly_report_id],
      );
      if (
        existing.rows[0]?.weekly_report_sha256.trim() !==
        checked.weekly_report_sha256
      ) {
        throw new Error(
          'weekly report_id already exists with different content',
        );
      }
      return weeklyReportFromRow(existing.rows[0]);
    });
  }

  async getWeeklyReport(weeklyReportId) {
    const result = await this.database.query(
      'SELECT * FROM ad_workflow.weekly_report WHERE weekly_report_id = $1',
      [weeklyReportId],
    );
    return result.rows[0] ? weeklyReportFromRow(result.rows[0]) : null;
  }

  async listWeeklyReports({ limit = 100 } = {}) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.weekly_report
       ORDER BY created_at DESC, weekly_report_id DESC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(weeklyReportFromRow);
  }

  async saveControlRequest(request) {
    const checked = validateControlRequest(request);
    return this.transaction(async (client) => {
      const planResult = await client.query(
        'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
        [request.plan_id],
      );
      if (!planResult.rows[0]) {
        throw new Error(`plan not found: ${request.plan_id}`);
      }
      const storedPlan = planFromStoredRecord(planResult.rows[0]);
      const planCheck = validatePlan(storedPlan);
      if (planCheck.plan_sha256 !== request.plan_sha256) {
        throw new Error('stored plan hash does not match control request');
      }
      if (
        storedPlan.operation !== 'gmv_max_create' ||
        storedPlan.advertiser_id !== request.advertiser_id ||
        storedPlan.shop_id !== request.shop_id ||
        storedPlan.cash_cap_minor !== request.cash_cap_minor
      ) {
        throw new Error('control request does not bind the stored plan');
      }
      const executionResult = await client.query(
        'SELECT * FROM ad_workflow.execution WHERE plan_id = $1',
        [request.plan_id],
      );
      const execution = executionResult.rows[0];
      if (
        !execution ||
        execution.state !== workflowStates.verified ||
        execution.external_campaign_id !== request.campaign_id
      ) {
        throw new Error(
          'control request requires a verified execution and exact campaign binding',
        );
      }
      const weeklyResult = await client.query(
        'SELECT * FROM ad_workflow.weekly_report WHERE weekly_report_id = $1',
        [request.weekly_report_id],
      );
      const weekly = weeklyResult.rows[0];
      if (
        !weekly ||
        weekly.weekly_report_sha256.trim() !==
          request.weekly_report_sha256 ||
        weekly.report?.plan_id !== request.plan_id ||
        weekly.report?.plan_sha256 !== request.plan_sha256 ||
        weekly.report?.campaign_id !== request.campaign_id ||
        dateText(weekly.period_start) !== request.period_start ||
        dateText(weekly.period_end) !== request.period_end
      ) {
        throw new Error(
          'control request requires the exact stored weekly report',
        );
      }
      const inserted = await client.query(
        `INSERT INTO ad_workflow.control_request (
           control_request_id, control_request_sha256, schema_version,
           plan_id, plan_sha256, campaign_id, weekly_report_id,
           weekly_report_sha256, advertiser_id, shop_id, period_start,
           period_end, currency, cash_cap_minor, action, parameters,
           rationale, evidence_summary, policy_evaluation, requested_by,
           requested_at, request
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16::jsonb, $17, $18::jsonb,
           $19::jsonb, $20, $21, $22::jsonb
         )
         ON CONFLICT (control_request_id) DO NOTHING
         RETURNING *`,
        [
          request.control_request_id,
          checked.control_request_sha256,
          request.schema_version,
          request.plan_id,
          request.plan_sha256,
          request.campaign_id,
          request.weekly_report_id,
          request.weekly_report_sha256,
          request.advertiser_id,
          request.shop_id,
          request.period_start,
          request.period_end,
          request.currency,
          request.cash_cap_minor,
          request.action,
          canonicalJson(request.parameters),
          request.rationale,
          canonicalJson(request.evidence_summary),
          canonicalJson(request.policy_evaluation),
          request.requested_by,
          request.requested_at,
          canonicalJson(request),
        ],
      );
      if (inserted.rows[0]) {
        await client.query(
          `INSERT INTO ad_workflow.audit_event
             (plan_id, event_type, actor, payload, occurred_at)
           VALUES ($1, 'control_request_saved', $2, $3::jsonb, now())`,
          [
            request.plan_id,
            request.requested_by,
            canonicalJson({
              control_request_id: request.control_request_id,
              control_request_sha256: checked.control_request_sha256,
            }),
          ],
        );
        return controlRequestFromRow(inserted.rows[0]);
      }
      const existing = await client.query(
        `SELECT * FROM ad_workflow.control_request
         WHERE control_request_id = $1`,
        [request.control_request_id],
      );
      if (
        existing.rows[0]?.control_request_sha256.trim() !==
        checked.control_request_sha256
      ) {
        throw new Error(
          'control_request_id already exists with different content',
        );
      }
      return controlRequestFromRow(existing.rows[0]);
    });
  }

  async getControlRequest(controlRequestId) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.control_request
       WHERE control_request_id = $1`,
      [controlRequestId],
    );
    return result.rows[0] ? controlRequestFromRow(result.rows[0]) : null;
  }

  async listControlRequests({ limit = 100 } = {}) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.control_request
       ORDER BY requested_at DESC, control_request_id DESC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(controlRequestFromRow);
  }

  async saveControlReview(review) {
    return this.transaction(async (client) => {
      const requestResult = await client.query(
        `SELECT * FROM ad_workflow.control_request
         WHERE control_request_id = $1 FOR UPDATE`,
        [review.control_request_id],
      );
      const requestRow = requestResult.rows[0];
      if (!requestRow) {
        throw new Error(
          `control request not found: ${review.control_request_id}`,
        );
      }
      validateControlRequest(requestRow.request);
      const checked = validateControlReview(requestRow.request, review);
      const inserted = await client.query(
        `INSERT INTO ad_workflow.control_review (
           review_id, review_sha256, schema_version, control_request_id,
           control_request_sha256, action, decision, reviewed_by,
           reviewed_at, note, approval_is_write_authorization, review
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, $11::jsonb
         )
         ON CONFLICT (review_id) DO NOTHING
         RETURNING *`,
        [
          review.review_id,
          checked.review_sha256,
          review.schema_version,
          review.control_request_id,
          review.control_request_sha256,
          review.action,
          review.decision,
          review.reviewed_by,
          review.reviewed_at,
          review.note,
          canonicalJson(review),
        ],
      );
      if (inserted.rows[0]) {
        await client.query(
          `INSERT INTO ad_workflow.audit_event
             (plan_id, event_type, actor, payload, occurred_at)
           VALUES ($1, 'control_review_saved', $2, $3::jsonb, now())`,
          [
            requestRow.plan_id,
            review.reviewed_by,
            canonicalJson({
              review_id: review.review_id,
              review_sha256: checked.review_sha256,
              control_request_id: review.control_request_id,
              decision: review.decision,
            }),
          ],
        );
        return clone(review);
      }
      const existing = await client.query(
        'SELECT * FROM ad_workflow.control_review WHERE review_id = $1',
        [review.review_id],
      );
      if (
        existing.rows[0]?.review_sha256.trim() !== checked.review_sha256
      ) {
        throw new Error('review_id already exists with different content');
      }
      return clone(existing.rows[0].review);
    });
  }

  async getControlReviewForRequest(controlRequestId) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.control_review
       WHERE control_request_id = $1
       ORDER BY reviewed_at DESC, review_id DESC
       LIMIT 1`,
      [controlRequestId],
    );
    return result.rows[0] ? controlReviewFromRow(result.rows[0]) : null;
  }

  async listControlReviews({ limit = 100 } = {}) {
    const result = await this.database.query(
      `SELECT * FROM ad_workflow.control_review
       ORDER BY reviewed_at DESC, review_id DESC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(controlReviewFromRow);
  }

  async createStopPlanForControlRequest(
    controlRequestId,
    plan,
    now = new Date(),
  ) {
    return this.transaction(async (client) => {
      const requestResult = await client.query(
        `SELECT * FROM ad_workflow.control_request
         WHERE control_request_id = $1 FOR UPDATE`,
        [controlRequestId],
      );
      const requestRow = requestResult.rows[0];
      if (!requestRow) {
        throw new Error(`control request not found: ${controlRequestId}`);
      }
      validateControlRequest(requestRow.request);
      const updateActions = new Set([
        'decrease_budget',
        'increase_budget',
        'set_target_roas',
      ]);
      if (
        requestRow.action !== 'prepare_stop'
        && !updateActions.has(requestRow.action)
      ) {
        throw new Error(
          'only an approved stop or update control request can materialize a plan',
        );
      }
      const reviewResult = await client.query(
        `SELECT * FROM ad_workflow.control_review
         WHERE control_request_id = $1
         ORDER BY reviewed_at DESC
         LIMIT 1`,
        [controlRequestId],
      );
      const reviewRow = reviewResult.rows[0];
      if (!reviewRow || reviewRow.decision !== 'approve') {
        throw new Error(
          'control plan materialization requires an approved immutable control review',
        );
      }
      validateControlReview(requestRow.request, reviewRow.review);
      const weeklyResult = await client.query(
        'SELECT * FROM ad_workflow.weekly_report WHERE weekly_report_id = $1',
        [requestRow.weekly_report_id],
      );
      const weekly = weeklyResult.rows[0];
      if (requestRow.action === 'prepare_stop' && (
        !weekly ||
        weekly.report?.guardrail?.decision !== 'stop_required'
      )) {
        throw new Error(
          'prepare_stop requires a stored stop_required weekly report',
        );
      }
      if (requestRow.materialized_stop_plan_id) {
        const existing = await client.query(
          'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
          [requestRow.materialized_stop_plan_id],
        );
        return {
          created: false,
          plan: planFromStoredRecord(existing.rows[0]),
        };
      }
      const expectedOperation =
        requestRow.action === 'prepare_stop'
          ? 'gmv_max_stop'
          : 'gmv_max_update';
      if (
        plan.operation !== expectedOperation ||
        plan.target_campaign_id !== requestRow.campaign_id
      ) {
        throw new Error(
          'materialized plan does not bind the control request campaign and action',
        );
      }
      const checked = validatePlan(plan);
      const inserted = await client.query(
        `INSERT INTO ad_workflow.plan (
           plan_id, schema_version, plan_sha256, operation, advertiser_id,
           shop_id, store_id, store_authorized_bc_id, currency,
           cash_cap_minor, request_id, planned_days,
           expected_operation_status, target_campaign_id, parameters,
           state, created_by, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15::jsonb, 'draft', $16, $17
         )
         ON CONFLICT (plan_id) DO NOTHING
         RETURNING *`,
        [
          plan.plan_id,
          plan.schema_version,
          checked.plan_sha256,
          plan.operation,
          plan.advertiser_id,
          plan.shop_id,
          plan.store_id,
          plan.store_authorized_bc_id,
          plan.currency,
          plan.cash_cap_minor,
          plan.request_id,
          plan.planned_days,
          plan.expected_operation_status,
          plan.target_campaign_id,
          canonicalJson(plan.parameters),
          plan.created_by,
          plan.created_at,
        ],
      );
      let storedPlanRow = inserted.rows[0];
      if (!storedPlanRow) {
        const existing = await client.query(
          'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
          [plan.plan_id],
        );
        if (existing.rows[0]?.plan_sha256.trim() !== checked.plan_sha256) {
          throw new Error(
            'materialized plan_id already exists with different content',
          );
        }
        storedPlanRow = existing.rows[0];
      }
      await client.query(
        `UPDATE ad_workflow.control_request
         SET materialized_stop_plan_id = $2
         WHERE control_request_id = $1
           AND materialized_stop_plan_id IS NULL`,
        [controlRequestId, plan.plan_id],
      );
      await client.query(
        `INSERT INTO ad_workflow.audit_event
           (plan_id, event_type, actor, payload, occurred_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [
          plan.plan_id,
          `${plan.operation}_plan_prepared_from_control_request`,
          reviewRow.reviewed_by,
          canonicalJson({
            control_request_id: controlRequestId,
            control_request_sha256: requestRow.control_request_sha256.trim(),
            review_id: reviewRow.review_id,
            review_sha256: reviewRow.review_sha256.trim(),
          }),
          now,
        ],
      );
      return {
        created: Boolean(inserted.rows[0]),
        plan: planFromStoredRecord(storedPlanRow),
      };
    });
  }
  async createStopPlanForReport(reportId, plan, now = new Date()) {
    return this.transaction(async (client) => {
      const reportResult = await client.query(
        `SELECT * FROM ad_workflow.daily_report
         WHERE report_id = $1 FOR UPDATE`,
        [reportId],
      );
      const report = reportResult.rows[0];
      if (!report) {
        throw new Error(`daily report not found: ${reportId}`);
      }
      if (report.decision !== 'stop_required') {
        throw new Error(
          'stop plan can only be created for a stop_required daily report',
        );
      }
      if (report.stop_plan_id) {
        const existing = await client.query(
          'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
          [report.stop_plan_id],
        );
        return {
          created: false,
          plan: planFromStoredRecord(existing.rows[0]),
        };
      }
      if (
        plan.operation !== 'gmv_max_stop' ||
        plan.target_campaign_id !== report.campaign_id
      ) {
        throw new Error('stop plan does not bind the daily report campaign');
      }
      const checked = validatePlan(plan);
      const inserted = await client.query(
        `INSERT INTO ad_workflow.plan (
           plan_id, schema_version, plan_sha256, operation, advertiser_id,
           shop_id, store_id, store_authorized_bc_id, currency,
           cash_cap_minor, request_id, planned_days, expected_operation_status,
           target_campaign_id, parameters, state, created_by, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15::jsonb, 'draft', $16, $17
         )
         ON CONFLICT (plan_id) DO NOTHING
         RETURNING *`,
        [
          plan.plan_id,
          plan.schema_version,
          checked.plan_sha256,
          plan.operation,
          plan.advertiser_id,
          plan.shop_id,
          plan.store_id,
          plan.store_authorized_bc_id,
          plan.currency,
          plan.cash_cap_minor,
          plan.request_id,
          plan.planned_days,
          plan.expected_operation_status,
          plan.target_campaign_id,
          canonicalJson(plan.parameters),
          plan.created_by,
          plan.created_at,
        ],
      );
      if (!inserted.rows[0]) {
        throw new Error('stop plan_id already exists with different content');
      }
      await client.query(
        `UPDATE ad_workflow.daily_report
         SET stop_plan_id = $2
         WHERE report_id = $1`,
        [reportId, plan.plan_id],
      );
      await client.query(
        `INSERT INTO ad_workflow.audit_event
           (plan_id, event_type, actor, payload, occurred_at)
         VALUES ($1, 'stop_plan_prepared_from_daily_report', $2, $3::jsonb, $4)`,
        [
          plan.plan_id,
          plan.created_by,
          canonicalJson({
            report_id: reportId,
            report_sha256: String(report.report_sha256).trim(),
          }),
          now,
        ],
      );
      return {
        created: true,
        plan: planFromStoredRecord(inserted.rows[0]),
      };
    });
  }

  async getDailyReport(reportId) {
    const result = await this.database.query(
      'SELECT * FROM ad_workflow.daily_report WHERE report_id = $1',
      [reportId],
    );
    return result.rows[0] ? dailyReportFromRow(result.rows[0]) : null;
  }

  async getPlan(planId) {
    const result = await this.database.query(
      'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
      [planId],
    );
    return planFromStoredRecord(result.rows[0]);
  }

  async getStoredPlan(planId) {
    const result = await this.database.query(
      'SELECT * FROM ad_workflow.plan WHERE plan_id = $1',
      [planId],
    );
    return result.rows[0] ?? null;
  }

  async getApproval(approvalId) {
    const result = await this.database.query(
      `SELECT approval FROM ad_workflow.approval WHERE approval_id = $1`,
      [approvalId],
    );
    return result.rows[0]?.approval ?? null;
  }

  async getExecutionByPlan(planId) {
    const result = await this.database.query(
      'SELECT * FROM ad_workflow.execution WHERE plan_id = $1',
      [planId],
    );
    return result.rows[0] ? executionFromRow(result.rows[0]) : null;
  }
}

export { findCampaignId };
