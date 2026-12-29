import crypto from 'node:crypto';
import {
  buildAdminInvocation,
  normalizeGmvMaxRequestId,
} from './tiktok-ads-admin-client.mjs';

export const SG_ADS_BINDING = Object.freeze({
  advertiser_id: '7528350747533623314',
  shop_id: '8647084055408379024',
  store_id: '8647084055408379024',
  store_authorized_bc_id: '7296330014092607489',
  advertiser_name: 'Beauty with you-新加坡-自营',
  shop_name: 'Beauty with you',
  timezone: 'Asia/Singapore',
  currency: 'USD',
});

export const workflowStates = Object.freeze({
  draft: 'draft',
  approved: 'approved',
  dispatching: 'dispatching',
  dispatched: 'dispatched',
  readbackPending: 'readback_pending',
  verified: 'verified',
  unknown: 'unknown',
  failed: 'failed',
  stopped: 'stopped',
});

const creativeBoostOperationNames = Object.freeze([
  'gmv_max_creative_boost_create',
  'gmv_max_creative_boost_update',
  'gmv_max_creative_boost_delete',
]);

const maxDeliveryOperationNames = Object.freeze([
  'gmv_max_max_delivery_create',
  'gmv_max_max_delivery_update',
  'gmv_max_max_delivery_delete',
]);

const sessionOperationNames = Object.freeze([
  ...creativeBoostOperationNames,
  ...maxDeliveryOperationNames,
]);

export function isCreativeBoostOperation(operation) {
  return creativeBoostOperationNames.includes(operation);
}

export function isMaxDeliveryOperation(operation) {
  return maxDeliveryOperationNames.includes(operation);
}

export function isSessionOperation(operation) {
  return sessionOperationNames.includes(operation);
}

