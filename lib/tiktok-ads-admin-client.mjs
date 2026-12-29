import crypto from 'node:crypto';
import {
  decodeMcpTikTokToolResult,
  withTikTokAdsWriteMcp,
} from './tiktok-ads-mcp-client.mjs';

const MAX_INT64 = 9_223_372_036_854_775_807n;

export const officialGmvMaxAdminTools = Object.freeze({
  gmv_max_create: 'campaign_gmv_max_create',
  gmv_max_stop: 'campaign_gmv_max_status_update',
  gmv_max_enable: 'campaign_gmv_max_status_update',
  gmv_max_delete: 'campaign_gmv_max_status_update',
  gmv_max_update: 'campaign_gmv_max_update',
  gmv_max_creative_boost_create: 'campaign_gmv_max_session_create',
  gmv_max_creative_boost_update: 'campaign_gmv_max_session_update',
  gmv_max_creative_boost_delete: 'campaign_gmv_max_session_delete',
  gmv_max_max_delivery_create: 'campaign_gmv_max_session_create',
  gmv_max_max_delivery_update: 'campaign_gmv_max_session_update',
  gmv_max_max_delivery_delete: 'campaign_gmv_max_session_delete',
});

const createParameterKeys = new Set([
  'store_id',
  'store_authorized_bc_id',
  'shopping_ads_type',
  'optimization_goal',
  'deep_bid_type',
  'budget',
  'schedule_type',
  'schedule_start_time',
  'campaign_name',
  'roas_bid',
  'auto_budget',
  'promotion_days',
  'product_specific_type',
  'product_video_specific_type',
  'item_group_ids',
  'item_list',
  'identity_list',
  'schedule_end_time',
  'affiliate_posts_enabled',
]);

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, field) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error(`${field} must be a plain object`);
  }
  return value;
}

function assertStringArray(value, field) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    throw new Error(`${field} must be a non-empty string array`);
  }
  return value;
}

