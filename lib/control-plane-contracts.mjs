import { sha256Json } from './domain-crypto.mjs';

const PLATFORM_ID = /^\d{1,30}$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SHOP_CIPHER = /^[A-Za-z0-9._~-]{8,500}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,6}$/;
const CREDENTIAL_KEY =
  /^(?:token|secret|password|cookie|authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret)$/i;

export const REGISTERED_TOOL_NAMES = Object.freeze([
  'tiktok.customer_service.reply',
  'tiktok.customer_service.mark_read',
  'boostware.order.cancel',
  'boostware.shipment_package.update_delivery_status',
  'boostware.return.update_tracking',
]);

export const DELIVERY_STATUSES = Object.freeze([
  'Confirmed',
  'Ready For Pickup',
  'In Transit',
  'Out For Delivery',
  'Delivered',
  'Attempted Delivery',
  'Lost',
  'Damaged',
  'Cancelled',
]);

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, required, optional, label) {
  if (!plainObject(value)) throw new Error(`${label} must be an object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} field forbidden: ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new Error(`${label} field missing: ${key}`);
    }
  }
}

function text(value, label, {
  minimum = 1,
  maximum = 200,
  trim = false,
  allowWhitespace = false,
} = {}) {
  if (typeof value !== 'string') throw new Error(`${label} invalid`);
  const normalized = trim ? value.trim() : value;
  if (
    normalized.length < minimum ||
    normalized.length > maximum ||
    normalized.includes('\u0000') ||
    (!allowWhitespace && /[\u0001-\u001f\u007f]/.test(normalized))
  ) {
    throw new Error(`${label} invalid`);
  }
  return normalized;
}

function platformId(value, label) {
  if (typeof value !== 'string' || !PLATFORM_ID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function entityId(value, label) {
  if (typeof value !== 'string' || !ENTITY_ID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function shopCipher(value) {
  if (typeof value !== 'string' || !SHOP_CIPHER.test(value)) {
    throw new Error('Plan shopCipher invalid');
  }
  return value;
}

function noCredentials(value, path = 'value') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => noCredentials(item, `${path}[${index}]`));
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) {
      throw new Error(`Credential field forbidden in ${path}.${key}`);
    }
    noCredentials(nested, `${path}.${key}`);
  }
}

export function validateToolName(value) {
  if (typeof value !== 'string' || !TOOL_NAME.test(value)) {
    throw new Error('Tool name invalid');
  }
  if (!REGISTERED_TOOL_NAMES.includes(value)) {
    throw new Error(`Tool not registered: ${value}`);
  }
  return value;
}

export function assertNoCredentialFields(value, label = 'payload') {
  noCredentials(value, label);
}

export function validateToolPlan(toolName, input) {
  validateToolName(toolName);
  let plan;

  if (toolName === 'tiktok.customer_service.reply') {
    exactKeys(input, [
      'shopId',
      'shopCipher',
      'conversationId',
      'text',
    ], [], 'TikTok reply plan');
    const content = text(input.text, 'Plan text', {
      minimum: 1,
      maximum: 2000,
      allowWhitespace: true,
    });
    const serialized = JSON.stringify({ content });
    if (serialized.length > 2000) {
      throw new Error('Serialized TEXT content exceeds 2000 characters');
    }
    plan = {
      shopId: platformId(input.shopId, 'Plan shopId'),
      shopCipher: shopCipher(input.shopCipher),
      conversationId: platformId(
        input.conversationId,
        'Plan conversationId',
      ),
      text: content,
    };
  } else if (toolName === 'tiktok.customer_service.mark_read') {
    exactKeys(input, [
      'shopId',
      'shopCipher',
      'conversationId',
    ], [], 'TikTok mark-read plan');
    plan = {
      shopId: platformId(input.shopId, 'Plan shopId'),
      shopCipher: shopCipher(input.shopCipher),
      conversationId: platformId(
        input.conversationId,
        'Plan conversationId',
      ),
    };
  } else if (toolName === 'boostware.order.cancel') {
    exactKeys(input, [
      'shopId',
      'wmsOrderId',
      'platformOrderId',
    ], ['remarks'], 'Boostware order-cancel plan');
    plan = {
      shopId: platformId(input.shopId, 'Plan shopId'),
      wmsOrderId: entityId(input.wmsOrderId, 'Plan wmsOrderId'),
      platformOrderId: platformId(
        input.platformOrderId,
        'Plan platformOrderId',
      ),
    };
    if (Object.hasOwn(input, 'remarks')) {
      plan.remarks = text(input.remarks, 'Plan remarks', {
        minimum: 0,
        maximum: 255,
        allowWhitespace: true,
      });
    }
  } else if (
    toolName === 'boostware.shipment_package.update_delivery_status'
  ) {
    exactKeys(input, [
      'shopId',
      'wmsOrderId',
      'platformOrderId',
      'wmsPackageId',
      'platformPackageId',
      'deliveryStatus',
    ], [], 'Boostware package-status plan');
    if (!DELIVERY_STATUSES.includes(input.deliveryStatus)) {
      throw new Error('Plan deliveryStatus invalid');
    }
    plan = {
      shopId: platformId(input.shopId, 'Plan shopId'),
      wmsOrderId: entityId(input.wmsOrderId, 'Plan wmsOrderId'),
      platformOrderId: platformId(
        input.platformOrderId,
        'Plan platformOrderId',
      ),
      wmsPackageId: entityId(input.wmsPackageId, 'Plan wmsPackageId'),
      platformPackageId: platformId(
        input.platformPackageId,
        'Plan platformPackageId',
      ),
      deliveryStatus: input.deliveryStatus,
    };
  } else if (toolName === 'boostware.return.update_tracking') {
    exactKeys(input, [
      'shopId',
      'wmsReturnId',
      'platformReturnId',
      'trackingNumber',
    ], [], 'Boostware return-tracking plan');
    const normalized = text(input.trackingNumber, 'Plan trackingNumber', {
      minimum: 3,
      maximum: 50,
      trim: true,
    });
    if (normalized.length < 3) {
      throw new Error('Plan trackingNumber invalid');
    }
    plan = {
      shopId: platformId(input.shopId, 'Plan shopId'),
      wmsReturnId: entityId(input.wmsReturnId, 'Plan wmsReturnId'),
      platformReturnId: platformId(
        input.platformReturnId,
        'Plan platformReturnId',
      ),
      trackingNumber: normalized,
    };
  } else {
    throw new Error('Tool plan policy missing');
  }
  noCredentials(plan, 'plan');
  return plan;
}

export function toolPlanSha256(toolName, plan) {
  return sha256Json({
    schemaVersion: 'tool-plan-hash.v1',
    toolName: validateToolName(toolName),
    plan: validateToolPlan(toolName, plan),
  });
}

export function mappingRequirements(toolName, plan) {
  validateToolPlan(toolName, plan);
  if (toolName === 'boostware.order.cancel') {
    return [{
      leftRecordType: 'outbound_order',
      leftRecordKey: plan.wmsOrderId,
      rightRecordType: 'order',
      rightRecordKey: plan.platformOrderId,
    }];
  }
  if (toolName === 'boostware.shipment_package.update_delivery_status') {
    return [
      {
        leftRecordType: 'outbound_order',
        leftRecordKey: plan.wmsOrderId,
        rightRecordType: 'order',
        rightRecordKey: plan.platformOrderId,
      },
      {
        leftRecordType: 'shipment_package',
        leftRecordKey: plan.wmsPackageId,
        rightRecordType: 'package',
        rightRecordKey: plan.platformPackageId,
      },
    ];
  }
  if (toolName === 'boostware.return.update_tracking') {
    return [{
      leftRecordType: 'return_order',
      leftRecordKey: plan.wmsReturnId,
      rightRecordType: 'return',
      rightRecordKey: plan.platformReturnId,
    }];
  }
  return [];
}

export function readbackReference(toolName, plan) {
  validateToolPlan(toolName, plan);
  if (toolName === 'tiktok.customer_service.reply') {
    return {
      kind: 'tiktok_customer_service_message',
      conversationId: plan.conversationId,
    };
  }
  if (toolName === 'tiktok.customer_service.mark_read') {
    return {
      kind: 'tiktok_customer_service_read_state',
      conversationId: plan.conversationId,
    };
  }
  if (toolName === 'boostware.order.cancel') {
    return { kind: 'boostware_order', orderId: plan.wmsOrderId };
  }
  if (toolName === 'boostware.shipment_package.update_delivery_status') {
    return { kind: 'boostware_order', orderId: plan.wmsOrderId };
  }
  return { kind: 'boostware_return', returnId: plan.wmsReturnId };
}

export function approvalSummary(toolName, plan, maxLength = 240) {
  validateToolPlan(toolName, plan);
  const identifierTail = (value) => `ending ${value.slice(-4)}`;
  let summary;
  if (toolName === 'tiktok.customer_service.reply') {
    summary = `TikTok reply · conversation ${identifierTail(plan.conversationId)} · ${plan.text.length} characters`;
  } else if (toolName === 'tiktok.customer_service.mark_read') {
    summary = `TikTok mark read · conversation ${identifierTail(plan.conversationId)}`;
  } else if (toolName === 'boostware.order.cancel') {
    summary = `Boostware cancel · order ${identifierTail(plan.wmsOrderId)} · TikTok ${identifierTail(plan.platformOrderId)}`;
  } else if (
    toolName === 'boostware.shipment_package.update_delivery_status'
  ) {
    summary = `Boostware package ${identifierTail(plan.wmsPackageId)} · ${plan.deliveryStatus}`;
  } else {
    summary = `Boostware return ${identifierTail(plan.wmsReturnId)} · tracking ${identifierTail(plan.trackingNumber)}`;
  }
  return summary.slice(0, maxLength);
}