function isPlainObject(value) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function assertPlainObject(value, field) {
  if (!isPlainObject(value)) {
    throw new Error(`${field} must be a plain object`);
  }
  return value;
}

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256Canonical(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

function rejectLegacyCurrency(value, path = 'value') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectLegacyCurrency(item, `${path}[${index}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (
        key.toLowerCase() === 'currency' &&
        typeof item === 'string' &&
        item.toUpperCase() !== 'USD'
      ) {
        throw new Error(`${path}.${key} must be USD; legacy SGD policy is not valid`);
      }
      rejectLegacyCurrency(item, `${path}.${key}`);
    }
  }
}

function assertIsoTimestamp(value, field) {
  assertNonEmptyString(value, field);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`${field} must be an ISO-8601 timestamp`);
  }
  return timestamp;
}

function assertExactBinding(plan) {
  for (const field of [
    'advertiser_id',
    'shop_id',
    'store_id',
    'store_authorized_bc_id',
  ]) {
    if (plan[field] !== SG_ADS_BINDING[field]) {
      throw new Error(
        `${field} does not match the only approved SG advertising account binding`,
      );
    }
  }
}

function assertCap(plan) {
  if (plan.currency !== 'USD') {
    throw new Error('plan.currency must be USD; SGD and S$50 are rejected');
  }
  if (
    !Number.isSafeInteger(plan.cash_cap_minor) ||
    plan.cash_cap_minor < 1
  ) {
    throw new Error('plan.cash_cap_minor must be a positive safe integer in USD cents');
  }
}

function assertCreateBudget(plan) {
  const budget = plan.parameters?.budget;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
    throw new Error('plan.parameters.budget must be a positive number');
  }
  if (!Number.isSafeInteger(plan.planned_days) || plan.planned_days < 1) {
    throw new Error('plan.planned_days must be a positive integer');
  }
  const dailyMinor = Math.round(budget * 100);
  if (Math.abs(budget * 100 - dailyMinor) > 1e-7) {
    throw new Error('plan.parameters.budget supports at most two decimal places');
  }
  if (dailyMinor * plan.planned_days > plan.cash_cap_minor) {
    throw new Error('daily budget multiplied by planned days exceeds the plan cash cap');
  }
}

export function validatePlan(plan) {
  assertPlainObject(plan, 'plan');
  rejectLegacyCurrency(plan, 'plan');
  if (plan.schema_version !== 1) {
    throw new Error('plan.schema_version must be 1');
  }
  assertNonEmptyString(plan.plan_id, 'plan.plan_id');
  assertNonEmptyString(plan.created_by, 'plan.created_by');
  assertIsoTimestamp(plan.created_at, 'plan.created_at');
  assertExactBinding(plan);
  assertCap(plan);
  normalizeGmvMaxRequestId(plan.request_id);
  if (
    ![
      'gmv_max_create',
      'gmv_max_stop',
      'gmv_max_enable',
      'gmv_max_delete',
      'gmv_max_update',
      ...creativeBoostOperationNames,
      ...maxDeliveryOperationNames,
    ].includes(plan.operation)
  ) {
    throw new Error(
      `plan.operation is not enabled by the approved workflow: ${plan.operation}`,
    );
  }
  if (plan.operation === 'gmv_max_create') {
    assertCreateBudget(plan);
    if (
      !['STATUS_DELIVERY_OK', 'STATUS_DISABLE'].includes(
        plan.expected_operation_status,
      )
    ) {
      throw new Error(
        'plan.expected_operation_status must be STATUS_DELIVERY_OK or STATUS_DISABLE',
      );
    }
  } else if (plan.operation === 'gmv_max_stop') {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    if (plan.planned_days !== 0) {
      throw new Error('stop plan.planned_days must be 0');
    }
    if (plan.expected_operation_status !== 'STATUS_DISABLE') {
      throw new Error('stop plan must expect STATUS_DISABLE after readback');
    }
  } else if (plan.operation === 'gmv_max_enable') {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    if (plan.planned_days !== 0) {
      throw new Error('enable plan.planned_days must be 0');
    }
    if (
      typeof plan.parameters?.expected_current_budget === 'number' &&
      Math.round(plan.parameters.expected_current_budget * 100) >
        plan.cash_cap_minor
    ) {
      throw new Error(
        'enable expected current daily budget exceeds the plan cash cap',
      );
    }
    if (plan.expected_operation_status !== 'STATUS_DELIVERY_OK') {
      throw new Error(
        'enable plan must expect STATUS_DELIVERY_OK after readback',
      );
    }
  } else if (plan.operation === 'gmv_max_delete') {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    if (plan.planned_days !== 0) {
      throw new Error('delete plan.planned_days must be 0');
    }
    if (plan.expected_operation_status !== 'STATUS_DELETE') {
      throw new Error(
        'delete plan must expect STATUS_DELETE after readback',
      );
    }
  } else if (plan.operation === 'gmv_max_update') {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    if (plan.planned_days !== 0) {
      throw new Error('update plan.planned_days must be 0');
    }
    if (plan.expected_operation_status !== 'STATUS_DELIVERY_OK') {
      throw new Error(
        'update plan must expect STATUS_DELIVERY_OK after readback',
      );
    }
  } else if (
    [
      'gmv_max_creative_boost_create',
      'gmv_max_max_delivery_create',
    ].includes(plan.operation)
  ) {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    assertCreateBudget(plan);
    if (plan.expected_operation_status !== 'STATUS_DELIVERY_OK') {
      throw new Error(
        'GMV Max session create plan must expect STATUS_DELIVERY_OK',
      );
    }
  } else {
    assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
    if (plan.planned_days !== 0) {
      throw new Error('GMV Max session update/delete plan.planned_days must be 0');
    }
    if (plan.expected_operation_status !== 'STATUS_DELIVERY_OK') {
      throw new Error(
        'GMV Max session update/delete plan must expect STATUS_DELIVERY_OK because its parent campaign stays active',
      );
    }
    if (
      plan.parameters?.budget !== undefined &&
      Math.round(plan.parameters.budget * 100) > plan.cash_cap_minor
    ) {
      throw new Error(
        'GMV Max session daily budget exceeds the plan cash cap',
      );
    }
  }
  const invocation = buildAdminInvocation(plan);
  return {
    valid: true,
    plan_sha256: sha256Canonical(plan),
    invocation_sha256: sha256Canonical(invocation),
    invocation,
  };
}

export function createPlanDraft(input) {
  const createOperations = [
    'gmv_max_create',
    'gmv_max_creative_boost_create',
    'gmv_max_max_delivery_create',
  ];
  const plan = {
    schema_version: 1,
    plan_id: input.plan_id ?? crypto.randomUUID(),
    created_at: input.created_at ?? new Date().toISOString(),
    created_by: input.created_by,
    operation: input.operation,
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    shop_id: SG_ADS_BINDING.shop_id,
    store_id: SG_ADS_BINDING.store_id,
    store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
    currency: SG_ADS_BINDING.currency,
    cash_cap_minor: input.cash_cap_minor,
    request_id: input.request_id,
    planned_days: createOperations.includes(input.operation)
      ? (input.planned_days ?? 1)
      : 0,
    expected_operation_status:
      input.expected_operation_status ??
      (input.operation === 'gmv_max_stop'
        ? 'STATUS_DISABLE'
        : input.operation === 'gmv_max_delete'
          ? 'STATUS_DELETE'
          : 'STATUS_DELIVERY_OK'),
    target_campaign_id: input.target_campaign_id ?? null,
    parameters: structuredClone(input.parameters ?? {}),
  };
  validatePlan(plan);
  return plan;
}

export function createApprovalRecord(plan, input) {
  const planCheck = validatePlan(plan);
  assertPlainObject(input, 'approval input');
  assertNonEmptyString(input.approval_id, 'input.approval_id');
  assertNonEmptyString(input.approved_by, 'input.approved_by');
  assertIsoTimestamp(input.approved_at, 'input.approved_at');
  assertIsoTimestamp(input.expires_at, 'input.expires_at');
  if (Date.parse(input.expires_at) <= Date.parse(input.approved_at)) {
    throw new Error('approval expires_at must be later than approved_at');
  }
  if (
    !Number.isSafeInteger(input.approved_cap_minor) ||
    input.approved_cap_minor <= 0 ||
    input.approved_cap_minor < plan.cash_cap_minor
  ) {
    throw new Error(
      'approval.approved_cap_minor must be a positive safe integer that covers the plan cash cap',
    );
  }
  const approval = {
    schema_version: 1,
    approval_id: input.approval_id,
    plan_id: plan.plan_id,
    plan_sha256: planCheck.plan_sha256,
    operation: plan.operation,
    advertiser_id: plan.advertiser_id,
    shop_id: plan.shop_id,
    store_id: plan.store_id,
    store_authorized_bc_id: plan.store_authorized_bc_id,
    target_campaign_id: plan.target_campaign_id,
    approved_currency: 'USD',
    approved_cap_minor: input.approved_cap_minor,
    allowed_tool: planCheck.invocation.toolName,
    auto_budget_enabled: false,
    auto_next_round: false,
    approved_by: input.approved_by,
    approved_at: input.approved_at,
    expires_at: input.expires_at,
    status: 'active',
  };
  return {
    ...approval,
    approval_record_sha256: sha256Canonical(approval),
  };
}

export function validateApproval(plan, approval, now = new Date()) {
  const planCheck = validatePlan(plan);
  assertPlainObject(approval, 'approval');
  rejectLegacyCurrency(approval, 'approval');
  const { approval_record_sha256: recordHash, ...unsigned } = approval;
  if (sha256Canonical(unsigned) !== recordHash) {
    throw new Error('approval record SHA-256 does not match its content');
  }
  if (approval.status !== 'active') {
    throw new Error('approval is not active');
  }
  if (approval.plan_id !== plan.plan_id || approval.plan_sha256 !== planCheck.plan_sha256) {
    throw new Error('approval does not bind the exact plan SHA-256');
  }
  for (const field of [
    'operation',
    'advertiser_id',
    'shop_id',
    'store_id',
    'store_authorized_bc_id',
    'target_campaign_id',
  ]) {
    if (approval[field] !== plan[field]) {
      throw new Error(`approval ${field} does not match plan`);
    }
  }
  if (
    approval.approved_currency !== 'USD' ||
    !Number.isSafeInteger(approval.approved_cap_minor) ||
    approval.approved_cap_minor <= 0 ||
    approval.approved_cap_minor < plan.cash_cap_minor
  ) {
    throw new Error('approval must authorize a cash cap that covers the plan');
  }
  if (approval.allowed_tool !== planCheck.invocation.toolName) {
    throw new Error('approval allowed_tool does not match the planned official tool');
  }
  if (
    approval.auto_budget_enabled !== false ||
    approval.auto_next_round !== false
  ) {
    throw new Error('approval must disable automatic budget increase and next rounds');
  }
  const approvedAt = assertIsoTimestamp(approval.approved_at, 'approval.approved_at');
  const expiresAt = assertIsoTimestamp(approval.expires_at, 'approval.expires_at');
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new Error('now must be a valid date');
  }
  if (nowMs < approvedAt) {
    throw new Error('approval is not active yet');
  }
  if (nowMs >= expiresAt) {
    throw new Error('approval is expired');
  }
  return {
    valid: true,
    plan_sha256: planCheck.plan_sha256,
    invocation_sha256: planCheck.invocation_sha256,
    invocation: planCheck.invocation,
  };
}

function centsEqual(left, right) {
  return Math.round(left * 100) === Math.round(right * 100);
}

export function verifyCampaignReadback(plan, actual) {
  assertPlainObject(actual, 'campaign readback');
  if (actual.advertiser_id !== plan.advertiser_id) {
    throw new Error('readback advertiser_id mismatch');
  }
  if (actual.store_id !== plan.store_id) {
    throw new Error('readback store_id mismatch');
  }
  if (actual.store_authorized_bc_id !== plan.store_authorized_bc_id) {
    throw new Error('readback store_authorized_bc_id mismatch');
  }
  assertNonEmptyString(actual.campaign_id, 'readback.campaign_id');
  if (actual.operation_status !== plan.expected_operation_status) {
    throw new Error(
      `readback operation_status mismatch: expected ${plan.expected_operation_status}, got ${actual.operation_status}`,
    );
  }

  if (plan.operation === 'gmv_max_create') {
    if (actual.campaign_name !== plan.parameters.campaign_name) {
      throw new Error('readback campaign_name mismatch');
    }
    if (!centsEqual(actual.budget, plan.parameters.budget)) {
      throw new Error('readback budget does not match approved daily budget');
    }
    if (Math.abs(Number(actual.roas_bid) - plan.parameters.roas_bid) > 1e-7) {
      throw new Error('readback roas_bid mismatch');
    }
    if (actual.auto_budget?.auto_budget_enabled !== false) {
      throw new Error('readback automatic budget is not disabled');
    }
    if (actual.promotion_days?.is_enabled !== false) {
      throw new Error('readback promotion days are not disabled');
    }
  } else {
    if (actual.campaign_id !== plan.target_campaign_id) {
      const operationLabel = {
        gmv_max_stop: 'stop',
        gmv_max_enable: 'enable',
        gmv_max_delete: 'delete',
        gmv_max_update: 'update',
      }[plan.operation] ?? plan.operation;
      throw new Error(
        `readback campaign_id does not match ${operationLabel} target`,
      );
    }
    if (plan.operation === 'gmv_max_update') {
      if (
        plan.parameters.budget !== undefined &&
        !centsEqual(actual.budget, plan.parameters.budget)
      ) {
        throw new Error('readback budget does not match approved update budget');
      }
      if (
        plan.parameters.roas_bid !== undefined &&
        Math.abs(Number(actual.roas_bid) - plan.parameters.roas_bid) > 1e-7
      ) {
        throw new Error('readback roas_bid does not match approved update target');
      }
      if (actual.auto_budget?.auto_budget_enabled !== false) {
        throw new Error('readback automatic budget is not disabled');
      }
      if (actual.promotion_days?.is_enabled !== false) {
        throw new Error('readback promotion days are not disabled');
      }
    }
  }

  return {
    verified: true,
    campaign_id: actual.campaign_id,
    operation_status: actual.operation_status,
    readback_sha256: sha256Canonical(actual),
  };
}

function readbackSessionId(value) {
  if (!isPlainObject(value)) {
    return null;
  }
  if (typeof value.session_id === 'string' && value.session_id.trim() !== '') {
    return value.session_id;
  }
  if (typeof value.id === 'string' && value.id.trim() !== '') {
    return value.id;
  }
  return null;
}

function expectedSessionBidType(operation) {
  if (isCreativeBoostOperation(operation)) {
    return 'CREATIVE_NO_BID';
  }
  if (isMaxDeliveryOperation(operation)) {
    return 'NO_BID';
  }
  return null;
}

export function verifySessionReadback(plan, actual) {
  if (!isSessionOperation(plan.operation)) {
    throw new Error('GMV Max session readback requires a session plan');
  }
  const sessionLabel = isCreativeBoostOperation(plan.operation)
    ? 'Creative Boost'
    : 'Max Delivery';
  const expectedBidType = expectedSessionBidType(plan.operation);
  assertPlainObject(actual, `${sessionLabel} readback`);
  if (actual.advertiser_id !== plan.advertiser_id) {
    throw new Error(`${sessionLabel} readback advertiser_id mismatch`);
  }
  if (actual.campaign_id !== plan.target_campaign_id) {
    throw new Error(`${sessionLabel} readback campaign_id mismatch`);
  }
  if (
    plan.operation === 'gmv_max_creative_boost_delete' ||
    plan.operation === 'gmv_max_max_delivery_delete'
  ) {
    if (actual.session_id !== plan.parameters.session_id) {
      throw new Error(`${sessionLabel} delete readback session_id mismatch`);
    }
    if (actual.deleted !== true) {
      throw new Error(`${sessionLabel} session is still active after delete`);
    }
    return {
      verified: true,
      campaign_id: plan.target_campaign_id,
      session_id: actual.session_id,
      deleted: true,
      readback_sha256: sha256Canonical(actual),
    };
  }
  const session = isPlainObject(actual.session) ? actual.session : actual;
  const sessionId = readbackSessionId(session);
  if (!sessionId) {
    throw new Error(`${sessionLabel} readback session_id is missing`);
  }
  if (
    [
      'gmv_max_creative_boost_update',
      'gmv_max_max_delivery_update',
    ].includes(plan.operation) &&
    sessionId !== plan.parameters.session_id
  ) {
    throw new Error(`${sessionLabel} update readback session_id mismatch`);
  }
  if (
    [
      'gmv_max_creative_boost_create',
      'gmv_max_max_delivery_create',
    ].includes(plan.operation) &&
    actual.expected_session_id !== undefined &&
    sessionId !== actual.expected_session_id
  ) {
    throw new Error(`${sessionLabel} create readback session_id mismatch`);
  }
  if (session.bid_type !== expectedBidType) {
    throw new Error(
      `${sessionLabel} readback bid_type mismatch: expected ${expectedBidType}, got ${session.bid_type}`,
    );
  }
  if (
    plan.parameters.budget !== undefined &&
    !centsEqual(session.budget, plan.parameters.budget)
  ) {
    throw new Error(`${sessionLabel} readback budget mismatch`);
  }
  if (
    plan.parameters.schedule_type !== undefined &&
    session.schedule_type !== plan.parameters.schedule_type
  ) {
    throw new Error(`${sessionLabel} readback schedule_type mismatch`);
  }
  if (
    plan.parameters.schedule_start_time !== undefined &&
    session.schedule_start_time !== plan.parameters.schedule_start_time
  ) {
    throw new Error(`${sessionLabel} readback schedule_start_time mismatch`);
  }
  if (
    plan.parameters.schedule_end_time !== undefined &&
    session.schedule_end_time !== plan.parameters.schedule_end_time
  ) {
    throw new Error(`${sessionLabel} readback schedule_end_time mismatch`);
  }
  if (
    [
      'gmv_max_creative_boost_create',
      'gmv_max_max_delivery_create',
    ].includes(plan.operation)
  ) {
    if (
      plan.operation === 'gmv_max_creative_boost_create' &&
      session.item_id !== plan.parameters.item_id
    ) {
      throw new Error('Creative Boost readback item_id mismatch');
    }
    const products = Array.isArray(session.product_list)
      ? session.product_list
      : [];
    if (
      products.length !== 1 ||
      products[0]?.spu_id !== plan.parameters.product_list[0].spu_id
    ) {
      throw new Error(`${sessionLabel} readback product_list mismatch`);
    }
  }
  return {
    verified: true,
    campaign_id: plan.target_campaign_id,
    session_id: sessionId,
    readback_sha256: sha256Canonical(actual),
  };
}

export function verifyCreativeBoostReadback(plan, actual) {
  if (!isCreativeBoostOperation(plan.operation)) {
    throw new Error('Creative Boost readback requires a Creative Boost plan');
  }
  return verifySessionReadback(plan, actual);
}

export function verifyMaxDeliveryReadback(plan, actual) {
  if (!isMaxDeliveryOperation(plan.operation)) {
    throw new Error('Max Delivery readback requires a Max Delivery plan');
  }
  return verifySessionReadback(plan, actual);
}

function normalizeDispatchError(error) {
  return {
    name: error?.name ?? 'Error',
    message: error instanceof Error ? error.message : String(error),
    code: error?.code ?? null,
  };
}

export async function executeApprovedPlan({
  plan,
  approval,
  adminClient,
  repository,
  readback,
  prewriteCheck,
  now = new Date(),
}) {
  if (!adminClient || adminClient.mode === 'blocked') {
    throw new Error('Live TikTok Ads writes are blocked');
  }
  if (!['mock', 'live'].includes(adminClient.mode)) {
    throw new Error(`Unsupported admin client mode: ${adminClient.mode}`);
  }
  if (!repository || typeof repository.claimDispatch !== 'function') {
    throw new Error('Workflow repository is required');
  }
  const approved = validateApproval(plan, approval, now);
  const verifyReadback = isSessionOperation(plan.operation)
    ? verifySessionReadback
    : verifyCampaignReadback;
  const requiresCashCheck =
    plan.operation === 'gmv_max_update' ||
    plan.operation === 'gmv_max_enable' ||
    plan.operation === 'gmv_max_creative_boost_create' ||
    plan.operation === 'gmv_max_max_delivery_create' ||
    ((plan.operation === 'gmv_max_creative_boost_update' ||
      plan.operation === 'gmv_max_max_delivery_update') &&
      plan.parameters.budget !== undefined);
  if (requiresCashCheck) {
    if (typeof repository.getVerifiedCashPosition !== 'function') {
      throw new Error(
        'Workflow repository cannot verify cumulative cash before an update',
      );
    }
    const position = await repository.getVerifiedCashPosition({
      advertiserId: plan.advertiser_id,
    });
    const isCreate =
      plan.operation === 'gmv_max_creative_boost_create' ||
      plan.operation === 'gmv_max_max_delivery_create';
    const exposureBudget =
      plan.operation === 'gmv_max_enable'
        ? plan.parameters.expected_current_budget
        : plan.parameters.budget;
    const targetExposureMinor =
      typeof exposureBudget !== 'number'
        ? 0
        : Math.round(exposureBudget * 100) *
          (isCreate ? plan.planned_days : 1);
    if (
      position.status !== 'verified' ||
      !Number.isSafeInteger(position.verified_total_minor) ||
      position.verified_total_minor < 0
    ) {
      throw new Error(
        'Verified cash evidence is required before a GMV Max cash-changing operation',
      );
    }
    if (
      position.verified_total_minor >= plan.cash_cap_minor ||
      position.verified_total_minor + targetExposureMinor >
        plan.cash_cap_minor
    ) {
      throw new Error(
        `Verified cumulative cash plus the planned exposure exceeds the plan cash cap (${plan.cash_cap_minor} USD cents)`,
      );
    }
  }
  if (typeof prewriteCheck === 'function') {
    await prewriteCheck({ plan, approval });
  }
  const claim = await repository.claimDispatch(
    plan,
    approval,
    approved.invocation_sha256,
    now,
  );
  if (!claim.shouldDispatch) {
    return claim;
  }

  let response;
  try {
    response = await adminClient.execute(approved.invocation, {
      execution_id: claim.execution.execution_id,
      plan_id: plan.plan_id,
      request_id: plan.request_id,
    });
  } catch (error) {
    const dispatchError = normalizeDispatchError(error);
    await repository.markUncertain(
      claim.execution.execution_id,
      plan.request_id,
      dispatchError,
      now,
    );
    if (typeof readback === 'function') {
      let recovered;
      try {
        recovered = await readback({
          plan,
          response: null,
          execution_id: claim.execution.execution_id,
          recovery: true,
        });
      } catch (readbackError) {
        return {
          state: workflowStates.unknown,
          resent: false,
          execution_id: claim.execution.execution_id,
          readback_attempted: true,
          error: dispatchError,
          readback_error: normalizeDispatchError(readbackError),
        };
      }
      try {
        const verified = verifyReadback(plan, recovered);
        await repository.markVerified(
          claim.execution.execution_id,
          verified,
          recovered,
          now,
        );
        return {
          ...verified,
          state: workflowStates.verified,
          execution_id: claim.execution.execution_id,
          resent: false,
          recovered_from_uncertain_dispatch: true,
          dispatch_error: dispatchError,
        };
      } catch (readbackError) {
        const mismatch = normalizeDispatchError(readbackError);
        await repository.markUnknown(
          claim.execution.execution_id,
          mismatch,
          recovered,
          now,
        );
        return {
          state: workflowStates.unknown,
          resent: false,
          execution_id: claim.execution.execution_id,
          readback_attempted: true,
          error: mismatch,
          dispatch_error: dispatchError,
        };
      }
    }
    return {
      state: workflowStates.unknown,
      resent: false,
      execution_id: claim.execution.execution_id,
      readback_attempted: false,
      error: dispatchError,
    };
  }

  const dispatched = await repository.markDispatched(
    claim.execution.execution_id,
    response,
    now,
  );
  await repository.beginReadback(claim.execution.execution_id, now);
  if (typeof readback !== 'function') {
    return {
      state: workflowStates.readbackPending,
      resent: false,
      execution_id: dispatched.execution_id,
    };
  }

  let actual;
  try {
    actual = await readback({
      plan,
      response,
      execution_id: claim.execution.execution_id,
    });
  } catch (error) {
    await repository.markReadbackPending(
      claim.execution.execution_id,
      normalizeDispatchError(error),
      now,
    );
    return {
      state: workflowStates.readbackPending,
      resent: false,
      execution_id: dispatched.execution_id,
      error: normalizeDispatchError(error),
    };
  }

  try {
    const verified = verifyReadback(plan, actual);
    await repository.markVerified(
      claim.execution.execution_id,
      verified,
      actual,
      now,
    );
    return {
      ...verified,
      state: workflowStates.verified,
      execution_id: dispatched.execution_id,
      resent: false,
    };
  } catch (error) {
    const readbackError = normalizeDispatchError(error);
    await repository.markUnknown(
      claim.execution.execution_id,
      readbackError,
      actual,
      now,
    );
    return {
      state: workflowStates.unknown,
      execution_id: dispatched.execution_id,
      resent: false,
      error: readbackError,
    };
  }
}

const monitorReadOnlyTools = new Set([
  'campaign_gmv_max_info_get',
  'gmv_max_campaign_get',
  'gmv_max_report_get',
  'campaign_get',
  'advertiser_balance_get',
  'advertiser_transaction_get',
]);

export function assertMonitorToolName(toolName) {
  if (!monitorReadOnlyTools.has(toolName)) {
    throw new Error(`Monitor tool is not in the read-only allowlist: ${toolName}`);
  }
  return toolName;
}

export function parseOfficialUsdToMinor(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^(-?)([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const fractional = (match[3] ?? '').padEnd(2, '0');
  const absolute =
    BigInt(match[2]) * 100n + BigInt(fractional === '' ? '0' : fractional);
  const signed = match[1] === '-' ? -absolute : absolute;
  if (
    signed > BigInt(Number.MAX_SAFE_INTEGER) ||
    signed < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    return null;
  }
  return Number(signed);
}

function officialMoneyToMinor(value) {
  if (typeof value === 'string') {
    return parseOfficialUsdToMinor(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const minor = Math.round(value * 100);
  return Math.abs(value * 100 - minor) <= 1e-7 ? minor : null;
}

function entityObservation(record, gaps = []) {
  const metrics = {};
  const dimensions = {};
  const budgetMinor = officialMoneyToMinor(record?.budget);
  if (budgetMinor !== null) {
    metrics.daily_budget_minor = budgetMinor;
  } else if (record?.budget !== undefined) {
    gaps.push('official_budget_missing_or_invalid');
  }
  if (
    typeof record?.roas_bid === 'number'
    && Number.isFinite(record.roas_bid)
    && record.roas_bid > 0
  ) {
    metrics.roas_bid = record.roas_bid;
  } else if (record?.roas_bid !== undefined) {
    gaps.push('official_roas_missing_or_invalid');
  }
  if (typeof record?.operation_status === 'string') {
    dimensions.operation_status = record.operation_status;
  } else {
    gaps.push('official_operation_status_missing');
  }
  for (const field of [
    'deep_bid_type',
    'optimization_goal',
    'campaign_name',
    'objective_type',
    'secondary_status',
  ]) {
    if (typeof record?.[field] === 'string') {
      dimensions[field] = record[field];
    }
  }
  if (typeof record?.auto_budget_enabled === 'boolean') {
    dimensions.auto_budget_enabled = record.auto_budget_enabled;
  } else if (
    typeof record?.auto_budget?.auto_budget_enabled === 'boolean'
  ) {
    dimensions.auto_budget_enabled =
      record.auto_budget.auto_budget_enabled;
  }
  if (typeof record?.promotion_days?.is_enabled === 'boolean') {
    dimensions.promotion_days_enabled =
      record.promotion_days.is_enabled;
  }
  return {
    metrics,
    dimensions,
    gaps: [...new Set(gaps)].sort(),
  };
}

function officialReportRows(payload) {
  const list = payload?.data?.list;
  return Array.isArray(list) ? list : [];
}

export function deriveOfficialMonitorObservations({
  toolName,
  payload,
  campaignId,
  businessDate,
}) {
  assertMonitorToolName(toolName);
  assertNonEmptyString(campaignId, 'campaignId');
  if (
    typeof businessDate !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(businessDate)
  ) {
    throw new Error('businessDate must use YYYY-MM-DD');
  }
  if (toolName === 'campaign_gmv_max_info_get') {
    if (!isPlainObject(payload) || payload.code !== 0) {
      return {
        metrics: {},
        dimensions: {},
        gaps: ['official_campaign_info_response_error'],
      };
    }
    const record = payload?.data;
    if (
      !isPlainObject(record)
      || record.campaign_id !== campaignId
    ) {
      return {
        metrics: {},
        dimensions: {},
        gaps: ['official_campaign_info_missing'],
      };
    }
    return entityObservation(record);
  }
  if (toolName === 'gmv_max_campaign_get' || toolName === 'campaign_get') {
    if (!isPlainObject(payload) || payload.code !== 0) {
      return {
        metrics: {},
        dimensions: {},
        gaps: ['official_campaign_response_error'],
      };
    }
    const rows = officialReportRows(payload).filter(
      (row) => row?.campaign_id === campaignId,
    );
    if (rows.length === 0) {
      return {
        metrics: {},
        dimensions: {},
        gaps: ['official_campaign_missing'],
      };
    }
    if (rows.length > 1) {
      return {
        metrics: {},
        dimensions: {},
        gaps: ['official_campaign_ambiguous'],
      };
    }
    return entityObservation(rows[0]);
  }
  if (toolName !== 'gmv_max_report_get') {
    return {
      metrics: {},
      dimensions: {},
      gaps: [
        'monitor_account_cash_tool_not_bound_to_campaign',
        'official_cash_source_not_verified_for_direct_bc',
      ],
    };
  }
  if (campaignId === 'ACCOUNT') {
    return {
      metrics: {},
      dimensions: {},
      gaps: ['official_report_requires_campaign_binding'],
    };
  }
  if (!isPlainObject(payload) || payload.code !== 0) {
    return {
      metrics: {},
      dimensions: {},
      gaps: ['official_report_response_error'],
    };
  }
  const rows = officialReportRows(payload).filter(
    (row) =>
      row?.dimensions?.campaign_id === campaignId &&
      String(row?.dimensions?.stat_time_day ?? '').slice(0, 10) ===
        businessDate,
  );
  if (rows.length === 0) {
    return {
      metrics: {},
      dimensions: {},
      gaps: [
        'official_report_row_missing',
        'official_report_cost_is_not_cash_spend',
      ],
    };
  }
  if (rows.length > 1) {
    return {
      metrics: {},
      dimensions: {},
      gaps: [
        'official_report_row_ambiguous',
        'official_report_cost_is_not_cash_spend',
      ],
    };
  }
  const row = rows[0];
  const metrics = {};
  const gaps = ['official_report_cost_is_not_cash_spend'];
  for (const [sourceField, targetField, gap] of [
    ['cost', 'reported_cost_minor', 'official_report_cost_missing_or_invalid'],
    [
      'net_cost',
      'reported_net_cost_minor',
      'official_report_net_cost_missing_or_invalid',
    ],
    [
      'gross_revenue',
      'reported_gross_revenue_minor',
      'official_report_revenue_missing_or_invalid',
    ],
  ]) {
    const minor = parseOfficialUsdToMinor(row?.metrics?.[sourceField]);
    if (minor === null) {
      gaps.push(gap);
    } else {
      metrics[targetField] = minor;
    }
  }
  const ordersText = row?.metrics?.orders;
  if (
    typeof ordersText === 'string' &&
    /^[0-9]+$/.test(ordersText) &&
    Number.isSafeInteger(Number(ordersText))
  ) {
    metrics.reported_orders = Number(ordersText);
  } else {
    gaps.push('official_report_orders_missing_or_invalid');
  }
  if (
    typeof row?.metrics?.roi === 'string' &&
    /^-?[0-9]+(?:\.[0-9]+)?$/.test(row.metrics.roi)
  ) {
    metrics.reported_roi = row.metrics.roi;
  }
  return {
    metrics,
    dimensions: {
      campaign_id: campaignId,
      stat_time_day: String(row.dimensions.stat_time_day),
      gmv_max_promotion_type:
        typeof payload?.data?.gmv_max_promotion_type === 'string'
          ? payload.data.gmv_max_promotion_type
          : null,
    },
    gaps,
  };
}

export function createMonitorSnapshot({
  runId,
  toolName,
  advertiserId = SG_ADS_BINDING.advertiser_id,
  campaignId,
  businessDate,
  timezone = SG_ADS_BINDING.timezone,
  currency = SG_ADS_BINDING.currency,
  rawResponse,
  metrics = {},
  dimensions = {},
  gaps = [],
  sourceKind = 'official_mcp',
  capturedAt = new Date().toISOString(),
}) {
  assertMonitorToolName(toolName);
  if (advertiserId !== SG_ADS_BINDING.advertiser_id) {
    throw new Error('monitor advertiser_id is outside the approved account');
  }
  if (currency !== 'USD') {
    throw new Error('monitor currency must be USD');
  }
  assertNonEmptyString(runId, 'runId');
  assertNonEmptyString(campaignId, 'campaignId');
  assertIsoTimestamp(capturedAt, 'capturedAt');
  if (
    typeof businessDate !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(businessDate)
  ) {
    throw new Error('businessDate must use YYYY-MM-DD');
  }
  assertPlainObject(metrics, 'metrics');
  assertPlainObject(dimensions, 'dimensions');
  if (!Array.isArray(gaps)) {
    throw new Error('gaps must be an array');
  }
  if (!['official_mcp', 'test'].includes(sourceKind)) {
    throw new Error('sourceKind must be official_mcp or test');
  }
  return {
    schema_version: 1,
    monitoring_run_id: runId,
    tool_name: toolName,
    advertiser_id: advertiserId,
    campaign_id: campaignId,
    timezone,
    business_date: businessDate,
    currency,
    raw_response_sha256: sha256Canonical(rawResponse),
    metrics: structuredClone(metrics),
    dimensions: structuredClone(dimensions),
    gaps: structuredClone(gaps),
    source_kind: sourceKind,
    captured_at: capturedAt,
  };
}

export function evaluateAdGuardrails(
  plan,
  snapshot,
  { expectedCampaignId = plan.target_campaign_id ?? null } = {},
) {
  validatePlan(plan);
  assertPlainObject(snapshot, 'snapshot');
  if (snapshot.advertiser_id !== plan.advertiser_id) {
    return {
      decision: 'reconcile_required',
      external_action: null,
      reasons: ['monitor_advertiser_mismatch'],
      observed_cash_spend_minor: null,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  if (expectedCampaignId && snapshot.campaign_id !== expectedCampaignId) {
    return {
      decision: 'reconcile_required',
      external_action: null,
      reasons: ['monitor_campaign_mismatch'],
      observed_cash_spend_minor: null,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  if (snapshot.currency !== 'USD') {
    throw new Error('snapshot currency must be USD');
  }
  if (!isPlainObject(snapshot.metrics)) {
    throw new Error('snapshot.metrics must be a plain object');
  }
  const spendValue =
    snapshot.metrics.net_spend_minor ?? snapshot.metrics.cash_spend_minor;
  if (
    snapshot.metrics.net_spend_minor !== undefined &&
    snapshot.metrics.cash_spend_minor !== undefined &&
    snapshot.metrics.net_spend_minor !== snapshot.metrics.cash_spend_minor
  ) {
    return {
      decision: 'reconcile_required',
      external_action: null,
      reasons: ['cash_spend_metric_conflict'],
      observed_cash_spend_minor: null,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  if (
    !Number.isSafeInteger(spendValue) ||
    spendValue < 0
  ) {
    return {
      decision: 'reconcile_required',
      external_action: null,
      reasons: ['cash_spend_missing_or_invalid'],
      observed_cash_spend_minor: null,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  if (spendValue >= plan.cash_cap_minor) {
    return {
      decision: 'stop_required',
      external_action: 'prepare_gmv_max_stop_plan',
      reasons: ['cash_cap_reached'],
      observed_cash_spend_minor: spendValue,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  if (!Array.isArray(snapshot.gaps) || snapshot.gaps.length > 0) {
    return {
      decision: 'reconcile_required',
      external_action: null,
      reasons: ['monitor_data_gaps_present'],
      observed_cash_spend_minor: spendValue,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }
  return {
    decision: 'continue_monitoring',
    external_action: null,
    reasons: [],
    observed_cash_spend_minor: spendValue,
    cash_cap_minor: plan.cash_cap_minor,
  };
}

const cashEvidenceFields = new Set([
  'schema_version',
  'source_kind',
  'source_reference',
  'source_file_sha256',
  'advertiser_id',
  'campaign_id',
  'business_date',
  'currency',
  'net_spend_minor',
  'verified_by',
  'verified_at',
]);

export function createCashEvidence(input) {
  assertPlainObject(input, 'cash evidence input');
  for (const field of Object.keys(input)) {
    if (!cashEvidenceFields.has(field)) {
      throw new Error(`cash evidence contains unsupported field: ${field}`);
    }
  }
  if (input.schema_version !== undefined && input.schema_version !== 1) {
    throw new Error('cash evidence schema_version must be 1');
  }
  if (
    !['tiktok_ads_billing_export', 'finance_statement'].includes(
      input.source_kind,
    )
  ) {
    throw new Error(
      'cash evidence source_kind must be tiktok_ads_billing_export or finance_statement',
    );
  }
  assertNonEmptyString(input.source_reference, 'cash evidence.source_reference');
  if (
    typeof input.source_file_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(input.source_file_sha256)
  ) {
    throw new Error('cash evidence.source_file_sha256 must be lowercase SHA-256');
  }
  if (input.advertiser_id !== SG_ADS_BINDING.advertiser_id) {
    throw new Error(
      'cash evidence.advertiser_id does not match the approved advertising account',
    );
  }
  assertNonEmptyString(input.campaign_id, 'cash evidence.campaign_id');
  if (
    typeof input.business_date !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(input.business_date)
  ) {
    throw new Error('cash evidence.business_date must use YYYY-MM-DD');
  }
  if (input.currency !== 'USD') {
    throw new Error('cash evidence.currency must be USD');
  }
  if (
    !Number.isSafeInteger(input.net_spend_minor) ||
    input.net_spend_minor < 0
  ) {
    throw new Error('cash evidence.net_spend_minor must be a non-negative integer');
  }
  assertNonEmptyString(input.verified_by, 'cash evidence.verified_by');
  assertIsoTimestamp(input.verified_at, 'cash evidence.verified_at');
  const body = {
    schema_version: 1,
    source_kind: input.source_kind,
    source_reference: input.source_reference.trim(),
    source_file_sha256: input.source_file_sha256,
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    campaign_id: input.campaign_id.trim(),
    business_date: input.business_date,
    currency: 'USD',
    net_spend_minor: input.net_spend_minor,
    verified_by: input.verified_by.trim(),
    verified_at: new Date(input.verified_at).toISOString(),
  };
  const evidenceSha256 = sha256Canonical(body);
  return {
    evidence_id: `cash_${evidenceSha256.slice(0, 32)}`,
    evidence_sha256: evidenceSha256,
    ...body,
  };
}

function timestampMilliseconds(value) {
  return Date.parse(
    value instanceof Date ? value.toISOString() : String(value),
  );
}

function latestByTimestamp(items, field) {
  if (items.length === 0) {
    return { latest: [], timestamp: null };
  }
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const timestamp = timestampMilliseconds(item[field]);
    if (!Number.isFinite(timestamp)) {
      throw new Error(`${field} must be a valid timestamp`);
    }
    if (timestamp > latestTimestamp) {
      latestTimestamp = timestamp;
    }
  }
  return {
    latest: items.filter(
      (item) => timestampMilliseconds(item[field]) === latestTimestamp,
    ),
    timestamp: latestTimestamp,
  };
}

export function createDailyReport({
  plan,
  campaignId,
  businessDate,
  monitorSnapshots = [],
  cashEvidence = [],
}) {
  validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('daily report requires a GMV Max create plan');
  }
  assertNonEmptyString(campaignId, 'campaignId');
  if (campaignId === 'ACCOUNT') {
    throw new Error('daily report requires an exact campaign binding');
  }
  if (
    typeof businessDate !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(businessDate)
  ) {
    throw new Error('businessDate must use YYYY-MM-DD');
  }
  if (!Array.isArray(monitorSnapshots) || !Array.isArray(cashEvidence)) {
    throw new Error('monitorSnapshots and cashEvidence must be arrays');
  }

  const matchingSnapshots = monitorSnapshots.filter(
    (snapshot) =>
      snapshot?.advertiser_id === plan.advertiser_id &&
      snapshot?.campaign_id === campaignId &&
      String(snapshot?.business_date ?? '').slice(0, 10) === businessDate,
  );
  const reportSnapshots = matchingSnapshots.filter(
    (snapshot) => snapshot?.tool_name === 'gmv_max_report_get',
  );
  const latestReportSnapshots = latestByTimestamp(
    reportSnapshots,
    'captured_at',
  );
  const gaps = new Set();
  let officialReport = {
    status: 'missing',
    monitoring_run_id: null,
    captured_at: null,
    raw_response_sha256: null,
    metrics: {},
    dimensions: {},
    gaps: [],
  };
  if (reportSnapshots.length === 0) {
    gaps.add('official_gmv_max_report_missing');
  } else if (
    latestReportSnapshots.latest.length !== 1 &&
    new Set(
      latestReportSnapshots.latest.map(
        (snapshot) => snapshot.raw_response_sha256,
      ),
    ).size > 1
  ) {
    officialReport.status = 'conflict';
    gaps.add('official_report_latest_snapshot_conflict');
  } else {
    const snapshot = latestReportSnapshots.latest[0];
    if (!snapshot || typeof snapshot.metrics !== 'object') {
      gaps.add('official_report_latest_snapshot_invalid');
    } else {
      officialReport = {
        status:
          Array.isArray(snapshot.gaps) && snapshot.gaps.length > 0
            ? 'partial'
            : 'observed',
        monitoring_run_id: snapshot.monitoring_run_id,
        captured_at: new Date(snapshot.captured_at).toISOString(),
        raw_response_sha256: snapshot.raw_response_sha256,
        metrics: structuredClone(snapshot.metrics),
        dimensions: structuredClone(snapshot.dimensions ?? {}),
        gaps: structuredClone(snapshot.gaps ?? []),
      };
      for (const gap of snapshot.gaps ?? []) {
        gaps.add(gap);
      }
    }
  }

  const matchingCashEvidence = cashEvidence.filter(
    (evidence) =>
      evidence?.advertiser_id === plan.advertiser_id &&
      evidence?.campaign_id === campaignId &&
      evidence?.business_date === businessDate &&
      evidence?.currency === 'USD',
  );
  const latestEvidence = latestByTimestamp(matchingCashEvidence, 'verified_at');
  let cash = {
    status: 'missing',
    evidence_id: null,
    evidence_sha256: null,
    source_kind: null,
    verified_at: null,
    net_spend_minor: null,
  };
  if (matchingCashEvidence.length === 0) {
    gaps.add('cash_evidence_missing');
  } else if (
    new Set(latestEvidence.latest.map((item) => item.evidence_sha256)).size > 1
  ) {
    cash.status = 'conflict';
    gaps.add('cash_evidence_conflict');
  } else {
    const evidence = latestEvidence.latest[0];
    if (
      !evidence ||
      !Number.isSafeInteger(evidence.net_spend_minor) ||
      evidence.net_spend_minor < 0
    ) {
      gaps.add('cash_evidence_invalid');
    } else {
      cash = {
        status: 'verified',
        evidence_id: evidence.evidence_id,
        evidence_sha256: evidence.evidence_sha256,
        source_kind: evidence.source_kind,
        verified_at: new Date(evidence.verified_at).toISOString(),
        net_spend_minor: evidence.net_spend_minor,
      };
      gaps.delete('official_report_cost_is_not_cash_spend');
    }
  }

  const metrics = structuredClone(officialReport.metrics);
  if (cash.status === 'verified') {
    metrics.net_spend_minor = cash.net_spend_minor;
  }
  const guardrail = evaluateAdGuardrails(plan, {
    advertiser_id: plan.advertiser_id,
    campaign_id: campaignId,
    currency: 'USD',
    metrics,
    gaps: [...gaps],
  });
  const body = {
    schema_version: 1,
    plan_id: plan.plan_id,
    plan_sha256: validatePlan(plan).plan_sha256,
    advertiser_id: plan.advertiser_id,
    shop_id: plan.shop_id,
    campaign_id: campaignId,
    business_date: businessDate,
    timezone: SG_ADS_BINDING.timezone,
    currency: 'USD',
    cash_cap_minor: plan.cash_cap_minor,
    official_report: officialReport,
    cash_reconciliation: cash,
    metrics,
    gaps: [...gaps].sort(),
    guardrail,
  };
  const reportSha256 = sha256Canonical(body);
  return {
    report_id: `daily_${reportSha256.slice(0, 32)}`,
    report_sha256: reportSha256,
    ...body,
  };
}

const weeklyExpectedDays = 7;
const controlActions = new Set([
  'hold',
  'prepare_stop',
  'decrease_budget',
  'increase_budget',
  'set_target_roas',
]);

function assertBusinessDate(value, field) {
  if (
    typeof value !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)
  ) {
    throw new Error(`${field} must use YYYY-MM-DD`);
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${field} must be a valid calendar date`);
  }
  return timestamp;
}