function assertMoneyNumber(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive finite number`);
  }
  const minor = Math.round(value * 100);
  if (Math.abs(value * 100 - minor) > 1e-7) {
    throw new Error(`${field} supports at most two decimal places`);
  }
  return minor;
}

function assertRoasBid(value, field) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 100
  ) {
    throw new Error(`${field} must be greater than 0 and at most 100`);
  }
  const tenth = Math.round(value * 10);
  if (Math.abs(value * 10 - tenth) > 1e-7) {
    throw new Error(`${field} supports at most one decimal place`);
  }
}

function assertSessionBudget(value, field) {
  const minor = assertMoneyNumber(value, field);
  if (minor < 1000) {
    throw new Error(`${field} must be at least 10 USD`);
  }
}

function assertUtcDateTime(value, field) {
  assertNonEmptyString(value, field);
  const match =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/.exec(
      value,
    );
  if (!match) {
    throw new Error(`${field} must use YYYY-MM-DD HH:MM:SS`);
  }
  const parts = match.slice(1).map(Number);
  const timestamp = Date.UTC(
    parts[0],
    parts[1] - 1,
    parts[2],
    parts[3],
    parts[4],
    parts[5],
  );
  const normalized = new Date(timestamp);
  if (
    normalized.getUTCFullYear() !== parts[0] ||
    normalized.getUTCMonth() + 1 !== parts[1] ||
    normalized.getUTCDate() !== parts[2] ||
    normalized.getUTCHours() !== parts[3] ||
    normalized.getUTCMinutes() !== parts[4] ||
    normalized.getUTCSeconds() !== parts[5]
  ) {
    throw new Error(`${field} must be a valid UTC timestamp`);
  }
  return timestamp;
}

function assertCreativeProductList(value, field) {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error(`${field} must contain exactly one product`);
  }
  assertPlainObject(value[0], `${field}[0]`);
  const keys = Object.keys(value[0]);
  if (keys.length !== 1 || keys[0] !== 'spu_id') {
    throw new Error(`${field}[0] supports only spu_id`);
  }
  assertNonEmptyString(value[0].spu_id, `${field}[0].spu_id`);
}

function validateSessionSchedule(parameters, { bidType, create }) {
  if (
    parameters.schedule_type !== undefined &&
    !['SCHEDULE_FROM_NOW', 'SCHEDULE_START_END'].includes(
      parameters.schedule_type,
    )
  ) {
    throw new Error(
      'parameters.schedule_type must be SCHEDULE_FROM_NOW or SCHEDULE_START_END',
    );
  }
  if (bidType === 'CREATIVE_NO_BID' && parameters.schedule_start_time !== undefined) {
    throw new Error('Creative Boost does not support schedule_start_time');
  }
  if (
    parameters.schedule_start_time !== undefined
  ) {
    assertUtcDateTime(
      parameters.schedule_start_time,
      'parameters.schedule_start_time',
    );
  }
  if (parameters.schedule_end_time !== undefined) {
    assertUtcDateTime(
      parameters.schedule_end_time,
      'parameters.schedule_end_time',
    );
  }
  if (parameters.schedule_type === 'SCHEDULE_FROM_NOW') {
    if (
      parameters.schedule_start_time !== undefined ||
      parameters.schedule_end_time !== undefined
    ) {
      throw new Error(
        'schedule_start_time and schedule_end_time are not supported with SCHEDULE_FROM_NOW',
      );
    }
    return;
  }
  if (parameters.schedule_type === 'SCHEDULE_START_END') {
    if (create && parameters.schedule_end_time === undefined) {
      throw new Error(
        'parameters.schedule_end_time is required with SCHEDULE_START_END',
      );
    }
    return;
  }
  if (
    parameters.schedule_start_time !== undefined ||
    parameters.schedule_end_time !== undefined
  ) {
    if (!create) {
      throw new Error(
        'schedule_start_time and schedule_end_time require parameters.schedule_type',
      );
    }
  }
  if (create) {
    if (bidType === 'CREATIVE_NO_BID') {
      throw new Error(
        'Creative Boost create parameters.schedule_type is required',
      );
    }
    if (
      parameters.schedule_start_time !== undefined ||
      parameters.schedule_end_time !== undefined
    ) {
      throw new Error(
        'schedule_start_time and schedule_end_time require parameters.schedule_type',
      );
    }
  }
}

export function normalizeGmvMaxRequestId(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) {
    throw new Error('request_id must be a positive base-10 integer string');
  }
  const parsed = BigInt(value);
  if (parsed > MAX_INT64) {
    throw new Error('request_id exceeds signed 64-bit integer range');
  }
  return value;
}

export function generateGmvMaxRequestId() {
  const bytes = crypto.randomBytes(8);
  let value = bytes.readBigUInt64BE(0) & MAX_INT64;
  if (value === 0n) {
    value = 1n;
  }
  return value.toString(10);
}

function validateCreateParameters(parameters) {
  assertPlainObject(parameters, 'plan.parameters');
  const unknown = Object.keys(parameters).filter(
    (key) => !createParameterKeys.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `GMV Max create parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }

  assertNonEmptyString(parameters.store_id, 'parameters.store_id');
  assertNonEmptyString(
    parameters.store_authorized_bc_id,
    'parameters.store_authorized_bc_id',
  );
  if (!['PRODUCT', 'LIVE'].includes(parameters.shopping_ads_type)) {
    throw new Error('parameters.shopping_ads_type must be PRODUCT or LIVE');
  }
  if (parameters.optimization_goal !== 'VALUE') {
    throw new Error('parameters.optimization_goal must be VALUE');
  }
  if (parameters.deep_bid_type !== 'VO_MIN_ROAS') {
    throw new Error('parameters.deep_bid_type must be VO_MIN_ROAS');
  }
  assertMoneyNumber(parameters.budget, 'parameters.budget');
  assertRoasBid(parameters.roas_bid, 'parameters.roas_bid');
  assertNonEmptyString(parameters.campaign_name, 'parameters.campaign_name');
  assertNonEmptyString(
    parameters.schedule_start_time,
    'parameters.schedule_start_time',
  );
  if (!['SCHEDULE_FROM_NOW', 'SCHEDULE_START_END'].includes(parameters.schedule_type)) {
    throw new Error(
      'parameters.schedule_type must be SCHEDULE_FROM_NOW or SCHEDULE_START_END',
    );
  }
  if (
    parameters.schedule_type === 'SCHEDULE_START_END' &&
    !assertNonEmptyString(
      parameters.schedule_end_time,
      'parameters.schedule_end_time',
    )
  ) {
    throw new Error('parameters.schedule_end_time is required');
  }
  if (parameters.schedule_type === 'SCHEDULE_FROM_NOW' && parameters.schedule_end_time) {
    throw new Error(
      'parameters.schedule_end_time is not supported with SCHEDULE_FROM_NOW',
    );
  }

  assertPlainObject(parameters.auto_budget, 'parameters.auto_budget');
  if (parameters.auto_budget.auto_budget_enabled !== false) {
    throw new Error('parameters.auto_budget.auto_budget_enabled must be false');
  }
  assertPlainObject(parameters.promotion_days, 'parameters.promotion_days');
  if (parameters.promotion_days.is_enabled !== false) {
    throw new Error('parameters.promotion_days.is_enabled must be false');
  }

  if (parameters.shopping_ads_type === 'PRODUCT') {
    assertNonEmptyString(
      parameters.product_specific_type,
      'parameters.product_specific_type',
    );
    assertNonEmptyString(
      parameters.product_video_specific_type,
      'parameters.product_video_specific_type',
    );
    if (
      !Array.isArray(parameters.item_group_ids) &&
      !Array.isArray(parameters.item_list)
    ) {
      throw new Error(
        'PRODUCT GMV Max requires item_group_ids or item_list',
      );
    }
    if (Array.isArray(parameters.item_group_ids)) {
      assertStringArray(parameters.item_group_ids, 'parameters.item_group_ids');
    }
    if (Array.isArray(parameters.item_list) && parameters.item_list.length === 0) {
      throw new Error('parameters.item_list must not be empty');
    }
  }
}

function validateStopParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  if (plan.parameters && Object.keys(plan.parameters).length > 0) {
    throw new Error('GMV Max lifecycle plan must not contain write parameters');
  }
}

function validateEnableParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const keys = Object.keys(plan.parameters).sort();
  if (keys.join(',') !== 'expected_current_budget') {
    throw new Error(
      'GMV Max enable parameters must contain only expected_current_budget',
    );
  }
  assertMoneyNumber(
    plan.parameters.expected_current_budget,
    'parameters.expected_current_budget',
  );
}

function validateDeleteParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const keys = Object.keys(plan.parameters).sort();
  if (
    keys.join(',') !== 'confirmation'
    || plan.parameters.confirmation !== 'DELETE'
  ) {
    throw new Error(
      'GMV Max delete parameters must contain confirmation=DELETE',
    );
  }
}

function validateUpdateParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const allowed = new Set([
    'budget',
    'roas_bid',
    'expected_current_budget',
  ]);
  const unknown = Object.keys(plan.parameters).filter(
    (key) => !allowed.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `GMV Max update parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }
  if (
    plan.parameters.budget === undefined &&
    plan.parameters.roas_bid === undefined
  ) {
    throw new Error('GMV Max update requires budget or roas_bid');
  }
  if (plan.parameters.budget !== undefined) {
    assertMoneyNumber(plan.parameters.budget, 'parameters.budget');
  }
  if (plan.parameters.roas_bid !== undefined) {
    assertRoasBid(plan.parameters.roas_bid, 'parameters.roas_bid');
  }
  if (plan.parameters.expected_current_budget !== undefined) {
    assertMoneyNumber(
      plan.parameters.expected_current_budget,
      'parameters.expected_current_budget',
    );
    if (plan.parameters.budget === undefined) {
      throw new Error('expected_current_budget requires a target budget');
    }
    if (
      Math.round(plan.parameters.budget * 100) ===
      Math.round(plan.parameters.expected_current_budget * 100)
    ) {
      throw new Error(
        'plan.parameters.budget must differ from expected_current_budget',
      );
    }
  }
}

function validateCreativeBoostCreateParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const allowed = new Set([
    'bid_type',
    'product_list',
    'item_id',
    'budget',
    'schedule_type',
    'schedule_end_time',
  ]);
  const unknown = Object.keys(plan.parameters).filter(
    (key) => !allowed.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Creative Boost create parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }
  if (plan.parameters.bid_type !== 'CREATIVE_NO_BID') {
    throw new Error(
      'Creative Boost create parameters.bid_type must be CREATIVE_NO_BID',
    );
  }
  assertCreativeProductList(
    plan.parameters.product_list,
    'parameters.product_list',
  );
  assertNonEmptyString(plan.parameters.item_id, 'parameters.item_id');
  assertSessionBudget(plan.parameters.budget, 'parameters.budget');
  if (plan.parameters.schedule_type === undefined) {
    throw new Error(
      'Creative Boost create parameters.schedule_type is required',
    );
  }
  validateSessionSchedule(plan.parameters, {
    bidType: 'CREATIVE_NO_BID',
    create: true,
  });
}

function validateCreativeBoostUpdateParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const allowed = new Set([
    'session_id',
    'budget',
    'schedule_type',
    'schedule_end_time',
  ]);
  const unknown = Object.keys(plan.parameters).filter(
    (key) => !allowed.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Creative Boost update parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }
  assertNonEmptyString(plan.parameters.session_id, 'parameters.session_id');
  if (
    plan.parameters.budget === undefined &&
    plan.parameters.schedule_type === undefined
  ) {
    throw new Error(
      'Creative Boost update requires budget or schedule_type',
    );
  }
  if (plan.parameters.budget !== undefined) {
    assertSessionBudget(plan.parameters.budget, 'parameters.budget');
  }
  if (plan.parameters.schedule_type !== undefined) {
    validateSessionSchedule(plan.parameters, {
      bidType: 'CREATIVE_NO_BID',
      create: false,
    });
  } else if (plan.parameters.schedule_end_time !== undefined) {
    throw new Error(
      'parameters.schedule_end_time requires parameters.schedule_type',
    );
  }
}

function validateMaxDeliveryCreateParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const allowed = new Set([
    'bid_type',
    'product_list',
    'budget',
    'schedule_type',
    'schedule_start_time',
    'schedule_end_time',
  ]);
  const unknown = Object.keys(plan.parameters).filter(
    (key) => !allowed.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Max Delivery create parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }
  if (plan.parameters.bid_type !== 'NO_BID') {
    throw new Error(
      'Max Delivery create parameters.bid_type must be NO_BID',
    );
  }
  assertCreativeProductList(
    plan.parameters.product_list,
    'parameters.product_list',
  );
  assertSessionBudget(plan.parameters.budget, 'parameters.budget');
  if (
    plan.parameters.schedule_type !== 'SCHEDULE_START_END'
    || plan.parameters.schedule_start_time === undefined
    || plan.parameters.schedule_end_time === undefined
  ) {
    throw new Error(
      'Max Delivery create requires SCHEDULE_START_END with start and end time',
    );
  }
  validateSessionSchedule(plan.parameters, {
    bidType: 'NO_BID',
    create: true,
  });
}

function validateMaxDeliveryUpdateParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const allowed = new Set([
    'session_id',
    'budget',
    'schedule_type',
    'schedule_start_time',
    'schedule_end_time',
  ]);
  const unknown = Object.keys(plan.parameters).filter(
    (key) => !allowed.has(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Max Delivery update parameters contain unsupported fields: ${unknown.join(', ')}`,
    );
  }
  assertNonEmptyString(plan.parameters.session_id, 'parameters.session_id');
  if (
    plan.parameters.budget === undefined &&
    plan.parameters.schedule_type === undefined &&
    plan.parameters.schedule_start_time === undefined &&
    plan.parameters.schedule_end_time === undefined
  ) {
    throw new Error(
      'Max Delivery update requires budget or a schedule field',
    );
  }
  if (plan.parameters.budget !== undefined) {
    assertSessionBudget(plan.parameters.budget, 'parameters.budget');
  }
  validateSessionSchedule(plan.parameters, {
    bidType: 'NO_BID',
    create: false,
  });
}

function validateCreativeBoostDeleteParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const keys = Object.keys(plan.parameters).sort();
  if (keys.join(',') !== 'session_id') {
    throw new Error(
      'Creative Boost delete parameters must contain only session_id',
    );
  }
  assertNonEmptyString(plan.parameters.session_id, 'parameters.session_id');
}

function validateMaxDeliveryDeleteParameters(plan) {
  assertNonEmptyString(plan.target_campaign_id, 'plan.target_campaign_id');
  assertPlainObject(plan.parameters, 'plan.parameters');
  const keys = Object.keys(plan.parameters).sort();
  if (keys.join(',') !== 'session_id') {
    throw new Error(
      'Max Delivery delete parameters must contain only session_id',
    );
  }
  assertNonEmptyString(plan.parameters.session_id, 'parameters.session_id');
}

function creativeBoostSessionPayload(parameters, { update = false } = {}) {
  const session = {};
  if (!update) {
    session.bid_type = parameters.bid_type;
    session.product_list = structuredClone(parameters.product_list);
    session.item_id = parameters.item_id;
  }
  if (parameters.budget !== undefined) {
    session.budget = parameters.budget;
  }
  if (parameters.schedule_type !== undefined) {
    session.schedule_type = parameters.schedule_type;
  }
  if (parameters.schedule_end_time !== undefined) {
    session.schedule_end_time = parameters.schedule_end_time;
  }
  return session;
}

