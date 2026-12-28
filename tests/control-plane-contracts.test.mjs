import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DELIVERY_STATUSES,
  REGISTERED_TOOL_NAMES,
  approvalSummary,
  assertNoCredentialFields,
  mappingRequirements,
  readbackReference,
  toolPlanSha256,
  validateToolName,
  validateToolPlan,
} from '../lib/control-plane-contracts.mjs';

const shopId = '8647084055408379024';

const plans = {
  'tiktok.customer_service.reply': {
    shopId,
    shopCipher: 'TEST-CIPHER-ONLY',
    conversationId: '987654321',
    text: 'Shipment is ready.',
  },
  'tiktok.customer_service.mark_read': {
    shopId,
    shopCipher: 'TEST-CIPHER-ONLY',
    conversationId: '987654321',
  },
  'boostware.order.cancel': {
    shopId,
    wmsOrderId: 'wms-order-1',
    platformOrderId: '5760000000000000001',
    remarks: 'customer request',
  },
  'boostware.shipment_package.update_delivery_status': {
    shopId,
    wmsOrderId: 'wms-order-1',
    platformOrderId: '5760000000000000001',
    wmsPackageId: 'wms-package-1',
    platformPackageId: '5760000000000000002',
    deliveryStatus: 'Out For Delivery',
  },
  'boostware.return.update_tracking': {
    shopId,
    wmsReturnId: 'wms-return-1',
    platformReturnId: '5760000000000000003',
    trackingNumber: 'TRACK-123',
  },
};

test('registry exposes only the five approved external-write tools', () => {
  assert.deepEqual([...REGISTERED_TOOL_NAMES], Object.keys(plans));
  for (const name of REGISTERED_TOOL_NAMES) {
    assert.equal(validateToolName(name), name);
  }
  for (const name of [
    'tiktok.ads.create',
    'tool.execute',
    'boostware.order.replace',
    'boostware.label.download',
    '../escape',
  ]) {
    assert.throws(() => validateToolName(name), /Tool name invalid|Tool not registered/);
  }
});

test('every registered tool has an exact normalized plan and stable hash', () => {
  for (const toolName of REGISTERED_TOOL_NAMES) {
    const plan = plans[toolName];
    assert.deepEqual(validateToolPlan(toolName, plan), plan);
    assert.match(toolPlanSha256(toolName, plan), /^[0-9a-f]{64}$/);
    assert.match(approvalSummary(toolName, plan), /^[\x20-\x7e·]+$/);
  }
});

test('plan cannot override tool identity or carry extra fields', () => {
  for (const toolName of REGISTERED_TOOL_NAMES) {
    assert.throws(
      () => validateToolPlan(toolName, {
        ...plans[toolName],
        toolName: 'tiktok.customer_service.mark_read',
      }),
      /field forbidden: toolName/,
    );
    assert.throws(
      () => validateToolPlan(toolName, {
        ...plans[toolName],
        unexpected: true,
      }),
      /field forbidden: unexpected/,
    );
  }
});

test('credential fields are rejected recursively before hashing', () => {
  assert.throws(
    () => assertNoCredentialFields({
      nested: { access_token: 'must-not-enter-contract' },
    }),
    /Credential field forbidden/,
  );
  assert.throws(
    () => validateToolPlan(
      'tiktok.customer_service.reply',
      { ...plans['tiktok.customer_service.reply'], apiKey: 'x' },
    ),
    /field forbidden: apiKey/,
  );
});

test('TikTok reply validates UTF-16 serialized TEXT limit', () => {
  const emojiText = '😀'.repeat(1000);
  assert.throws(
    () => validateToolPlan('tiktok.customer_service.reply', {
      ...plans['tiktok.customer_service.reply'],
      text: emojiText,
    }),
    /Serialized TEXT content exceeds 2000 characters/,
  );
  const maximum = 'a'.repeat(2000 - JSON.stringify({ content: '' }).length);
  assert.equal(
    validateToolPlan('tiktok.customer_service.reply', {
      ...plans['tiktok.customer_service.reply'],
      text: maximum,
    }).text,
    maximum,
  );
});

test('package status must use the frozen delivery vocabulary', () => {
  assert.ok(DELIVERY_STATUSES.includes('Delivered'));
  assert.throws(
    () => validateToolPlan(
      'boostware.shipment_package.update_delivery_status',
      {
        ...plans['boostware.shipment_package.update_delivery_status'],
        deliveryStatus: 'delivered',
      },
    ),
    /deliveryStatus invalid/,
  );
});

test('mapping requirements bind WMS IDs to exact TikTok IDs', () => {
  assert.deepEqual(mappingRequirements(
    'boostware.order.cancel',
    plans['boostware.order.cancel'],
  ), [{
    leftRecordType: 'outbound_order',
    leftRecordKey: 'wms-order-1',
    rightRecordType: 'order',
    rightRecordKey: '5760000000000000001',
  }]);
  assert.equal(mappingRequirements(
    'boostware.shipment_package.update_delivery_status',
    plans['boostware.shipment_package.update_delivery_status'],
  ).length, 2);
  assert.deepEqual(mappingRequirements(
    'boostware.return.update_tracking',
    plans['boostware.return.update_tracking'],
  ), [{
    leftRecordType: 'return_order',
    leftRecordKey: 'wms-return-1',
    rightRecordType: 'return',
    rightRecordKey: '5760000000000000003',
  }]);
  assert.deepEqual(
    mappingRequirements(
      'tiktok.customer_service.reply',
      plans['tiktok.customer_service.reply'],
    ),
    [],
  );
});

test('readback reference remains minimal and public-safe', () => {
  assert.deepEqual(readbackReference(
    'tiktok.customer_service.reply',
    plans['tiktok.customer_service.reply'],
  ), {
    kind: 'tiktok_customer_service_message',
    conversationId: '987654321',
  });
  assert.deepEqual(readbackReference(
    'boostware.shipment_package.update_delivery_status',
    plans['boostware.shipment_package.update_delivery_status'],
  ), {
    kind: 'boostware_order',
    orderId: 'wms-order-1',
  });
  assert.deepEqual(readbackReference(
    'boostware.return.update_tracking',
    plans['boostware.return.update_tracking'],
  ), {
    kind: 'boostware_return',
    returnId: 'wms-return-1',
  });
});