function shiftBusinessDate(businessDate, days) {
  const timestamp = assertBusinessDate(businessDate, 'businessDate');
  return new Date(timestamp + days * 86400000).toISOString().slice(0, 10);
}

function dailyReportHashBody(report) {
  const {
    report_id: _reportId,
    report_sha256: _reportSha256,
    ...body
  } = report;
  return body;
}

function unwrapDailyReport(recordOrReport) {
  if (
    isPlainObject(recordOrReport) &&
    isPlainObject(recordOrReport.report)
  ) {
    return recordOrReport.report;
  }
  return recordOrReport;
}

function selectedDailyRecord(recordOrReport) {
  const report = unwrapDailyReport(recordOrReport);
  const reportSha256 =
    sha256Canonical(dailyReportHashBody(report));
  const embeddedSha256 =
    recordOrReport?.report_sha256 ?? report?.report_sha256 ?? null;
  return {
    report,
    reportSha256,
    embeddedSha256,
    createdAt:
      recordOrReport?.created_at ??
      report?.created_at ??
      '1970-01-01T00:00:00.000Z',
  };
}

export function validateWeeklyReport(report) {
  assertPlainObject(report, 'weekly report');
  rejectLegacyCurrency(report, 'weekly report');
  if (report.schema_version !== 1) {
    throw new Error('weekly report.schema_version must be 1');
  }
  assertNonEmptyString(report.plan_id, 'weekly report.plan_id');
  if (
    typeof report.plan_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(report.plan_sha256)
  ) {
    throw new Error('weekly report.plan_sha256 must be lowercase SHA-256');
  }
  if (report.advertiser_id !== SG_ADS_BINDING.advertiser_id) {
    throw new Error('weekly report.advertiser_id does not match the approved advertising account');
  }
  if (report.shop_id !== SG_ADS_BINDING.shop_id) {
    throw new Error('weekly report.shop_id does not match the approved SG shop');
  }
  assertNonEmptyString(report.campaign_id, 'weekly report.campaign_id');
  if (report.campaign_id === 'ACCOUNT') {
    throw new Error('weekly report requires an exact campaign binding');
  }
  assertBusinessDate(report.period_start, 'weekly report.period_start');
  assertBusinessDate(report.period_end, 'weekly report.period_end');
  if (
    shiftBusinessDate(report.period_start, weeklyExpectedDays - 1) !==
    report.period_end
  ) {
    throw new Error('weekly report must cover exactly seven consecutive days');
  }
  if (report.currency !== 'USD') {
    throw new Error('weekly report.currency must be USD');
  }
  if (report.timezone !== SG_ADS_BINDING.timezone) {
    throw new Error(`weekly report.timezone must be ${SG_ADS_BINDING.timezone}`);
  }
  if (
    !Number.isSafeInteger(report.cash_cap_minor) ||
    report.cash_cap_minor < 1
  ) {
    throw new Error(
      'weekly report.cash_cap_minor must be a positive safe integer in USD cents',
    );
  }
  if (
    !Array.isArray(report.daily_reports) ||
    report.daily_reports.length !== weeklyExpectedDays
  ) {
    throw new Error('weekly report.daily_reports must contain exactly seven days');
  }
  const expectedDates = Array.from(
    { length: weeklyExpectedDays },
    (_, index) => shiftBusinessDate(report.period_start, index),
  );
  expectedDates.forEach((businessDate, index) => {
    if (report.daily_reports[index]?.business_date !== businessDate) {
      throw new Error('weekly report.daily_reports must cover the exact ordered seven-day period');
    }
  });
  if (
    !Number.isSafeInteger(report.coverage?.days_expected) ||
    report.coverage.days_expected !== weeklyExpectedDays ||
    !Number.isSafeInteger(report.coverage?.days_present) ||
    report.coverage.days_present < 0 ||
    report.coverage.days_present > weeklyExpectedDays
  ) {
    throw new Error('weekly report.coverage contains invalid day counts');
  }
  if (
    !['verified_complete', 'partial', 'missing', 'conflict'].includes(
      report.cash_reconciliation?.status,
    )
  ) {
    throw new Error('weekly report.cash_reconciliation.status is invalid');
  }
  if (
    !['continue_monitoring', 'reconcile_required', 'stop_required'].includes(
      report.guardrail?.decision,
    )
  ) {
    throw new Error('weekly report.guardrail.decision is invalid');
  }
  if (report.guardrail.cash_cap_minor !== report.cash_cap_minor) {
    throw new Error('weekly report.guardrail.cash_cap_minor must match the report cap');
  }
  const {
    weekly_report_id: weeklyId,
    weekly_report_sha256: weeklySha256,
    ...body
  } = report;
  const computedSha256 = sha256Canonical(body);
  if (weeklySha256 !== computedSha256) {
    throw new Error('weekly report SHA-256 does not match its content');
  }
  if (weeklyId !== `weekly_${computedSha256.slice(0, 32)}`) {
    throw new Error('weekly report_id does not match its content');
  }
  return {
    valid: true,
    weekly_report_sha256: computedSha256,
  };
}

