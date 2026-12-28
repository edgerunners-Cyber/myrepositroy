import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OfficialToolReadback,
  OfficialToolSender,
} from '../tool-factory/official-adapters.mjs';

const SG_SHOP_ID = '8647084055408379024';
const SHOP_CIPHER = 'TEST-CIPHER-ONLY';

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function tiktokCredentials() {
  return {
    appKey: 'test-app-key',
    appSecret: 'test-app-secret',
    accessToken: 'test-access-token',
  };
}

const replyPlan = {
  shopId: SG_SHOP_ID,
  shopCipher: SHOP_CIPHER,
  conversationId: '987654321',
  text: 'Order status updated.',
};

const markReadPlan = {
  shopId: SG_SHOP_ID,
  shopCipher: SHOP_CIPHER,
  conversationId: '987654321',
};

const cancelPlan = {
  shopId: SG_SHOP_ID,
  wmsOrderId: 'wms-order-1',
  platformOrderId: '5760000000000000001',
  remarks: 'customer requested cancellation',
};

const packagePlan = {
  shopId: SG_SHOP_ID,
  wmsOrderId: 'wms-order-1',
  platformOrderId: '5760000000000000001',
  wmsPackageId: 'wms-package-1',
  platformPackageId: '5760000000000000002',
  deliveryStatus: 'Delivered',
};

const returnPlan = {
  shopId: SG_SHOP_ID,
  wmsReturnId: 'wms-return-1',
  platformReturnId: '5760000000000000003',
  trackingNumber: 'TRACK-123',
};

test('TikTok reply sends signed TEXT request and readback uses official filters', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (requests.length === 1) {
      return jsonResponse(200, {
        code: 0,
        data: { message_id: '123456789' },
      });
    }
    return jsonResponse(200, {
      code: 0,
      data: {
        messages: [{ id: '123456789' }],
      },
    });
  };
  const sender = new OfficialToolSender({
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => tiktokCredentials(),
    now: () => Date.UTC(2026, 11, 28, 0, 0, 0),
  });
  const readback = new OfficialToolReadback({
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => tiktokCredentials(),
    now: () => Date.UTC(2026, 11, 28, 0, 0, 0),
  });

  const sent = await sender.send({
    toolName: 'tiktok.customer_service.reply',
    plan: replyPlan,
  });
  assert.equal(sent.kind, 'accepted');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(
    requests[0].url.pathname,
    '/customer_service/202606/conversations/987654321/messages',
  );
  assert.equal(requests[0].url.searchParams.get('app_key'), 'test-app-key');
  assert.equal(requests[0].url.searchParams.get('shop_cipher'), SHOP_CIPHER);
  assert.equal(requests[0].url.searchParams.get('timestamp'), '1798416000');
  assert.match(requests[0].url.searchParams.get('sign') ?? '', /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    type: 'TEXT',
    content: JSON.stringify({ content: replyPlan.text }),
    sender_role: 'CUSTOMER_SERVICE',
  });

  const checked = await readback.read({
    toolName: 'tiktok.customer_service.reply',
    plan: replyPlan,
    sent,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(requests[1].options.method, 'GET');
  assert.equal(
    requests[1].url.pathname,
    '/customer_service/202309/conversations/987654321/messages',
  );
  assert.deepEqual(
    Object.fromEntries(
      [...requests[1].url.searchParams.entries()]
        .filter(([key]) => !['app_key', 'timestamp', 'sign'].includes(key)),
    ),
    {
      shop_cipher: SHOP_CIPHER,
      page_size: '10',
      sort_order: 'DESC',
      sort_field: 'create_time',
      need_data: 'false',
      need_plaintext: 'false',
      time_zone: 'UTC',
    },
  );
});