function maxDeliverySessionPayload(parameters, { update = false } = {}) {
  const session = {};
  if (!update) {
    session.bid_type = 'NO_BID';
    session.product_list = structuredClone(parameters.product_list);
  }
  if (parameters.budget !== undefined) {
    session.budget = parameters.budget;
  }
  if (parameters.schedule_type !== undefined) {
    session.schedule_type = parameters.schedule_type;
  }
  if (parameters.schedule_start_time !== undefined) {
    session.schedule_start_time = parameters.schedule_start_time;
  }
  if (parameters.schedule_end_time !== undefined) {
    session.schedule_end_time = parameters.schedule_end_time;
  }
  return session;
}

export function buildAdminInvocation(plan) {
  assertPlainObject(plan, 'plan');
  const toolName = officialGmvMaxAdminTools[plan.operation];
  if (!toolName) {
    throw new Error(`Unsupported GMV Max admin operation: ${plan.operation}`);
  }
  assertNonEmptyString(plan.advertiser_id, 'plan.advertiser_id');
  const requestId = normalizeGmvMaxRequestId(plan.request_id);

  if (plan.operation === 'gmv_max_create') {
    validateCreateParameters(plan.parameters);
    if (
      plan.parameters.store_id !== plan.store_id ||
      plan.parameters.store_authorized_bc_id !== plan.store_authorized_bc_id
    ) {
      throw new Error('GMV Max create parameters do not match approved shop binding');
    }
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        ...structuredClone(plan.parameters),
        advertiser_id: plan.advertiser_id,
        request_id: requestId,
      },
    };
  }

  if (plan.operation === 'gmv_max_stop') {
    validateStopParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        operation_status: 'DISABLE',
      },
    };
  }

  if (plan.operation === 'gmv_max_enable') {
    validateEnableParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        operation_status: 'ENABLE',
      },
    };
  }

  if (plan.operation === 'gmv_max_delete') {
    validateDeleteParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        operation_status: 'DELETE',
      },
    };
  }

  if (plan.operation === 'gmv_max_update') {
    validateUpdateParameters(plan);
    const parameters = {
      advertiser_id: plan.advertiser_id,
      campaign_id: plan.target_campaign_id,
    };
    if (plan.parameters.budget !== undefined) {
      parameters.budget = plan.parameters.budget;
    }
    if (plan.parameters.roas_bid !== undefined) {
      parameters.roas_bid = plan.parameters.roas_bid;
    }
    return { operation: plan.operation, toolName, parameters };
  }

  if (plan.operation === 'gmv_max_creative_boost_create') {
    validateCreativeBoostCreateParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        store_id: plan.store_id,
        session: creativeBoostSessionPayload(plan.parameters),
      },
    };
  }

  if (plan.operation === 'gmv_max_creative_boost_update') {
    validateCreativeBoostUpdateParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        store_id: plan.store_id,
        session_id: plan.parameters.session_id,
        session: creativeBoostSessionPayload(plan.parameters, { update: true }),
      },
    };
  }

  if (plan.operation === 'gmv_max_creative_boost_delete') {
    validateCreativeBoostDeleteParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        session_id: plan.parameters.session_id,
      },
    };
  }

  if (plan.operation === 'gmv_max_max_delivery_create') {
    validateMaxDeliveryCreateParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        store_id: plan.store_id,
        session: maxDeliverySessionPayload(plan.parameters),
      },
    };
  }

  if (plan.operation === 'gmv_max_max_delivery_update') {
    validateMaxDeliveryUpdateParameters(plan);
    return {
      operation: plan.operation,
      toolName,
      parameters: {
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
        store_id: plan.store_id,
        session_id: plan.parameters.session_id,
        session: maxDeliverySessionPayload(plan.parameters, { update: true }),
      },
    };
  }

  validateMaxDeliveryDeleteParameters(plan);
  return {
    operation: plan.operation,
    toolName,
    parameters: {
      advertiser_id: plan.advertiser_id,
      session_id: plan.parameters.session_id,
    },
  };
}

