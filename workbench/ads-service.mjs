import crypto from 'node:crypto';

import { getPool } from '../lib/postgres.mjs';
import {
  SG_ADS_BINDING,
  createApprovalRecord,
  createPlanDraft,
  validatePlan,
} from '../lib/tiktok-ads-workflow.mjs';
import {
  generateGmvMaxRequestId,
} from '../lib/tiktok-ads-admin-client.mjs';
import {
  PostgresAdsWorkflowRepository,
  planFromStoredRecord,
} from '../lib/tiktok-ads-workflow-store.mjs';
import { runTikTokAdsWorkflowCli } from '../scripts/tiktok-ads-workflow.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const FORBIDDEN_KEY =
  /(?:password|passwd|token|secret|cookie|authorization|credential)/i;
const TOP_LEVEL_CHANGE_KEYS = new Set([
  'cash_cap_minor',
  'planned_days',
  'parameters',
]);
const PARAMETER_CHANGE_KEYS = new Set([
  'store_id',
  'store_authorized_bc_id',
  'shopping_ads_type',
  'optimization_goal',
  'deep_bid_type',
  'budget',
  'schedule_type',
  'schedule_start_time',
  'schedule_end_time',
  'campaign_name',
  'roas_bid',
  'expected_current_budget',
  'auto_budget',
  'promotion_days',
  'product_specific_type',
  'product_video_specific_type',
  'item_group_ids',
  'item_list',
  'identity_list',
  'affiliate_posts_enabled',
  'bid_type',
  'product_list',
  'item_id',
  'session_id',
  'spu_id',
  'confirmation',
]);
const SAFE_PARAMETER_KEYS = [...PARAMETER_CHANGE_KEYS];
const OPERATION_LABELS = Object.freeze({
  gmv_max_create: '创建 GMV Max Campaign',
  gmv_max_stop: '停止投放 Campaign',
  gmv_max_enable: '恢复投放 Campaign',
  gmv_max_delete: '永久删除 Campaign',
  gmv_max_update: '调整预算或目标 ROAS',
  gmv_max_creative_boost_create: '创建 Creative Boost',
  gmv_max_creative_boost_update: '调整 Creative Boost',
  gmv_max_creative_boost_delete: '停止 Creative Boost',
  gmv_max_max_delivery_create: '创建 Max Delivery',
  gmv_max_max_delivery_update: '调整 Max Delivery',
  gmv_max_max_delivery_delete: '停止 Max Delivery',
});
const PLAN_FEATURE_OPERATIONS = Object.freeze({
  'ads.campaign.create.plan': 'gmv_max_create',
  'ads.campaign.update_budget_roas.plan': 'gmv_max_update',
  'ads.campaign.stop.plan': 'gmv_max_stop',
  'ads.campaign.enable.plan': 'gmv_max_enable',
  'ads.campaign.delete.plan': 'gmv_max_delete',
  'ads.creative_boost.create.plan': 'gmv_max_creative_boost_create',
  'ads.creative_boost.update.plan': 'gmv_max_creative_boost_update',
  'ads.creative_boost.stop.plan': 'gmv_max_creative_boost_delete',
  'ads.max_delivery.create.plan': 'gmv_max_max_delivery_create',
  'ads.max_delivery.update.plan': 'gmv_max_max_delivery_update',
  'ads.max_delivery.stop.plan': 'gmv_max_max_delivery_delete',
});
const SAFE_AUTOMATION_INSTRUCTION_KEYS = new Set([
  'stopOnCashCap',
  'stopOnZeroDelivery',
  'retainBudgetDays',
  'notes',
  'reviewCadence',
  'targetMetric',
  'targetValue',
]);

function sgtBusinessDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

async function defaultExecuteAdsPlan({
  planId,
  approvalId,
  planSha256,
}) {
  return runTikTokAdsWorkflowCli([
    'execute',
    `--plan=${planId}`,
    `--approval=${approvalId}`,
    `--confirm-plan-sha256=${planSha256}`,
  ]);
}

async function defaultMonitorAdsPlan({
  planId,
  businessDate,
  memberId,
}) {
  return runTikTokAdsWorkflowCli([
    'monitor-cycle',
    `--plan=${planId}`,
    `--business-date=${businessDate}`,
    `--created-by=workbench:${memberId}`,
  ]);
}

export class WorkbenchAdsError extends Error {
  constructor(code, httpStatus, message = code) {
    super(message);
    this.name = 'WorkbenchAdsError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function checkedMember(member) {
  const memberId = String(
    member?.memberId ?? member?.member_id ?? '',
  ).toLowerCase();
  if (!UUID.test(memberId) || member?.active !== true) {
    throw new WorkbenchAdsError(
      'WORKBENCH_MEMBER_REQUIRED',
      401,
      'Active workbench member is required',
    );
  }
  return memberId;
}

function checkedPlanId(planId) {
  if (
    typeof planId !== 'string'
    || !SAFE_ID.test(planId)
  ) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_PLAN_ID_INVALID',
      400,
      'Ads plan id invalid',
    );
  }
  return planId;
}

function checkedComment(value) {
  const comment = String(value ?? '').trim();
  if (comment.length < 1 || comment.length > 2000) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_REVIEW_COMMENT_INVALID',
      400,
      'Review comment must be 1-2000 characters',
    );
  }
  return comment;
}

function checkedExpiryHours(value) {
  const hours = value === undefined ? 24 : Number(value);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 168) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_APPROVAL_EXPIRY_INVALID',
      400,
      'Approval expiry must be 1-168 hours',
    );
  }
  return hours;
}

function cloneSafe(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return value;
  }
  if (Array.isArray(value)) return value.map(cloneSafe);
  if (!plainObject(value)) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_VALUE_INVALID',
      400,
      'Ads value must be JSON-safe',
    );
  }
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CREDENTIAL_FIELD_FORBIDDEN',
        400,
        `Credential-like field is forbidden: ${key}`,
      );
    }
    result[key] = cloneSafe(child);
  }
  return result;
}