export function createWeeklyReport({
  plan,
  campaignId,
  periodEnd,
  dailyReports = [],
}) {
  const planCheck = validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('weekly report requires a GMV Max create plan');
  }
  assertNonEmptyString(campaignId, 'campaignId');
  if (campaignId === 'ACCOUNT') {
    throw new Error('weekly report requires an exact campaign binding');
  }
  assertBusinessDate(periodEnd, 'periodEnd');
  if (!Array.isArray(dailyReports)) {
    throw new Error('dailyReports must be an array');
  }
  const periodStart = shiftBusinessDate(
    periodEnd,
    -(weeklyExpectedDays - 1),
  );
  const expectedDates = Array.from(
    { length: weeklyExpectedDays },
    (_, index) => shiftBusinessDate(periodStart, index),
  );
  const candidatesByDate = new Map(
    expectedDates.map((date) => [date, []]),
  );
  for (const item of dailyReports) {
    const selected = selectedDailyRecord(item);
    if (
      selected.report?.plan_id !== plan.plan_id ||
      selected.report?.campaign_id !== campaignId
    ) {
      continue;
    }
    const date = selected.report?.business_date;
    if (candidatesByDate.has(date)) {
      candidatesByDate.get(date).push(selected);
    }
  }

  const gaps = new Set();
  const days = expectedDates.map((businessDate) => {
    const candidates = candidatesByDate.get(businessDate);
    if (candidates.length === 0) {
      gaps.add('daily_report_missing');
      return {
        business_date: businessDate,
        status: 'missing',
        report_id: null,
        report_sha256: null,
        created_at: null,
        decision: null,
        official_report_status: null,
        official_metrics: {},
        cash_status: null,
        cash_spend_minor: null,
        gaps: ['daily_report_missing'],
      };
    }
    const timestamps = candidates.map((item) =>
      Date.parse(item.createdAt),
    );
    if (timestamps.some((timestamp) => !Number.isFinite(timestamp))) {
      gaps.add('daily_report_timestamp_invalid');
      return {
        business_date: businessDate,
        status: 'invalid',
        report_id: null,
        report_sha256: null,
        created_at: null,
        decision: null,
        official_report_status: null,
        official_metrics: {},
        cash_status: null,
        cash_spend_minor: null,
        gaps: ['daily_report_timestamp_invalid'],
      };
    }
    const latestTimestamp = Math.max(...timestamps);
    const latest = candidates.filter(
      (_, index) => timestamps[index] === latestTimestamp,
    );
    const uniqueHashes = new Set(
      latest.map((item) => item.reportSha256),
    );
    if (uniqueHashes.size > 1) {
      gaps.add('daily_report_latest_conflict');
      return {
        business_date: businessDate,
        status: 'conflict',
        report_id: null,
        report_sha256: null,
        created_at: new Date(latestTimestamp).toISOString(),
        decision: null,
        official_report_status: null,
        official_metrics: {},
        cash_status: null,
        cash_spend_minor: null,
        gaps: ['daily_report_latest_conflict'],
      };
    }
    const selected = latest[0];
    const report = selected.report;
    if (
      selected.embeddedSha256 !== selected.reportSha256 ||
      report.report_id !== `daily_${selected.reportSha256.slice(0, 32)}`
    ) {
      gaps.add('daily_report_hash_invalid');
      return {
        business_date: businessDate,
        status: 'invalid',
        report_id: null,
        report_sha256: null,
        created_at: new Date(latestTimestamp).toISOString(),
        decision: null,
        official_report_status: null,
        official_metrics: {},
        cash_status: null,
        cash_spend_minor: null,
        gaps: ['daily_report_hash_invalid'],
      };
    }
    for (const gap of report.gaps ?? []) {
      gaps.add(gap);
    }
    return {
      business_date: businessDate,
      status: 'present',
      report_id: report.report_id,
      report_sha256: selected.reportSha256,
      created_at: new Date(latestTimestamp).toISOString(),
      decision: report.guardrail?.decision ?? 'reconcile_required',
      official_report_status: report.official_report?.status ?? 'missing',
      official_metrics: structuredClone(report.metrics ?? {}),
      cash_status: report.cash_reconciliation?.status ?? 'missing',
      cash_spend_minor:
        report.cash_reconciliation?.status === 'verified'
          ? report.cash_reconciliation.net_spend_minor
          : null,
      gaps: structuredClone(report.gaps ?? []),
    };
  });

  const missingDates = days
    .filter((day) => day.status === 'missing')
    .map((day) => day.business_date);
  const conflictedDates = days
    .filter((day) => day.status === 'conflict')
    .map((day) => day.business_date);
  const invalidDates = days
    .filter((day) => day.status === 'invalid')
    .map((day) => day.business_date);
  const completeDays = days.filter((day) => day.status === 'present');

  const officialFields = [
    'reported_cost_minor',
    'reported_net_cost_minor',
    'reported_gross_revenue_minor',
    'reported_orders',
  ];
  const officialCompleteDays = completeDays.filter((day) =>
    officialFields.every(
      (field) =>
        Number.isSafeInteger(day.official_metrics[field]) &&
        day.official_metrics[field] >= 0,
    ),
  ).length;
  let officialTotals = null;
  if (officialCompleteDays === weeklyExpectedDays) {
    officialTotals = Object.fromEntries(
      officialFields.map((field) => [
        field,
        completeDays.reduce(
          (total, day) => total + day.official_metrics[field],
          0,
        ),
      ]),
    );
  } else {
    gaps.add('official_weekly_metrics_incomplete');
  }

  const cashVerifiedDays = completeDays.filter(
    (day) =>
      day.cash_status === 'verified' &&
      Number.isSafeInteger(day.cash_spend_minor) &&
      day.cash_spend_minor >= 0,
  );
  const cashConflictDays = completeDays.filter(
    (day) => day.cash_status === 'conflict',
  );
  const verifiedCoveredTotalMinor = cashVerifiedDays.reduce(
    (total, day) => total + day.cash_spend_minor,
    0,
  );
  const cashReconciliation =
    cashVerifiedDays.length === weeklyExpectedDays && completeDays.length === weeklyExpectedDays
      ? {
          status: 'verified_complete',
          coverage_days: weeklyExpectedDays,
          verified_covered_total_minor: verifiedCoveredTotalMinor,
          verified_total_minor: verifiedCoveredTotalMinor,
        }
      : cashConflictDays.length > 0
        ? {
            status: 'conflict',
            coverage_days: cashVerifiedDays.length,
            verified_covered_total_minor: verifiedCoveredTotalMinor,
            verified_total_minor: null,
          }
        : cashVerifiedDays.length > 0
          ? {
              status: 'partial',
              coverage_days: cashVerifiedDays.length,
              verified_covered_total_minor: verifiedCoveredTotalMinor,
              verified_total_minor: null,
            }
          : {
              status: 'missing',
              coverage_days: 0,
              verified_covered_total_minor: 0,
              verified_total_minor: null,
            };

  const reasons = new Set();
  if (missingDates.length > 0) {
    reasons.add('daily_report_coverage_incomplete');
  }
  if (conflictedDates.length > 0) {
    reasons.add('daily_report_conflict');
  }
  if (invalidDates.length > 0) {
    reasons.add('daily_report_invalid');
  }
  if (cashReconciliation.status !== 'verified_complete') {
    reasons.add(`weekly_cash_${cashReconciliation.status}`);
  }
  if (
    completeDays.some((day) => day.decision !== 'continue_monitoring')
  ) {
    reasons.add('daily_guardrail_requires_reconciliation');
  }

  let guardrail;
  if (
    cashReconciliation.status === 'verified_complete' &&
    cashReconciliation.verified_total_minor >= plan.cash_cap_minor
  ) {
    guardrail = {
      decision: 'stop_required',
      recommended_action: 'prepare_stop',
      reasons: ['cash_cap_reached_in_verified_7_day_total'],
      verified_cash_total_minor: cashReconciliation.verified_total_minor,
      cash_cap_minor: plan.cash_cap_minor,
    };
  } else if (
    missingDates.length > 0 ||
    conflictedDates.length > 0 ||
    invalidDates.length > 0 ||
    cashReconciliation.status !== 'verified_complete' ||
    completeDays.some((day) => day.decision !== 'continue_monitoring')
  ) {
    guardrail = {
      decision: 'reconcile_required',
      recommended_action: 'reconcile',
      reasons: [...reasons].sort(),
      verified_cash_total_minor: null,
      cash_cap_minor: plan.cash_cap_minor,
    };
  } else {
    guardrail = {
      decision: 'continue_monitoring',
      recommended_action: 'continue_monitoring',
      reasons: [],
      verified_cash_total_minor: cashReconciliation.verified_total_minor,
      cash_cap_minor: plan.cash_cap_minor,
    };
  }

  const body = {
    schema_version: 1,
    plan_id: plan.plan_id,
    plan_sha256: planCheck.plan_sha256,
    advertiser_id: plan.advertiser_id,
    shop_id: plan.shop_id,
    campaign_id: campaignId,
    period_start: periodStart,
    period_end: periodEnd,
    timezone: SG_ADS_BINDING.timezone,
    currency: 'USD',
    cash_cap_minor: plan.cash_cap_minor,
    coverage: {
      days_expected: weeklyExpectedDays,
      days_present: completeDays.length,
      missing_dates: missingDates,
      conflicted_dates: conflictedDates,
      invalid_dates: invalidDates,
    },
    daily_reports: days,
    official_metrics: {
      complete_days: officialCompleteDays,
      totals:
        officialTotals === null
          ? null
          : structuredClone(officialTotals),
      reported_roi:
        officialCompleteDays === weeklyExpectedDays
          ? {
              aggregation: 'not_performed',
              daily_values: completeDays.map((day) => ({
                business_date: day.business_date,
                reported_roi: day.official_metrics.reported_roi ?? null,
              })),
            }
          : null,
    },
    cash_reconciliation: cashReconciliation,
    gaps: [...gaps].sort(),
    guardrail,
  };
  const weeklyReportSha256 = sha256Canonical(body);
  return {
    weekly_report_id: `weekly_${weeklyReportSha256.slice(0, 32)}`,
    weekly_report_sha256: weeklyReportSha256,
    ...body,
  };
}