export const blockedTikTokAdsAdminClient = Object.freeze({
  mode: 'blocked',
  async execute() {
    throw new Error(
      'Live TikTok Ads writes are blocked until a separately approved execution gate is enabled',
    );
  },
});

function assertValidAdminInvocation(invocation) {
  if (
    !invocation ||
    typeof invocation.operation !== 'string' ||
    typeof invocation.toolName !== 'string'
  ) {
    throw new Error('Admin invocation is invalid');
  }
  if (Object.keys(invocation).sort().join(',') !== 'operation,parameters,toolName') {
    throw new Error('Admin invocation contains unsupported top-level fields');
  }
  const expectedTool = officialGmvMaxAdminTools[invocation.operation];
  if (!expectedTool) {
    throw new Error(`Admin operation is not allowlisted: ${invocation.operation}`);
  }
  if (expectedTool !== invocation.toolName) {
    throw new Error(`Admin tool is not allowlisted: ${invocation.toolName}`);
  }
  const parameters = assertPlainObject(
    invocation.parameters,
    'invocation.parameters',
  );
  if (invocation.operation === 'gmv_max_create') {
    const allowed = new Set([...createParameterKeys, 'advertiser_id', 'request_id']);
    const unknown = Object.keys(parameters).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `GMV Max create invocation contains unsupported fields: ${unknown.join(', ')}`,
      );
    }
    const { advertiser_id, request_id, ...createParameters } = parameters;
    assertNonEmptyString(advertiser_id, 'invocation.parameters.advertiser_id');
    normalizeGmvMaxRequestId(request_id);
    validateCreateParameters(createParameters);
    return;
  }
  if (
    invocation.operation === 'gmv_max_creative_boost_create' ||
    invocation.operation === 'gmv_max_max_delivery_create'
  ) {
    const keys = Object.keys(parameters).sort();
    if (
      keys.join(',') !== 'advertiser_id,campaign_id,session,store_id' ||
      typeof parameters.advertiser_id !== 'string' ||
      typeof parameters.campaign_id !== 'string' ||
      typeof parameters.store_id !== 'string'
    ) {
      throw new Error(
        'GMV Max session create invocation contains unsupported fields',
      );
    }
    const session = assertPlainObject(
      parameters.session,
      'invocation.parameters.session',
    );
    const planLike = { target_campaign_id: parameters.campaign_id, parameters: session };
    if (invocation.operation === 'gmv_max_creative_boost_create') {
      validateCreativeBoostCreateParameters(planLike);
    } else {
      validateMaxDeliveryCreateParameters(planLike);
    }
    return;
  }
  if (
    invocation.operation === 'gmv_max_creative_boost_update' ||
    invocation.operation === 'gmv_max_max_delivery_update'
  ) {
    const keys = Object.keys(parameters).sort();
    if (
      keys.join(',') !==
      'advertiser_id,campaign_id,session,session_id,store_id'
    ) {
      throw new Error(
        'GMV Max session update invocation contains unsupported fields',
      );
    }
    const session = assertPlainObject(
      parameters.session,
      'invocation.parameters.session',
    );
    const planLike = {
      target_campaign_id: parameters.campaign_id,
      parameters: {
        ...session,
        session_id: parameters.session_id,
      },
    };
    if (invocation.operation === 'gmv_max_creative_boost_update') {
      validateCreativeBoostUpdateParameters(planLike);
    } else {
      validateMaxDeliveryUpdateParameters(planLike);
    }
    return;
  }
  if (
    invocation.operation === 'gmv_max_creative_boost_delete' ||
    invocation.operation === 'gmv_max_max_delivery_delete'
  ) {
    const keys = Object.keys(parameters).sort();
    if (
      keys.join(',') !== 'advertiser_id,session_id' ||
      typeof parameters.advertiser_id !== 'string' ||
      typeof parameters.session_id !== 'string'
    ) {
      throw new Error(
        'GMV Max session delete invocation contains unsupported fields',
      );
    }
    return;
  }
  assertNonEmptyString(parameters.advertiser_id, 'invocation.parameters.advertiser_id');
  assertNonEmptyString(parameters.campaign_id, 'invocation.parameters.campaign_id');
  if (
    [
      'gmv_max_stop',
      'gmv_max_enable',
      'gmv_max_delete',
    ].includes(invocation.operation)
  ) {
    const keys = Object.keys(parameters).sort();
    const expectedStatus = {
      gmv_max_stop: 'DISABLE',
      gmv_max_enable: 'ENABLE',
      gmv_max_delete: 'DELETE',
    }[invocation.operation];
    if (
      keys.join(',') !== 'advertiser_id,campaign_id,operation_status' ||
      parameters.operation_status !== expectedStatus
    ) {
      throw new Error(
        `GMV Max ${invocation.operation} must send exactly ${expectedStatus}`,
      );
    }
    return;
  }
  if (invocation.operation !== 'gmv_max_update') {
    throw new Error(`Unsupported GMV Max admin operation: ${invocation.operation}`);
  }
  const allowed = new Set(['advertiser_id', 'campaign_id', 'budget', 'roas_bid']);
  const unknown = Object.keys(parameters).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `GMV Max update invocation contains unsupported fields: ${unknown.join(', ')}`,
    );
  }
  if (parameters.budget === undefined && parameters.roas_bid === undefined) {
    throw new Error('GMV Max update invocation requires budget or roas_bid');
  }
  if (parameters.budget !== undefined) {
    assertMoneyNumber(parameters.budget, 'invocation.parameters.budget');
  }
  if (parameters.roas_bid !== undefined) {
    assertRoasBid(parameters.roas_bid, 'invocation.parameters.roas_bid');
  }
}

export function createOfficialTikTokAdsAdminClient() {
  return Object.freeze({
    mode: 'live',
    async execute(invocation, context) {
      assertValidAdminInvocation(invocation);
      const result = await withTikTokAdsWriteMcp((client) =>
        client.callTool(invocation.toolName, structuredClone(invocation.parameters)),
      );
      return decodeMcpTikTokToolResult(result);
    },
  });
}

export function createMockTikTokAdsAdminClient(handler) {
  if (typeof handler !== 'function') {
    throw new Error('Mock admin client requires an async handler');
  }
  return Object.freeze({
    mode: 'mock',
    async execute(invocation, context) {
      assertValidAdminInvocation(invocation);
      return handler(structuredClone(invocation), structuredClone(context));
    },
  });
}