function normalizeAutomationInstructions(value) {
  if (value === undefined || value === null) return {};
  if (!plainObject(value)) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_INSTRUCTIONS_INVALID',
      400,
      'Automation instructions must be an object',
    );
  }
  for (const key of Object.keys(value)) {
    if (!SAFE_AUTOMATION_INSTRUCTION_KEYS.has(key)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_INSTRUCTION_FIELD_FORBIDDEN',
        400,
        `Unsupported automation instruction: ${key}`,
      );
    }
  }
  const normalized = cloneSafe(value);
  if (
    normalized.notes !== undefined
    && (
      typeof normalized.notes !== 'string'
      || normalized.notes.length > 2000
    )
  ) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_INSTRUCTIONS_INVALID',
      400,
      'Automation notes must be text up to 2000 characters',
    );
  }
  return normalized;
}

function normalizeApprovalNote(value) {
  const note = value === undefined || value === null
    ? ''
    : String(value).trim();
  if (note.length > 2000) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_APPROVAL_NOTE_INVALID',
      400,
      'Approval note must be at most 2000 characters',
    );
  }
  return note;
}

function checkedMonitorHour(value) {
  const hour = value === undefined ? 7 : Number(value);
  if (!Number.isSafeInteger(hour) || hour < 0 || hour > 23) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_MONITOR_HOUR_INVALID',
      400,
      'Monitor hour must be an integer from 0 to 23',
    );
  }
  return hour;
}

function checkedReviewDays(value) {
  const days = value === undefined ? 7 : Number(value);
  if (!Number.isSafeInteger(days) || days < 1 || days > 90) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_REVIEW_DAYS_INVALID',
      400,
      'Review days must be an integer from 1 to 90',
    );
  }
  return days;
}

function nextSgtMonitorAt(now, hourSgt) {
  const sgtOffsetMs = 8 * 60 * 60 * 1000;
  const local = new Date(now.getTime() + sgtOffsetMs);
  let target = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    hourSgt,
    0,
    0,
    0,
  ) - sgtOffsetMs;
  if (target <= now.getTime()) target += 86_400_000;
  return new Date(target);
}

function safeAutomationErrorCode(error) {
  const normalized = String(error?.code ?? 'ADS_MONITOR_FAILED')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .replace(/^_+/u, '')
    .slice(0, 120);
  return /^[A-Z][A-Z0-9_.:-]{2,119}$/u.test(normalized)
    ? normalized
    : 'ADS_MONITOR_FAILED';
}

export function normalizeAdsPlanChanges(changes) {
  if (changes === undefined || changes === null) return {};
  if (!plainObject(changes)) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_CHANGES_INVALID',
      400,
      'Requested changes must be an object',
    );
  }
  const normalized = {};
  for (const key of Object.keys(changes)) {
    if (!TOP_LEVEL_CHANGE_KEYS.has(key)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CHANGE_FIELD_FORBIDDEN',
        400,
        `Unsupported Ads plan change field: ${key}`,
      );
    }
  }
  if (Object.hasOwn(changes, 'cash_cap_minor')) {
    const value = Number(changes.cash_cap_minor);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CASH_CAP_INVALID',
        400,
        'cash_cap_minor must be a positive integer',
      );
    }
    normalized.cash_cap_minor = value;
  }
  if (Object.hasOwn(changes, 'planned_days')) {
    const value = Number(changes.planned_days);
    if (!Number.isSafeInteger(value) || value < 0 || value > 366) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLANNED_DAYS_INVALID',
        400,
        'planned_days must be an integer from 0 to 366',
      );
    }
    normalized.planned_days = value;
  }
  if (Object.hasOwn(changes, 'parameters')) {
    if (!plainObject(changes.parameters)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PARAMETERS_INVALID',
        400,
        'parameters changes must be an object',
      );
    }
    const parameters = {};
    for (const [key, value] of Object.entries(changes.parameters)) {
      if (!PARAMETER_CHANGE_KEYS.has(key)) {
        throw new WorkbenchAdsError(
          'WORKBENCH_ADS_PARAMETER_FIELD_FORBIDDEN',
          400,
          `Unsupported Ads parameter change: ${key}`,
        );
      }
      parameters[key] = cloneSafe(value);
    }
    if (Object.keys(parameters).length > 0) normalized.parameters = parameters;
  }
  return normalized;
}

function safeParameters(parameters) {
  const result = {};
  if (!plainObject(parameters)) return result;
  for (const key of SAFE_PARAMETER_KEYS) {
    if (!Object.hasOwn(parameters, key)) continue;
    try {
      result[key] = cloneSafe(parameters[key]);
    } catch {
      // Never project a credential-like field.
    }
  }
  return result;
}