function evaluateControlPolicy(action) {
  if (action === 'prepare_stop') {
    return {
      approval_is_write_authorization: false,
      materialization_supported_after_approval: true,
      planned_official_tool: 'campaign_gmv_max_status_update',
      planned_operation_status: 'STATUS_DISABLE',
      policy_blockers: [],
    };
  }
  if (action === 'hold') {
    return {
      approval_is_write_authorization: false,
      materialization_supported_after_approval: false,
      planned_official_tool: null,
      planned_operation_status: null,
      policy_blockers: [],
    };
  }
  if (
    ['decrease_budget', 'increase_budget', 'set_target_roas'].includes(
      action,
    )
  ) {
    return {
      approval_is_write_authorization: false,
      materialization_supported_after_approval: true,
      planned_official_tool: 'campaign_gmv_max_update',
      planned_operation_status: 'STATUS_DELIVERY_OK',
      policy_blockers: [],
    };
  }
  return {
    approval_is_write_authorization: false,
    materialization_supported_after_approval: false,
    planned_official_tool: null,
    planned_operation_status: null,
    policy_blockers: ['unsupported_control_action'],
  };
}

export function validateControlRequest(request) {
  assertPlainObject(request, 'control request');
  rejectLegacyCurrency(request, 'control request');
  if (request.schema_version !== 1) {
    throw new Error('control request.schema_version must be 1');
  }
  assertNonEmptyString(request.control_request_id, 'control request.control_request_id');
  assertNonEmptyString(request.plan_id, 'control request.plan_id');
  assertNonEmptyString(request.campaign_id, 'control request.campaign_id');
  if (request.campaign_id === 'ACCOUNT') {
    throw new Error('control request requires an exact campaign binding');
  }
  assertNonEmptyString(request.weekly_report_id, 'control request.weekly_report_id');
  if (!controlActions.has(request.action)) {
    throw new Error(`control request.action is not allowlisted: ${request.action}`);
  }
  assertPlainObject(request.parameters, 'control request.parameters');
  const parameterKeys = Object.keys(request.parameters).sort();
  if (
    ['hold', 'prepare_stop'].includes(request.action) &&
    parameterKeys.length > 0
  ) {
    throw new Error(`${request.action} control request must not carry parameters`);
  }
  if (['decrease_budget', 'increase_budget'].includes(request.action)) {
    if (
      parameterKeys.length !== 1 ||
      parameterKeys[0] !== 'daily_budget_minor'
    ) {
      throw new Error(
        `${request.action} requires only parameters.daily_budget_minor`,
      );
    }
    const proposed = request.parameters.daily_budget_minor;
    if (
      !Number.isSafeInteger(proposed) ||
      proposed <= 0
    ) {
      throw new Error(
        'daily_budget_minor must be a positive safe integer in USD cents',
      );
    }
  }
  if (request.action === 'set_target_roas') {
    if (parameterKeys.length !== 1 || parameterKeys[0] !== 'roas_bid') {
      throw new Error(
        'set_target_roas requires only parameters.roas_bid',
      );
    }
    const proposed = request.parameters.roas_bid;
    if (
      typeof proposed !== 'number' ||
      !Number.isFinite(proposed) ||
      proposed <= 0 ||
      proposed > 100
    ) {
      throw new Error(
        'roas_bid must be a finite number greater than 0 and at most 100',
      );
    }
  }
  assertNonEmptyString(request.requested_by, 'control request.requested_by');
  assertIsoTimestamp(request.requested_at, 'control request.requested_at');
  assertPlainObject(
    request.policy_evaluation,
    'control request.policy_evaluation',
  );
  if (
    canonicalJson(request.policy_evaluation) !==
    canonicalJson(evaluateControlPolicy(request.action))
  ) {
    throw new Error(
      'control request.policy_evaluation does not match the current policy',
    );
  }
  if (
    request.policy_evaluation.approval_is_write_authorization !== false
  ) {
    throw new Error('control request cannot be a direct write authorization');
  }
  const {
    control_request_id: requestId,
    control_request_sha256: requestSha256,
    ...body
  } = request;
  const computedSha256 = sha256Canonical(body);
  if (requestSha256 !== computedSha256) {
    throw new Error('control request SHA-256 does not match its content');
  }
  if (requestId !== `control_${computedSha256.slice(0, 32)}`) {
    throw new Error('control request_id does not match its content');
  }
  return {
    valid: true,
    control_request_sha256: computedSha256,
  };
}