test('TikTok mark-read readback paginates conversations with page_size 20', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (requests.length === 1) {
      return jsonResponse(200, { code: 0, data: {} });
    }
    return jsonResponse(200, {
      code: 0,
      data: {
        conversations: [{ id: markReadPlan.conversationId, unread_count: 0 }],
      },
    });
  };
  const sender = new OfficialToolSender({
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => tiktokCredentials(),
    now: () => 1_798_416_000_000,
  });
  const readback = new OfficialToolReadback({
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => tiktokCredentials(),
    now: () => 1_798_416_000_000,
  });
  const sent = await sender.send({
    toolName: 'tiktok.customer_service.mark_read',
    plan: markReadPlan,
  });
  assert.equal(sent.kind, 'accepted');
  assert.equal(requests[0].options.body, '{}');

  const checked = await readback.read({
    toolName: 'tiktok.customer_service.mark_read',
    plan: markReadPlan,
    sent,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(requests[1].width, undefined);
  assert.equal(requests[1].url.pathname, '/customer_service/202309/conversations');
  assert.equal(requests[1].url.searchParams.get('page_size'), '20');
  assert.equal(requests[1].url.searchParams.has('page_token'), false);
});

test('TikTok token preparation failure is rejected without network', async () => {
  let calls = 0;
  const sender = new OfficialToolSender({
    fetchImpl: async () => {
      calls += 1;
      throw new Error('network must not run');
    },
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => {
      throw new Error('vault unavailable');
    },
  });
  const result = await sender.send({
    toolName: 'tiktok.customer_service.reply',
    plan: replyPlan,
  });
  assert.deepEqual(result, {
    kind: 'rejected',
    errorCode: 'TIKTOK_TOKEN_PREPARATION_FAILED',
    httpStatus: null,
    apiCode: null,
    responseBytes: null,
  });
  assert.equal(calls, 0);
});

test('TikTok write classification: 4xx rejected, 5xx/429/network unknown', async () => {
  for (const scenario of [
    { status: 400, body: { code: 12009 }, expected: 'rejected' },
    { status: 500, body: { code: 50000 }, expected: 'unknown' },
    { status: 429, body: { code: 42900 }, expected: 'unknown' },
    { status: 200, body: { code: 12009 }, expected: 'unknown' },
    { status: 200, body: null, expected: 'unknown' },
  ]) {
    const sender = new OfficialToolSender({
      fetchImpl: async () => jsonResponse(scenario.status, scenario.body ?? {}),
      tiktokBaseUrl: 'https://example.invalid',
      prepareTikTok: async () => tiktokCredentials(),
    });
    const result = await sender.send({
      toolName: 'tiktok.customer_service.mark_read',
      plan: markReadPlan,
    });
    assert.equal(result.kind, scenario.expected);
  }

  const networkSender = new OfficialToolSender({
    fetchImpl: async () => {
      throw new TypeError('socket closed');
    },
    tiktokBaseUrl: 'https://example.invalid',
    prepareTikTok: async () => tiktokCredentials(),
  });
  const network = await networkSender.send({
    toolName: 'tiktok.customer_service.mark_read',
    plan: markReadPlan,
  });
  assert.equal(network.kind, 'unknown');
});

test('Boostware writes use exact official paths, methods and bodies', async () => {
  const requests = [];
  const sender = new OfficialToolSender({
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return jsonResponse(200, { data: { accepted: true } });
    },
    boostwareBaseUrl: 'https://boostware.invalid/v1',
    prepareBoostwareToken: async () => 'test-boostware-token',
  });

  for (const [toolName, plan] of [
    ['boostware.order.cancel', cancelPlan],
    ['boostware.shipment_package.update_delivery_status', packagePlan],
    ['boostware.return.update_tracking', returnPlan],
  ]) {
    const result = await sender.send({ toolName, plan });
    assert.equal(result.kind, 'accepted');
  }

  assert.deepEqual(
    requests.map(({ url, options }) => ({
      method: options.method,
      path: url.pathname,
      authorization: options.headers.Authorization,
    })),
    [
      {
        method: 'PUT',
        path: '/v1/order/wms-order-1/cancel',
        authorization: 'Bearer test-boostware-token',
      },
      {
        method: 'PATCH',
        path: '/v1/shipment-package/wms-package-1/delivery-status',
        authorization: 'Bearer test-boostware-token',
      },
      {
        method: 'PUT',
        path: '/v1/return/wms-return-1/tracking-number',
        authorization: 'Bearer test-boostware-token',
      },
    ],
  );
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    remarks: cancelPlan.remarks,
  });
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    lastMileStatus: packagePlan.deliveryStatus,
  });
  assert.deepEqual(JSON.parse(requests[2].options.body), {
    trackingNumber: returnPlan.trackingNumber,
  });
});

