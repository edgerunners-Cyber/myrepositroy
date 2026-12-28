import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  classifyVerifiedWebhookAction,
  computeBoostwareWebhookSignature,
  verifyBoostwareWebhookSignature,
  WmsWebhookService,
} from '../lib/wms/core/webhook-service.mjs';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const MERCHANT_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-webhook-secret';

function signedPayload(eventType, data) {
  const bytes = Buffer.from(
    JSON.stringify({
      requestId: REQUEST_ID,
      merchantId: MERCHANT_ID,
      eventType,
      timestamp: 1790929800,
      data,
    }),
    'utf8',
  );
  return {
    bytes,
    rawBytes: bytes,
    signature: computeBoostwareWebhookSignature(SECRET, bytes),
  };
}

function mockPool({
  deliveryRows = [],
  existingRows = [],
  packageRows = [],
} = {}) {
  const queries = [];
  let insertDeliveryCount = 0;
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('FROM wms.shipment_package_current_v1')) {
        return { rows: packageRows };
      }
      if (sql.includes('INSERT INTO wms.webhook_delivery')) {
        insertDeliveryCount += 1;
        if (existingRows.length > 0 && sql.includes('ON CONFLICT')) {
          return { rows: [] };
        }
        if (deliveryRows.length > 0) {
          return { rows: deliveryRows };
        }
        return {
          rows: [{
            delivery_id: `44444444-4444-4444-8444-44444444444${insertDeliveryCount}`,
            event_type: params[1] ?? 'unknown',
            processing_status: params[6] ?? 'rejected',
            response_status: params[5] ?? 401,
            error_code: params[7] ?? params[2] ?? null,
          }],
        };
      }
      if (sql.includes('FROM wms.webhook_delivery d')) {
        return { rows: existingRows };
      }
      if (sql.includes('INSERT INTO wms.webhook_action_queue')) {
        return { rows: [{ action_id: '1' }] };
      }
      throw new Error(`Unexpected SQL in mock: ${sql}`);
    },
    release: () => {},
  };
  return {
    queries,
    pool: {
      query: async (sql) => {
        queries.push({ sql, params: [] });
        if (sql.includes('FROM wms.source_account')) {
          return {
            rows: [{
              source_account_id: ACCOUNT_ID,
              external_tenant_id: MERCHANT_ID,
            }],
          };
        }
        throw new Error(`Unexpected pool SQL in mock: ${sql}`);
      },
      connect: async () => client,
    },
  };
}

test('Boostware signature uses base64 of ASCII HMAC hex and constant-time verification', () => {
  const bytes = Buffer.from('{"eventType":"STOCK_UPDATE"}', 'utf8');
  const hmacHex = crypto
    .createHmac('sha256', SECRET)
    .update(bytes)
    .digest('hex');
  const expected = Buffer.from(hmacHex, 'ascii').toString('base64');
  assert.equal(
    computeBoostwareWebhookSignature(SECRET, bytes),
    expected,
  );
  assert.equal(
    verifyBoostwareWebhookSignature({
      secretKey: SECRET,
      rawBytes: bytes,
      signature: expected,
    }),
    true,
  );
  assert.equal(
    verifyBoostwareWebhookSignature({
      secretKey: SECRET,
      rawBytes: bytes,
      signature: `${expected[0] === 'A' ? 'B' : 'A'}${expected.slice(1)}`,
    }),
    false,
  );
});

test('invalid signature is rejected without trusting attacker requestId', async () => {
  const fake = mockPool();
  const service = new WmsWebhookService({
    pool: fake.pool,
    secretKey: SECRET,
    clock: () => new Date('2026-12-28T05:00:00Z'),
  });
  const payload = signedPayload('STOCK_UPDATE', {
    productId: 'product-1',
  });
  const receipt = await service.receive({
    rawBytes: payload.bytes,
    signature: 'invalid',
  });
  const insert = fake.queries.find(({ sql }) =>
    sql.includes('INSERT INTO wms.webhook_delivery'));
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.processing_status, 'rejected');
  assert.equal(receipt.response_status, 401);
  assert.equal(insert.params.length, 3);
  assert.equal(
    fake.queries.some(({ sql }) =>
      sql.includes('INSERT INTO wms.webhook_action_queue')),
    false,
  );
  assert.equal(JSON.stringify(receipt).includes(SECRET), false);
});

test('verified STOCK_UPDATE queues only a safe product refresh descriptor', async () => {
  const fake = mockPool({
    deliveryRows: [{
      delivery_id: '44444444-4444-4444-8444-444444444444',
      event_type: 'STOCK_UPDATE',
      processing_status: 'queued',
      response_status: 202,
      error_code: null,
    }],
  });
  const service = new WmsWebhookService({
    pool: fake.pool,
    secretKey: SECRET,
  });
  const payload = signedPayload('STOCK_UPDATE', {
    productId: 'product-1',
    sku: 'SECRET-SKU',
  });
  const receipt = await service.receive(payload);
  const action = fake.queries.find(({ sql }) =>
    sql.includes('INSERT INTO wms.webhook_action_queue'));
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.action_code, 'refresh_product_detail');
  assert.deepEqual(action.params, [
    '44444444-4444-4444-8444-444444444444',
    'refresh_product_detail',
    'product',
    'product-1',
  ]);
  assert.equal(JSON.stringify(fake.queries).includes('SECRET-SKU'), false);
  assert.equal(JSON.stringify(receipt).includes('SECRET-SKU'), false);
});

test('duplicate verified event returns existing receipt without enqueueing twice', async () => {
  const fake = mockPool({
    existingRows: [{
      delivery_id: '44444444-4444-4444-8444-444444444444',
      event_type: 'STOCK_UPDATE',
      processing_status: 'queued',
      response_status: 202,
      error_code: null,
      action_code: 'refresh_product_detail',
    }],
  });
  const service = new WmsWebhookService({
    pool: fake.pool,
    secretKey: SECRET,
  });
  const payload = signedPayload('STOCK_UPDATE', {
    productId: 'product-1',
  });
  const receipt = await service.receive(payload);
  assert.equal(receipt.duplicate, true);
  assert.equal(receipt.action_code, 'refresh_product_detail');
  assert.equal(
    fake.queries.some(({ sql }) =>
      sql.includes('INSERT INTO wms.webhook_action_queue')),
    false,
  );
});

test('LASTMILE refreshes only locally resolved official order ID', async () => {
  const resolved = classifyVerifiedWebhookAction({
    eventType: 'LASTMILE_STATUS_UPDATE',
    data: {
      shipmentPackageId: 'package-1',
      orderNumber: 'ORDER-NUMBER-MUST-NOT-BE-USED',
    },
    resolvedOrderId: '094b3b6d-dbe6-4ad5-8713-7add2501788c',
  });
  assert.deepEqual(resolved, {
    actionCode: 'refresh_order_detail',
    dataset: 'outbound_order',
    externalRecordId: '094b3b6d-dbe6-4ad5-8713-7add2501788c',
  });
  const unresolved = classifyVerifiedWebhookAction({
    eventType: 'LASTMILE_STATUS_UPDATE',
    data: {
      shipmentPackageId: 'package-1',
      orderNumber: 'ORDER-NUMBER-MUST-NOT-BE-USED',
    },
  });
  assert.equal(unresolved.actionCode, 'record_manual_exception_only');
  assert.equal(
    JSON.stringify(unresolved).includes('ORDER-NUMBER-MUST-NOT-BE-USED'),
    false,
  );
});