export function createControlRequest({
  plan,
  campaignId,
  weeklyReport,
  action,
  parameters = {},
  rationale,
  requestedBy,
  requestedAt = new Date().toISOString(),
}) {
  const planCheck = validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('control request requires a GMV Max create plan');
  }
  const weeklyCheck = validateWeeklyReport(weeklyReport);
  if (
    weeklyReport.plan_id !== plan.plan_id ||
    weeklyReport.plan_sha256 !== planCheck.plan_sha256 ||
    weeklyReport.campaign_id !== campaignId
  ) {
    throw new Error('weekly report does not bind the control request plan and campaign');
  }
  if (!controlActions.has(action)) {
    throw new Error(`control request.action is not allowlisted: ${action}`);
  }
  assertPlainObject(parameters, 'control request.parameters');
  assertNonEmptyString(rationale, 'control request.rationale');
  assertNonEmptyString(requestedBy, 'control request.requestedBy');
  assertIsoTimestamp(requestedAt, 'control request.requestedAt');

  const parameterKeys = Object.keys(parameters).sort();
  if (['hold', 'prepare_stop'].includes(action) && parameterKeys.length > 0) {
    throw new Error(`${action} control request must not carry parameters`);
  }
  if (
    action === 'prepare_stop' &&
    weeklyReport.guardrail?.decision !== 'stop_required'
  ) {
    throw new Error(
      'prepare_stop requires a weekly report whose guardrail decision is stop_required',
    );
  }
  if (['decrease_budget', 'increase_budget'].includes(action)) {
    if (
      parameterKeys.length !== 1 ||
      parameterKeys[0] !== 'daily_budget_minor'
    ) {
      throw new Error(`${action} requires only parameters.daily_budget_minor`);
    }
    const proposed = parameters.daily_budget_minor;
    const current = Math.round(plan.parameters.budget * 100);
    if (
      !Number.isSafeInteger(proposed) ||
      proposed <= 0 ||
      proposed > plan.cash_cap_minor
    ) {
      throw new Error(
        'daily_budget_minor must be a positive integer within the plan cash cap',
      );
    }
    if (action === 'decrease_budget' && proposed >= current) {
      throw new Error('decrease_budget must be lower than the current daily budget');
    }
    if (action === 'increase_budget' && proposed <= current) {
      throw new Error('increase_budget must be higher than the current daily budget');
    }
  }
  if (action === 'set_target_roas') {
    if (
      parameterKeys.length !== 1 ||
      parameterKeys[0] !== 'roas_bid'
    ) {
      throw new Error('set_target_roas requires only parameters.roas_bid');
    }
    const proposed = parameters.roas_bid;
    if (
      typeof proposed !== 'number' ||
      !Number.isFinite(proposed) ||
      proposed <= 0 ||
      proposed > 100
    ) {
      throw new Error('roas_bid must be a finite number greater than 0 and at most 100');
    }
    if (Math.abs(Number(plan.parameters.roas_bid) - proposed) <= 1e-9) {
      throw new Error('set_target_roas must change the current ROAS target');
    }
  }

  const body = {
    schema_version: 1,
    plan_id: plan.plan_id,
    plan_sha256: planCheck.plan_sha256,
    advertiser_id: plan.advertiser_id,
    shop_id: plan.shop_id,
    campaign_id: campaignId,
    weekly_report_id: weeklyReport.weekly_report_id,
    weekly_report_sha256: weeklyCheck.weekly_report_sha256,
    period_start: weeklyReport.period_start,
    period_end: weeklyReport.period_end,
    currency: 'USD',
    cash_cap_minor: plan.cash_cap_minor,
    action,
    parameters: structuredClone(parameters),
    rationale: rationale.trim(),
    evidence_summary: {
      weekly_decision: weeklyReport.guardrail.decision,
      days_present: weeklyReport.coverage.days_present,
      days_expected: weeklyReport.coverage.days_expected,
      verified_cash_total_minor:
        weeklyReport.cash_reconciliation.verified_total_minor,
      official_metrics_totals:
        structuredClone(weeklyReport.official_metrics.totals),
      gaps: structuredClone(weeklyReport.gaps),
    },
    policy_evaluation: evaluateControlPolicy(action),
    requested_by: requestedBy.trim(),
    requested_at: new Date(requestedAt).toISOString(),
  };
  const requestSha256 = sha256Canonical(body);
  return {
    control_request_id: `control_${requestSha256.slice(0, 32)}`,
    control_request_sha256: requestSha256,
    ...body,
  };
}