function iso(value) {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function operationRisk(operation) {
  if (operation === 'gmv_max_delete') return 'irreversible';
  return 'controlled_write';
}

function planDto(row) {
  const operation = String(row.operation ?? '');
  const planSha256 = String(row.plan_sha256 ?? '').trim();
  const reviewDecision = row.review_decision ?? null;
  return {
    domain: 'ads',
    approvalKind: 'ads_plan',
    planId: String(row.plan_id),
    operation,
    actionLabel: OPERATION_LABELS[operation] ?? operation,
    riskKind: operationRisk(operation),
    state: String(row.state),
    advertiserId: String(row.advertiser_id),
    shopId: String(row.shop_id),
    storeId: String(row.store_id),
    storeAuthorizedBcId: String(row.store_authorized_bc_id),
    currency: String(row.currency).trim(),
    cashCapMinor: Number(row.cash_cap_minor),
    plannedDays: Number(row.planned_days),
    requestId: String(row.request_id),
    targetCampaignId: row.target_campaign_id
      ? String(row.target_campaign_id)
      : null,
    parameters: safeParameters(row.parameters),
    planSha256,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    review: reviewDecision
      ? {
        decision: reviewDecision,
        comment: row.review_comment,
        requestedChanges: row.requested_changes
          ? cloneSafe(row.requested_changes)
          : {},
        reviewerMemberId: row.reviewer_member_id
          ? String(row.reviewer_member_id)
          : null,
        reviewerName: row.reviewer_name ?? null,
        replacementPlanId: row.replacement_plan_id
          ? String(row.replacement_plan_id)
          : null,
        createdAt: iso(row.review_created_at),
      }
      : null,
    requiresApproval:
      row.state === 'draft' && reviewDecision === null,
    executionSeparate: true,
    externalWrites: 0,
  };
}

function planSelectSql(whereClause = '') {
  return `
    SELECT p.plan_id, p.schema_version, p.plan_sha256, p.operation,
           p.advertiser_id, p.shop_id, p.store_id,
           p.store_authorized_bc_id, p.currency, p.cash_cap_minor,
           p.request_id, p.planned_days, p.expected_operation_status,
           p.target_campaign_id, p.parameters, p.state, p.created_by,
           p.created_at, p.updated_at,
           r.decision AS review_decision,
           r.comment AS review_comment,
           r.requested_changes,
           r.replacement_plan_id,
           r.reviewer_member_id::text AS reviewer_member_id,
           r.created_at AS review_created_at,
           reviewer.display_name AS reviewer_name
      FROM ad_workflow.plan p
      LEFT JOIN ad_workflow.plan_review r ON r.plan_id = p.plan_id
      LEFT JOIN workflow_platform.member reviewer
        ON reviewer.member_id = r.reviewer_member_id
      ${whereClause}`;
}

function normalizePlanForRevision(plan, changes, {
  memberId,
  planId,
  requestId,
  nowIso,
}) {
  const input = {
    ...clone(plan),
    plan_id: planId,
    request_id: requestId,
    created_at: nowIso,
    created_by: memberId,
  };
  if (Object.hasOwn(changes, 'cash_cap_minor')) {
    input.cash_cap_minor = changes.cash_cap_minor;
  }
  if (Object.hasOwn(changes, 'planned_days')) {
    input.planned_days = changes.planned_days;
  }
  if (Object.hasOwn(changes, 'parameters')) {
    input.parameters = {
      ...clone(plan.parameters),
      ...clone(changes.parameters),
    };
  }
  return createPlanDraft(input);
}

function requiredValue(values, name) {
  const value = values?.[name];
  if (
    value === undefined
    || value === null
    || (typeof value === 'string' && value.trim() === '')
  ) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_FIELD_REQUIRED',
      400,
      `Missing required Ads plan field: ${name}`,
    );
  }
  return value;
}

function optionalNumber(values, name) {
  const value = values?.[name];
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_NUMBER_INVALID',
      400,
      `Ads plan field must be numeric: ${name}`,
    );
  }
  return parsed;
}

function requiredNumber(values, name) {
  const value = optionalNumber(values, name);
  if (value === undefined) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_FIELD_REQUIRED',
      400,
      `Missing required Ads plan field: ${name}`,
    );
  }
  return value;
}

function requiredText(values, name) {
  const value = requiredValue(values, name);
  if (typeof value !== 'string' || value.length > 200) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_TEXT_INVALID',
      400,
      `Ads plan field must be text: ${name}`,
    );
  }
  return value.trim();
}

function optionalText(values, name) {
  const value = values?.[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 200) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_TEXT_INVALID',
      400,
      `Ads plan field must be text: ${name}`,
    );
  }
  return value.trim();
}

function utcDateTime(value) {
  return new Date(value).toISOString().slice(0, 19).replace('T', ' ');
}

function resolvePlanFeatureCode(featureCode, values) {
  if (featureCode === 'ads.new_campaign') {
    return 'ads.campaign.create.plan';
  }
  if (featureCode === 'ads.adjust_campaign') {
    const mapping = {
      campaign_update: 'ads.campaign.update_budget_roas.plan',
      boost_create: 'ads.creative_boost.create.plan',
      boost_update: 'ads.creative_boost.update.plan',
      max_create: 'ads.max_delivery.create.plan',
      max_update: 'ads.max_delivery.update.plan',
    };
    const action = requiredText(values, 'action');
    if (!mapping[action]) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_ACTION_INVALID',
        400,
        'Unsupported active Ads adjustment action',
      );
    }
    return mapping[action];
  }
  if (featureCode === 'ads.stop_campaign') {
    const mapping = {
      campaign_stop: 'ads.campaign.stop.plan',
      boost_stop: 'ads.creative_boost.stop.plan',
      max_stop: 'ads.max_delivery.stop.plan',
    };
    const action = requiredText(values, 'action');
    if (!mapping[action]) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_ACTION_INVALID',
        400,
        'Unsupported Ads stop action',
      );
    }
    return mapping[action];
  }
  return featureCode;
}