test('Boostware missing/failed token preparation is rejected without network', async () => {
  for (const prepareBoostwareToken of [
    null,
    async () => {
      throw new Error('vault unavailable');
    },
    async () => '',
  ]) {
    let calls = 0;
    const sender = new OfficialToolSender({
      fetchImpl: async () => {
        calls += 1;
        throw new Error('network must not run');
      },
      boostwareBaseUrl: 'https://boostware.invalid/v1',
      prepareBoostwareToken,
    });
    const result = await sender.send({
      toolName: 'boostware.order.cancel',
      plan: cancelPlan,
    });
    assert.equal(result.kind, 'rejected');
    assert.match(result.errorCode, /^BOOSTWARE_TOKEN_PREPARATION_/);
    assert.equal(calls, 0);
  }
});

test('Boostware official GET readback confirms order, package and return state', async () => {
  const requests = [];
  const sender = new OfficialToolSender({
    fetchImpl: async () => jsonResponse(200, { data: { accepted: true } }),
    boostwareBaseUrl: 'https://boostware.invalid/v1',
    prepareBoostwareToken: async () => 'test-boostware-token',
  });
  const readback = new OfficialToolReadback({
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      if (requests.length === 1) {
        return jsonResponse(200, { data: { status: 9000 } });
      }
      if (requests.length === 2) {
        return jsonResponse(200, {
          data: {
            shipmentPackages: [
              { id: packagePlan.wmsPackageId, lastMileStatus: 'Delivered' },
            ],
          },
        });
      }
      return jsonResponse(200, { data: { trackingNumber: 'track-123' } });
    },
    boostwareBaseUrl: 'https://boostware.invalid/v1',
    prepareBoostwareToken: async () => 'test-boostware-token',
  });

  for (const [toolName, plan] of [
    ['boostware.order.cancel', cancelPlan],
    ['boostware.shipment_package.update_delivery_status', packagePlan],
    ['boostware.return.update_tracking', returnPlan],
  ]) {
    const sent = await sender.send({ toolName, plan });
    const checked = await readback.read({ toolName, plan, sent });
    assert.equal(checked.confirmed, true);
  }
  assert.deepEqual(
    requests.map(({ url, options }) => ({
      method: options.method,
      path: url.pathname,
    })),
    [
      { method: 'GET', path: '/v1/order/wms-order-1' },
      { method: 'GET', path: '/v1/order/wms-order-1' },
      { method: 'GET', path: '/v1/return/wms-return-1' },
    ],
  );
});

test('Boostware readback failure or non-confirmation is explicit', async () => {
  const failed = new OfficialToolReadback({
    fetchImpl: async () => jsonResponse(503, { error: 'unavailable' }),
    boostwareBaseUrl: 'https://boostware.invalid/v1',
    prepareBoostwareToken: async () => 'test-boostware-token',
  });
  await assert.rejects(
    () => failed.read({
      toolName: 'boostware.order.cancel',
      plan: cancelPlan,
      sent: { kind: 'accepted' },
    }),
    (error) => error.code === 'BOOSTWARE_READBACK_NOT_SUCCESS',
  );

  const mismatched = new OfficialToolReadback({
    fetchImpl: async () => jsonResponse(200, {
      data: {
        shipmentPackages: [
          { id: packagePlan.wmsPackageId, lastMileStatus: 'In Transit' },
        ],
      },
    }),
    boostwareBaseUrl: 'https://boostware.invalid/v1',
    prepareBoostwareToken: async () => 'test-boostware-token',
  });
  const checked = await mismatched.read({
    toolName: 'boostware.shipment_package.update_delivery_status',
    plan: packagePlan,
    sent: { kind: 'accepted' },
  });
  assert.equal(checked.confirmed, false);
});

test('official readback rejects unregistered tool names without network', async () => {
  let calls = 0;
  const readback = new OfficialToolReadback({
    fetchImpl: async () => {
      calls += 1;
      throw new Error('network must not run');
    },
    prepareTikTok: async () => tiktokCredentials(),
    prepareBoostwareToken: async () => 'test-boostware-token',
  });
  await assert.rejects(
    () => readback.read({
      toolName: 'boostware.admin.delete_everything',
      plan: {},
      sent: { kind: 'accepted' },
    }),
    (error) => error.code === 'OFFICIAL_READBACK_TOOL_NOT_REGISTERED',
  );
  assert.equal(calls, 0);
});