export function createControlReview(request, input) {
  const requestCheck = validateControlRequest(request);
  assertPlainObject(input, 'control review input');
  assertNonEmptyString(input.review_id, 'control review.review_id');
  assertNonEmptyString(input.reviewed_by, 'control review.reviewed_by');
  assertIsoTimestamp(input.reviewed_at, 'control review.reviewed_at');
  if (!['approve', 'reject'].includes(input.decision)) {
    throw new Error('control review.decision must be approve or reject');
  }
  assertNonEmptyString(input.note, 'control review.note');
  if (Date.parse(input.reviewed_at) < Date.parse(request.requested_at)) {
    throw new Error('control review cannot predate the request');
  }
  const body = {
    schema_version: 1,
    review_id: input.review_id,
    control_request_id: request.control_request_id,
    control_request_sha256: requestCheck.control_request_sha256,
    action: request.action,
    decision: input.decision,
    reviewed_by: input.reviewed_by.trim(),
    reviewed_at: new Date(input.reviewed_at).toISOString(),
    note: input.note.trim(),
    approval_is_write_authorization: false,
  };
  return {
    ...body,
    review_sha256: sha256Canonical(body),
  };
}

export function validateControlReview(request, review) {
  const requestCheck = validateControlRequest(request);
  assertPlainObject(review, 'control review');
  const { review_sha256: reviewSha256, ...body } = review;
  if (sha256Canonical(body) !== reviewSha256) {
    throw new Error('control review SHA-256 does not match its content');
  }
  if (
    review.control_request_id !== request.control_request_id ||
    review.control_request_sha256 !== requestCheck.control_request_sha256 ||
    review.action !== request.action
  ) {
    throw new Error('control review does not bind the exact control request');
  }
  if (review.approval_is_write_authorization !== false) {
    throw new Error('control review cannot directly authorize an external write');
  }
  return {
    valid: true,
    review_sha256: reviewSha256,
  };
}