function planInputFromFeature({
  featureCode,
  values,
  memberId,
  planId,
  requestId,
  now,
}) {
  const resolvedFeatureCode = resolvePlanFeatureCode(featureCode, values);
  const operation = PLAN_FEATURE_OPERATIONS[resolvedFeatureCode];
  if (!operation) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_PLAN_FEATURE_INVALID',
      400,
      'Feature does not create an Ads plan',
    );
  }
  const cashCapMinor = requiredNumber(values, 'cashCapMinor');
  if (!Number.isSafeInteger(cashCapMinor) || cashCapMinor <= 0) {
    throw new WorkbenchAdsError(
      'WORKBENCH_ADS_CASH_CAP_INVALID',
      400,
      'cashCapMinor must be a positive integer',
    );
  }
  const base = {
    plan_id: planId,
    request_id: requestId,
    created_at: now.toISOString(),
    created_by: memberId,
    operation,
    cash_cap_minor: cashCapMinor,
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    shop_id: SG_ADS_BINDING.shop_id,
    store_id: SG_ADS_BINDING.store_id,
    store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
    currency: SG_ADS_BINDING.currency,
    target_campaign_id: null,
    planned_days: 0,
    parameters: {},
  };

  if (operation === 'gmv_max_create') {
    const plannedDays = requiredNumber(values, 'plannedDays');
    if (!Number.isSafeInteger(plannedDays) || plannedDays < 1) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLANNED_DAYS_INVALID',
        400,
        'plannedDays must be a positive integer',
      );
    }
    const budget = requiredNumber(values, 'budget');
    const roasBid = requiredNumber(values, 'roasBid');
    const productId = requiredText(values, 'productId');
    const scheduleType = optionalText(values, 'scheduleType')
      ?? 'SCHEDULE_START_END';
    const defaultStart = new Date(
      Math.ceil((now.getTime() + 60_000) / 60_000) * 60_000,
    );
    const scheduleStartTime = optionalText(values, 'scheduleStartTime')
      ?? utcDateTime(defaultStart);
    const scheduleEndTime = optionalText(values, 'scheduleEndTime')
      ?? (scheduleType === 'SCHEDULE_START_END'
        ? utcDateTime(new Date(
          defaultStart.getTime() + plannedDays * 86_400_000,
        ))
        : undefined);
    return createPlanDraft({
      ...base,
      planned_days: plannedDays,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters: {
        store_id: SG_ADS_BINDING.store_id,
        store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
        shopping_ads_type: 'PRODUCT',
        optimization_goal: 'VALUE',
        deep_bid_type: 'VO_MIN_ROAS',
        budget,
        schedule_type: scheduleType,
        schedule_start_time: scheduleStartTime,
        ...(scheduleEndTime ? { schedule_end_time: scheduleEndTime } : {}),
        campaign_name: requiredText(values, 'campaignName'),
        roas_bid: roasBid,
        auto_budget: { auto_budget_enabled: false },
        promotion_days: { is_enabled: false },
        product_specific_type: 'CUSTOMIZED_PRODUCTS',
        product_video_specific_type: 'AUTO_SELECTION',
        item_group_ids: [productId],
      },
    });
  }

  if (operation === 'gmv_max_update') {
    const parameters = {};
    const budget = optionalNumber(values, 'budget');
    const roasBid = optionalNumber(values, 'roasBid');
    const expectedCurrentBudget = optionalNumber(
      values,
      'expectedCurrentBudget',
    );
    if (budget !== undefined) parameters.budget = budget;
    if (roasBid !== undefined) parameters.roas_bid = roasBid;
    if (expectedCurrentBudget !== undefined) {
      parameters.expected_current_budget = expectedCurrentBudget;
    }
    if (budget === undefined && roasBid === undefined) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CHANGE_REQUIRED',
        400,
        'Campaign update requires budget or roasBid',
      );
    }
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters,
    });
  }

  if (operation === 'gmv_max_stop') {
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DISABLE',
      parameters: {},
    });
  }

  if (operation === 'gmv_max_enable') {
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters: {
        expected_current_budget: requiredNumber(
          values,
          'expectedCurrentBudget',
        ),
      },
    });
  }

  if (operation === 'gmv_max_delete') {
    if (requiredText(values, 'confirmation') !== 'DELETE') {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_DELETE_CONFIRMATION_REQUIRED',
        400,
        'Deletion requires confirmation=DELETE',
      );
    }
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELETE',
      parameters: { confirmation: 'DELETE' },
    });
  }

  if (operation === 'gmv_max_creative_boost_create') {
    const plannedDays = requiredNumber(values, 'plannedDays');
    if (!Number.isSafeInteger(plannedDays) || plannedDays < 1) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLANNED_DAYS_INVALID',
        400,
        'plannedDays must be a positive integer',
      );
    }
    const scheduleType = optionalText(values, 'scheduleType')
      ?? 'SCHEDULE_FROM_NOW';
    const scheduleEndTime = optionalText(values, 'scheduleEndTime');
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: plannedDays,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters: {
        bid_type: 'CREATIVE_NO_BID',
        product_list: [{ spu_id: requiredText(values, 'spuId') }],
        item_id: requiredText(values, 'itemId'),
        budget: requiredNumber(values, 'budget'),
        schedule_type: scheduleType,
        ...(scheduleEndTime ? { schedule_end_time: scheduleEndTime } : {}),
      },
    });
  }

  if (operation === 'gmv_max_creative_boost_update') {
    const parameters = { session_id: requiredText(values, 'sessionId') };
    const budget = optionalNumber(values, 'budget');
    const scheduleType = optionalText(values, 'scheduleType');
    const scheduleEndTime = optionalText(values, 'scheduleEndTime');
    if (budget !== undefined) parameters.budget = budget;
    if (scheduleType !== undefined) parameters.schedule_type = scheduleType;
    if (scheduleEndTime !== undefined) {
      parameters.schedule_end_time = scheduleEndTime;
    }
    if (budget === undefined && scheduleType === undefined) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CHANGE_REQUIRED',
        400,
        'Creative Boost update requires budget or scheduleType',
      );
    }
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters,
    });
  }

  if (operation === 'gmv_max_creative_boost_delete') {
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters: { session_id: requiredText(values, 'sessionId') },
    });
  }

  if (operation === 'gmv_max_max_delivery_create') {
    const plannedDays = requiredNumber(values, 'plannedDays');
    if (!Number.isSafeInteger(plannedDays) || plannedDays < 1) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLANNED_DAYS_INVALID',
        400,
        'plannedDays must be a positive integer',
      );
    }
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: plannedDays,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters: {
        bid_type: 'NO_BID',
        product_list: [{ spu_id: requiredText(values, 'spuId') }],
        budget: requiredNumber(values, 'budget'),
        schedule_type: 'SCHEDULE_START_END',
        schedule_start_time: requiredText(values, 'scheduleStartTime'),
        schedule_end_time: requiredText(values, 'scheduleEndTime'),
      },
    });
  }

  if (operation === 'gmv_max_max_delivery_update') {
    const parameters = { session_id: requiredText(values, 'sessionId') };
    const budget = optionalNumber(values, 'budget');
    const scheduleType = optionalText(values, 'scheduleType');
    const scheduleStartTime = optionalText(values, 'scheduleStartTime');
    const scheduleEndTime = optionalText(values, 'scheduleEndTime');
    if (budget !== undefined) parameters.budget = budget;
    if (scheduleType !== undefined) parameters.schedule_type = scheduleType;
    if (scheduleStartTime !== undefined) {
      parameters.schedule_start_time = scheduleStartTime;
    }
    if (scheduleEndTime !== undefined) {
      parameters.schedule_end_time = scheduleEndTime;
    }
    if (
      budget === undefined
      && scheduleType === undefined
      && scheduleStartTime === undefined
      && scheduleEndTime === undefined
    ) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_CHANGE_REQUIRED',
        400,
        'Max Delivery update requires a budget or schedule change',
      );
    }
    return createPlanDraft({
      ...base,
      target_campaign_id: requiredText(values, 'campaignId'),
      planned_days: 0,
      expected_operation_status: 'STATUS_DELIVERY_OK',
      parameters,
    });
  }

  return createPlanDraft({
    ...base,
    target_campaign_id: requiredText(values, 'campaignId'),
    planned_days: 0,
    expected_operation_status: 'STATUS_DELIVERY_OK',
    parameters: { session_id: requiredText(values, 'sessionId') },
  });
}

export class WorkbenchAdsService {
  constructor({
    pool = getPool(),
    repository = null,
    repositoryFactory = null,
    transaction = null,
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
    executePlan = defaultExecuteAdsPlan,
    monitorPlan = defaultMonitorAdsPlan,
    businessDateResolver = sgtBusinessDate,
  } = {}) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Workbench Ads service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.repository = repository;
    this.repositoryFactory = repositoryFactory
      ?? (repository
        ? () => repository
        : (client) => new PostgresAdsWorkflowRepository({
          database: client,
          transaction: async (work) => work(client),
          idFactory: id,
        }));
    this.transaction = transaction;
    this.clock = clock;
    this.id = id;
    this.executePlan = executePlan;
    this.monitorPlan = monitorPlan;
    this.businessDateResolver = businessDateResolver;
  }

  now() {
    const value = this.clock();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
      throw new Error('Workbench Ads clock invalid');
    }
    return date;
  }

  async withRepositoryTransaction(work) {
    if (this.repository && !this.transaction) {
      return work(this.repository, this.pool);
    }
    if (this.transaction) {
      return this.transaction(async (client) => work(
        this.repository ?? this.repositoryFactory(client),
        client ?? this.pool,
      ));
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const repository = this.repositoryFactory(client);
      const result = await work(repository, client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async assertPlanReviewable({ repository, client, planId }) {
    const stored = await repository.getStoredPlan(planId);
    if (!stored) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLAN_NOT_FOUND',
        404,
        'Ads plan not found',
      );
    }
    if (stored.state !== 'draft') {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLAN_NOT_DRAFT',
        409,
        `Ads plan is already ${stored.state}`,
      );
    }
    const review = (await client.query(
      `SELECT decision
         FROM ad_workflow.plan_review
        WHERE plan_id = $1`,
      [planId],
    )).rows?.[0];
    if (review) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_PLAN_ALREADY_REVIEWED',
        409,
        `Ads plan already has review decision: ${review.decision}`,
      );
    }
    return {
      stored,
      plan: planFromStoredRecord(stored),
      checked: validatePlan(planFromStoredRecord(stored)),
    };
  }

  async assertActiveReviewer(client, memberId) {
    const reviewer = (await client.query(
      `SELECT active
         FROM workflow_platform.member
        WHERE member_id = $1`,
      [memberId],
    )).rows?.[0];
    if (!reviewer || reviewer.active !== true) {
      throw new WorkbenchAdsError(
        'WORKBENCH_MEMBER_REQUIRED',
        401,
        'Active workbench member is required',
      );
    }
  }

  async preparePlan({
    member,
    featureCode,
    values = {},
  }) {
    const memberId = checkedMember(member);
    if (!plainObject(values)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_VALUES_INVALID',
        400,
        'Ads plan values must be an object',
      );
    }
    const now = this.now();
    const plan = planInputFromFeature({
      featureCode,
      values,
      memberId,
      planId: this.id(),
      requestId: generateGmvMaxRequestId(),
      now,
    });
    const checked = validatePlan(plan);
    return this.withRepositoryTransaction(async (repository, client) => {
      await this.assertActiveReviewer(client, memberId);
      await repository.savePlan(plan);
      return {
        domain: 'ads',
        approvalKind: 'ads_plan',
        planId: plan.plan_id,
        operation: plan.operation,
        actionLabel: OPERATION_LABELS[plan.operation] ?? plan.operation,
        state: 'draft',
        currency: plan.currency,
        cashCapMinor: plan.cash_cap_minor,
        plannedDays: plan.planned_days,
        planSha256: checked.plan_sha256,
        requiresApproval: true,
        executionSeparate: true,
        externalWrites: 0,
      };
    });
  }

  async upsertPlanAutomation({
    planId,
    memberId,
    monitorEnabled,
    monitorHourSgt,
    reviewDays,
    approvalNote,
    instructions,
    now,
    nextMonitorAt,
  }) {
    const result = await this.pool.query(
      `INSERT INTO ad_workflow.plan_automation (
         plan_id, enabled, monitor_enabled, monitor_hour_sgt,
         review_days, approval_note, instructions,
         created_by_member_id, created_at, updated_at,
         next_monitor_at, failure_count
       ) VALUES (
         $1, true, $2, $3, $4, $5, $6::jsonb, $7, $8, $8, $9, 0
       )
       ON CONFLICT (plan_id) DO UPDATE SET
         enabled = true,
         monitor_enabled = EXCLUDED.monitor_enabled,
         monitor_hour_sgt = EXCLUDED.monitor_hour_sgt,
         review_days = EXCLUDED.review_days,
         approval_note = EXCLUDED.approval_note,
         instructions = EXCLUDED.instructions,
         created_by_member_id = EXCLUDED.created_by_member_id,
         updated_at = EXCLUDED.updated_at,
         next_monitor_at = EXCLUDED.next_monitor_at,
         failure_count = 0,
         last_error_code = NULL
       RETURNING plan_id`,
      [
        planId,
        monitorEnabled,
        monitorHourSgt,
        reviewDays,
        approvalNote,
        JSON.stringify(instructions),
        memberId,
        now,
        nextMonitorAt,
      ],
    );
    return result.rows?.[0]?.plan_id ? String(result.rows[0].plan_id) : planId;
  }

  async markImmediateMonitorResult({
    planId,
    businessDate,
    monitoredAt,
    nextMonitorAt,
    errorCode = null,
  }) {
    await this.pool.query(
      `UPDATE ad_workflow.plan_automation
          SET last_business_date = CASE
                WHEN $4::text IS NULL THEN $2::date
                ELSE last_business_date
              END,
              last_monitor_at = CASE
                WHEN $4::text IS NULL THEN $3::timestamptz
                ELSE last_monitor_at
              END,
              next_monitor_at = $5::timestamptz,
              failure_count = CASE
                WHEN $4::text IS NULL THEN 0
                ELSE failure_count + 1
              END,
              last_error_code = $4::text,
              updated_at = $3::timestamptz
        WHERE plan_id = $1`,
      [
        planId,
        businessDate,
        monitoredAt,
        errorCode,
        nextMonitorAt,
      ],
    );
  }

  async approveAndDeployPlan({
    member,
    planId,
    changes = {},
    instructions = {},
    approvalNote = '',
    expiresInHours = 24,
  }) {
    const memberId = checkedMember(member);
    const originalPlanId = checkedPlanId(planId);
    const normalizedChanges = normalizeAdsPlanChanges(changes);
    const rawInstructions = instructions ?? {};
    if (!plainObject(rawInstructions)) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_INSTRUCTIONS_INVALID',
        400,
        'Automation instructions must be an object',
      );
    }
    const monitorEnabled = rawInstructions.monitorEnabled !== false;
    const monitorHourSgt = checkedMonitorHour(
      rawInstructions.monitorHourSgt,
    );
    const reviewDays = checkedReviewDays(rawInstructions.reviewDays);
    const instructionPayload = normalizeAutomationInstructions(
      Object.fromEntries(
        Object.entries(rawInstructions).filter(([key]) =>
          !['monitorEnabled', 'monitorHourSgt', 'reviewDays'].includes(key)),
      ),
    );
    const note = normalizeApprovalNote(
      approvalNote || instructionPayload.notes || '',
    );
    const now = this.now();
    const hasChanges = Object.keys(normalizedChanges).length > 0;
    let revision = null;
    let targetPlanId = originalPlanId;
    if (hasChanges) {
      revision = await this.revisePlan({
        member,
        planId: originalPlanId,
        comment: note || '审批时按要求调整计划',
        changes: normalizedChanges,
      });
      if (!revision.replacementPlanId) {
        throw new WorkbenchAdsError(
          'WORKBENCH_ADS_REPLACEMENT_MISSING',
          409,
          'Approval changes did not produce a replacement plan',
        );
      }
      targetPlanId = revision.replacementPlanId;
    }
    const approval = await this.approvePlan({
      member,
      planId: targetPlanId,
      expiresInHours,
    });
    const effectiveMonitorEnabled = monitorEnabled
      && approval.operation === 'gmv_max_create';
    const nextMonitorAt = effectiveMonitorEnabled
      ? nextSgtMonitorAt(now, monitorHourSgt).toISOString()
      : null;
    await this.upsertPlanAutomation({
      planId: targetPlanId,
      memberId,
      monitorEnabled: effectiveMonitorEnabled,
      monitorHourSgt,
      reviewDays,
      approvalNote: note,
      instructions: instructionPayload,
      now: now.toISOString(),
      nextMonitorAt,
    });

    let execution = null;
    let executionFailureCode = null;
    try {
      execution = await this.executePlan({
        planId: targetPlanId,
        approvalId: approval.approvalId,
        planSha256: approval.planSha256,
        memberId,
      });
    } catch (error) {
      executionFailureCode = safeAutomationErrorCode(error);
    }
    const executionState = execution?.state
      ?? execution?.execution?.state
      ?? (executionFailureCode ? 'blocked' : 'unknown');
    const executionId = execution?.execution_id
      ?? execution?.execution?.execution_id
      ?? null;
    const campaignId = execution?.campaign_id
      ?? execution?.external_campaign_id
      ?? execution?.execution?.external_campaign_id
      ?? null;
    const externalSessionId = execution?.session_id
      ?? execution?.external_session_id
      ?? execution?.execution?.external_session_id
      ?? null;
    const executionAttempted = executionFailureCode === null
      && execution?.shouldDispatch !== false;
    const externalWriteAttempted = executionAttempted
      && ['dispatched', 'readback_pending', 'verified', 'unknown']
        .includes(executionState);

    let monitor = {
      state: monitorEnabled ? 'skipped' : 'disabled',
      businessDate: null,
      errorCode: null,
    };
    if (executionState === 'verified' && effectiveMonitorEnabled) {
      const businessDate = this.businessDateResolver(now);
      try {
        await this.monitorPlan({
          planId: targetPlanId,
          businessDate,
          memberId,
          instructions: instructionPayload,
        });
        const nextAt = nextSgtMonitorAt(
          new Date(now.getTime() + 1000),
          monitorHourSgt,
        ).toISOString();
        await this.markImmediateMonitorResult({
          planId: targetPlanId,
          businessDate,
          monitoredAt: now.toISOString(),
          nextMonitorAt: nextAt,
          errorCode: null,
        });
        monitor = {
          state: 'succeeded',
          businessDate,
          errorCode: null,
          nextMonitorAt: nextAt,
        };
      } catch (error) {
        const errorCode = safeAutomationErrorCode(error);
        const retryAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
        await this.markImmediateMonitorResult({
          planId: targetPlanId,
          businessDate,
          monitoredAt: now.toISOString(),
          nextMonitorAt: retryAt,
          errorCode,
        });
        monitor = {
          state: 'failed',
          businessDate,
          errorCode,
          nextMonitorAt: retryAt,
        };
      }
    } else if (executionState === 'verified' && monitorEnabled) {
      monitor = {
        state: 'not_applicable',
        businessDate: null,
        errorCode: null,
      };
    }

    return {
      domain: 'ads',
      approvalKind: 'ads_plan',
      approved: true,
      approvalId: approval.approvalId,
      approvedBy: memberId,
      approvedCapMinor: approval.approvedCapMinor,
      approvalExpiresAt: approval.expiresAt,
      originalPlanId,
      targetPlanId,
      revised: revision !== null,
      replacementReason: revision ? 'approval_instructions' : null,
      planSha256: approval.planSha256,
      execution: {
        state: executionState,
        executionId,
        campaignId,
        externalSessionId,
        failureCode: executionFailureCode,
        externalWriteAttempted,
        retryAllowed: false,
      },
      monitor,
      automation: {
        enabled: true,
        monitorEnabled: effectiveMonitorEnabled,
        monitorHourSgt,
        reviewDays,
        nextMonitorAt: monitor.nextMonitorAt ?? nextMonitorAt,
        instructions: instructionPayload,
      },
      externalWriteAttempted,
      externalWrites: externalWriteAttempted ? 1 : 0,
    };
  }

  async listPlans({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_LIMIT_INVALID',
        400,
        'Limit must be 1-200',
      );
    }
    const rows = (await this.pool.query(
      `${planSelectSql()}
       ORDER BY p.created_at DESC, p.plan_id DESC
       LIMIT $1`,
      [limit],
    )).rows ?? [];
    return rows.map(planDto);
  }

  async listPendingReviews({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new WorkbenchAdsError(
        'WORKBENCH_ADS_LIMIT_INVALID',
        400,
        'Limit must be 1-200',
      );
    }
    const rows = (await this.pool.query(
      `${planSelectSql(
        `WHERE p.state = 'draft' AND r.plan_id IS NULL`,
      )}
       ORDER BY p.created_at ASC, p.plan_id ASC
       LIMIT $1`,
      [limit],
    )).rows ?? [];
    return rows.map(planDto);
  }

  async approvePlan({ member, planId, expiresInHours = 24 }) {
    const memberId = checkedMember(member);
    const id = checkedPlanId(planId);
    const expiryHours = checkedExpiryHours(expiresInHours);
    return this.withRepositoryTransaction(async (repository, client) => {
      await this.assertActiveReviewer(client, memberId);
      const { plan, checked } = await this.assertPlanReviewable({
        repository,
        client,
        planId: id,
      });
      const now = this.now();
      const expiresAt = new Date(
        now.getTime() + expiryHours * 60 * 60 * 1000,
      );
      const approval = createApprovalRecord(plan, {
        approval_id: this.id(),
        approved_by: memberId,
        approved_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        approved_cap_minor: plan.cash_cap_minor,
      });
      const saved = await repository.saveApproval(approval);
      return {
        domain: 'ads',
        approvalKind: 'ads_plan',
        approved: true,
        planId: saved.plan_id,
        operation: plan.operation,
        planSha256: checked.plan_sha256,
        approvalId: saved.approval_id,
        approvedBy: memberId,
        approvedCapMinor: Number(saved.approved_cap_minor),
        expiresAt: saved.expires_at,
        executionState: 'approval_only_not_executed',
        externalWrites: 0,
      };
    });
  }

  async revisePlan({
    member,
    planId,
    comment,
    changes = {},
  }) {
    const memberId = checkedMember(member);
    const id = checkedPlanId(planId);
    const note = checkedComment(comment);
    const normalizedChanges = normalizeAdsPlanChanges(changes);
    return this.withRepositoryTransaction(async (repository, client) => {
      await this.assertActiveReviewer(client, memberId);
      const { plan, checked } = await this.assertPlanReviewable({
        repository,
        client,
        planId: id,
      });
      const now = this.now();
      const hasChanges = Object.keys(normalizedChanges).length > 0;
      let replacement = null;
      if (hasChanges) {
        replacement = normalizePlanForRevision(plan, normalizedChanges, {
          memberId,
          planId: this.id(),
          requestId: generateGmvMaxRequestId(),
          nowIso: now.toISOString(),
        });
        await repository.savePlan(replacement);
      }
      const reviewId = this.id();
      await client.query(
        `INSERT INTO ad_workflow.plan_review (
           plan_id, plan_sha256, decision, reviewer_member_id,
           comment, requested_changes, replacement_plan_id, created_at
         ) VALUES ($1, $2, 'changes_requested', $3, $4, $5::jsonb, $6, $7)`,
        [
          id,
          checked.plan_sha256,
          memberId,
          note,
          JSON.stringify(normalizedChanges),
          replacement?.plan_id ?? null,
          now,
        ],
      );
      return {
        domain: 'ads',
        reviewId,
        decision: 'changes_requested',
        originalPlanId: id,
        originalPlanSha256: checked.plan_sha256,
        replacementPlanId: replacement?.plan_id ?? null,
        replacementPlanSha256: replacement
          ? validatePlan(replacement).plan_sha256
          : null,
        requestedChanges: normalizedChanges,
        reviewerMemberId: memberId,
        externalWrites: 0,
      };
    });
  }

  async rejectPlan({ member, planId, comment }) {
    const memberId = checkedMember(member);
    const id = checkedPlanId(planId);
    const note = checkedComment(comment);
    return this.withRepositoryTransaction(async (repository, client) => {
      await this.assertActiveReviewer(client, memberId);
      const { checked } = await this.assertPlanReviewable({
        repository,
        client,
        planId: id,
      });
      const reviewId = this.id();
      const now = this.now();
      await client.query(
        `INSERT INTO ad_workflow.plan_review (
           plan_id, plan_sha256, decision, reviewer_member_id,
           comment, requested_changes, replacement_plan_id, created_at
         ) VALUES ($1, $2, 'rejected', $3, $4, '{}'::jsonb, NULL, $5)`,
        [id, checked.plan_sha256, memberId, note, now],
      );
      return {
        domain: 'ads',
        reviewId,
        decision: 'rejected',
        planId: id,
        planSha256: checked.plan_sha256,
        reviewerMemberId: memberId,
        externalWrites: 0,
      };
    });
  }

  async overview() {
    const [
      stateRows,
      monitorRows,
      dailyRows,
      weeklyRows,
      controlRows,
      aiRows,
    ] = await Promise.all([
      this.pool.query(
        `SELECT state, count(*)::int AS plans
           FROM ad_workflow.plan
          GROUP BY state
          ORDER BY state`,
      ),
      this.pool.query(
        `SELECT monitoring_run_id, campaign_id, business_date,
                source_kind, captured_at
           FROM ad_workflow.monitor_snapshot
          ORDER BY captured_at DESC
          LIMIT 1`,
      ),
      this.pool.query(
        `SELECT report_id, campaign_id, business_date, decision,
                observed_cash_spend_minor, created_at
           FROM ad_workflow.daily_report
          ORDER BY created_at DESC
          LIMIT 1`,
      ),
      this.pool.query(
        `SELECT weekly_report_id, campaign_id, period_start, period_end,
                created_at
           FROM ad_workflow.weekly_report
          ORDER BY created_at DESC
          LIMIT 1`,
      ),
      this.pool.query(
        `SELECT control_request_id, action, campaign_id,
                materialized_stop_plan_id, created_at
           FROM ad_workflow.control_request
          ORDER BY created_at DESC
          LIMIT 1`,
      ),
      this.pool.query(
        `SELECT analysis_id::text, plan_id, campaign_id, business_date,
                model, status, decision, confidence, summary, analysis,
                error_code, created_at
           FROM ad_workflow.ai_analysis
          ORDER BY created_at DESC, analysis_id DESC
          LIMIT 1`,
      ),
    ]);
    const counts = Object.fromEntries(
      stateRows.rows.map((row) => [row.state, Number(row.plans)]),
    );
    const monitor = monitorRows.rows[0] ?? null;
    const daily = dailyRows.rows[0] ?? null;
    const weekly = weeklyRows.rows[0] ?? null;
    const control = controlRows.rows[0] ?? null;
    const ai = aiRows.rows[0] ?? null;
    return {
      generatedAt: this.now().toISOString(),
      counts: {
        totalPlans: Object.values(counts).reduce((sum, value) => sum + value, 0),
        draftPlans: counts.draft ?? 0,
        approvedPlans: counts.approved ?? 0,
        verifiedPlans: counts.verified ?? 0,
        failedPlans: counts.failed ?? 0,
        unknownPlans: counts.unknown ?? 0,
      },
      states: counts,
      latestMonitor: monitor
        ? {
          monitoringRunId: monitor.monitoring_run_id,
          campaignId: monitor.campaign_id,
          businessDate: iso(monitor.business_date)?.slice(0, 10) ?? null,
          sourceKind: monitor.source_kind,
          capturedAt: iso(monitor.captured_at),
        }
        : null,
      latestDailyReport: daily
        ? {
          reportId: daily.report_id,
          campaignId: daily.campaign_id,
          businessDate: iso(daily.business_date)?.slice(0, 10) ?? null,
          decision: daily.decision,
          observedCashSpendMinor:
            daily.observed_cash_spend_minor === null
              || daily.observed_cash_spend_minor === undefined
              ? null
              : Number(daily.observed_cash_spend_minor),
          createdAt: iso(daily.created_at),
        }
        : null,
      latestWeeklyReport: weekly
        ? {
          weeklyReportId: weekly.weekly_report_id,
          campaignId: weekly.campaign_id,
          periodStart: iso(weekly.period_start)?.slice(0, 10) ?? null,
          periodEnd: iso(weekly.period_end)?.slice(0, 10) ?? null,
          createdAt: iso(weekly.created_at),
        }
        : null,
      latestControlRequest: control
        ? {
          controlRequestId: control.control_request_id,
          action: control.action,
          campaignId: control.campaign_id,
          materializedStopPlanId:
            control.materialized_stop_plan_id ?? null,
          createdAt: iso(control.created_at),
        }
        : null,
      latestAiAnalysis: ai
        ? {
          analysisId: ai.analysis_id,
          planId: ai.plan_id,
          campaignId: ai.campaign_id ?? null,
          businessDate:
            iso(ai.business_date)?.slice(0, 10) ?? null,
          model: ai.model,
          status: ai.status,
          decision: ai.decision ?? null,
          confidence:
            ai.confidence === null || ai.confidence === undefined
              ? null
              : Number(ai.confidence),
          summary: ai.summary ?? null,
          followUp: ai.analysis?.follow_up ?? null,
          recommendedAction: ai.analysis?.recommended_action ?? null,
          risks: Array.isArray(ai.analysis?.risks)
            ? ai.analysis.risks.slice(0, 20)
            : [],
          errorCode: ai.error_code ?? null,
          createdAt: iso(ai.created_at),
        }
        : null,
      externalWrites: 0,
    };
  }
}
