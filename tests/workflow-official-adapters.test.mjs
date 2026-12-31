import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  WorkflowOfficialToolReadback,
  WorkflowOfficialToolSender,
} from '../tool-factory/workflow-official-adapters.mjs';
import {
  createFixedListingExecutors,
  FIXED_LISTING_NODE_TOOL_MAP,
} from '../workflow-platform/fixed-node-executors.mjs';
import { TikTokControlPlaneAuthorizer } from '../workflow-platform/tiktok-control-plane-authorizer.mjs';

const STORE = 'CNSGCBCPLLCV';
const PRODUCT_ID = '1729384000000000001';
const WAREHOUSE_ID = '7307509393498326785';
const SIGNATURE = 'a'.repeat(64);

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json',
    },
  });
}

function authorizationRecorder() {
  const calls = [];
  return {
    calls,
    authorize: async ({
      storeCode,
      method,
      path: requestPath,
      body,
      omitShopCipher = false,
    }) => {
      calls.push({
        storeCode,
        method,
        path: requestPath,
        body,
        omitShopCipher,
      });
      return {
        query: {
          app_key: 'test-app-key',
          ...(!omitShopCipher
            ? { shop_cipher: 'TEST-CIPHER-ONLY' }
            : {}),
          timestamp: '1798611600',
          sign: SIGNATURE,
        },
        headers: {
          'x-tts-access-token': 'short-lived-access-token',
        },
      };
    },
  };
}

function createBody() {
  return {
    save_mode: 'AS_DRAFT',
    title: 'Test Product',
    description: '<p>Test Product</p>',
    category_id: '601611',
    brand_id: '0',
    main_images: [{ uri: 'tos-main-image-uri' }],
    skus: [{
      id: '',
      seller_sku: 'SKU-A',
      price: {
        sale_price: '19.90',
        currency: 'SGD',
        tax_exclusive_price: '0',
      },
      inventory: [{
        quantity: 8,
        warehouse_id: WAREHOUSE_ID,
      }],
      sales_attributes: [{
        name: 'Pack',
        value_name: '1 Pack',
      }],
      pre_sale: {
        type: 'PRE_ORDER',
        fulfillment_type: {
          handling_duration_days: 30,
        },
      },
    }],
    category_version: 'v2',
    package_weight: {
      unit: 'KILOGRAM',
      value: '0.5',
    },
    package_dimensions: {
      unit: 'CENTIMETER',
      length: '15',
      width: '10',
      height: '5',
    },
  };
}

function createPlan(body = createBody()) {
  return {
    storeCode: STORE,
    body,
  };
}

test('workflow create sender uses one signed request and readback confirms draft content', async () => {
  const requests = [];
  const authorization = authorizationRecorder();
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (options.method === 'POST') {
      return jsonResponse(200, {
        code: 0,
        data: { product_id: PRODUCT_ID },
      });
    }
    return jsonResponse(200, {
      code: 0,
      data: {
        product: {
          id: PRODUCT_ID,
          status: 'DRAFT',
          title: 'Test Product',
          main_images: [{ uri: 'tos-main-image-uri' }],
          skus: [{
            id: '9000000000000000001',
            seller_sku: 'SKU-A',
            price: {
              amount: '19.90',
              currency: 'SGD',
            },
            inventory: [{
              warehouse_id: WAREHOUSE_ID,
              quantity: 8,
            }],
          }],
        },
      },
    });
  };
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
  });
  const readback = new WorkflowOfficialToolReadback({
    authorizeRequest: authorization.authorize,
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
  });
  const plan = createPlan();
  const sent = await sender.send({
    toolName: 'tiktok.product.create',
    plan,
  });
  assert.equal(sent.kind, 'accepted');
  const checked = await readback.read({
    toolName: 'tiktok.product.create',
    plan,
    sent,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].url.pathname, '/product/202309/products');
  assert.equal(requests[0].url.searchParams.get('shop_cipher'), 'TEST-CIPHER-ONLY');
  assert.equal(requests[0].options.headers['x-tts-access-token'], 'short-lived-access-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), createBody());
  assert.equal(requests[1].options.method, 'GET');
  assert.equal(
    requests[1].url.pathname,
    `/product/202309/products/${PRODUCT_ID}`,
  );
  assert.equal(authorization.calls.length, 2);
  assert.equal(
    authorization.calls.some((call) => 'appSecret' in call || 'accessToken' in call),
    false,
  );
});

test('workflow partial edit, price and inventory adapters preserve exact single-product bodies', async () => {
  const partialBody = {
    save_mode: 'AS_DRAFT',
    title: 'Updated Product',
    skus: [{
      id: '9000000000000000001',
      seller_sku: 'SKU-A',
      price: {
        sale_price: '19.90',
        currency: 'SGD',
        tax_exclusive_price: '0',
      },
      inventory: [{
        quantity: 8,
        warehouse_id: WAREHOUSE_ID,
      }],
      sales_attributes: [],
    }],
  };
  const priceBody = {
    skus: [{
      id: '9000000000000000001',
      price: {
        amount: '21.90',
        currency: 'SGD',
      },
    }],
  };
  const inventoryBody = {
    skus: [{
      id: '9000000000000000001',
      inventory: [{
        warehouse_id: WAREHOUSE_ID,
        quantity: 12,
      }],
    }],
  };
  const scenarios = [
    {
      toolName: 'tiktok.product.partial_edit',
      plan: { storeCode: STORE, productId: PRODUCT_ID, body: partialBody },
      path: `/product/202509/products/${PRODUCT_ID}/partial_edit`,
      body: partialBody,
    },
    {
      toolName: 'tiktok.product.price.update',
      plan: { storeCode: STORE, productId: PRODUCT_ID, body: priceBody },
      path: `/product/202309/products/${PRODUCT_ID}/prices/update`,
      body: priceBody,
    },
    {
      toolName: 'tiktok.product.inventory.update',
      plan: { storeCode: STORE, productId: PRODUCT_ID, body: inventoryBody },
      path: `/product/202309/products/${PRODUCT_ID}/inventory/update`,
      body: inventoryBody,
    },
  ];
  const requests = [];
  const authorization = authorizationRecorder();
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return jsonResponse(200, { code: 0, data: {} });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  for (const scenario of scenarios) {
    const sent = await sender.send({
      toolName: scenario.toolName,
      plan: scenario.plan,
    });
    assert.equal(sent.kind, 'accepted');
  }
  assert.deepEqual(
    requests.map(({ url, options }) => ({
      path: url.pathname,
      body: JSON.parse(options.body),
    })),
    scenarios.map((scenario) => ({
      path: scenario.path,
      body: scenario.body,
    })),
  );
});

test('workflow image upload sends verified multipart bytes once without shop_cipher', async (t) => {
  const artifactRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tiktok-workflow-image-'),
  );
  t.after(() => fs.rm(artifactRoot, { recursive: true, force: true }));
  const relativePath = 'run-123/input/product.png';
  const target = path.join(artifactRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  await fs.writeFile(target, image);
  const sha256 = crypto.createHash('sha256').update(image).digest('hex');
  const plan = {
    storeCode: STORE,
    imageUpload: {
      relativePath,
      sha256,
      bytes: image.length,
      fileName: 'product.png',
      useCase: 'MAIN_IMAGE',
    },
  };
  const requests = [];
  const authorization = authorizationRecorder();
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    artifactRoot,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return jsonResponse(200, {
        code: 0,
        data: { uri: 'tos-product-image-uri', width: 800, height: 800 },
      });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const sent = await sender.send({
    toolName: 'tiktok.product.image.upload',
    plan,
  });
  assert.equal(sent.kind, 'accepted');
  const readback = new WorkflowOfficialToolReadback({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => {
      throw new Error('image response proof must not send another request');
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const verified = await readback.read({
    toolName: 'tiktok.product.image.upload',
    plan,
    sent,
  });
  assert.equal(verified.confirmed, true);
  assert.equal(verified.payload.proof, 'official_write_response');
  assert.match(verified.payload.uri_sha256, /^[0-9a-f]{64}$/u);
  assert.equal(JSON.stringify(verified.payload).includes('tos-product-image-uri'), false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].url.pathname, '/product/202309/images/upload');
  assert.equal(requests[0].url.searchParams.has('shop_cipher'), false);
  assert.equal(requests[0].options.headers['Content-Type'], undefined);
  assert.equal(requests[0].options.body instanceof FormData, true);
  assert.equal(requests[0].options.body.get('use_case'), 'MAIN_IMAGE');
  const uploaded = requests[0].options.body.get('data');
  assert.equal(uploaded.name, 'product.png');
  assert.equal(uploaded.type, 'image/png');
  assert.equal(uploaded.size, image.length);
  assert.equal(authorization.calls[0].omitShopCipher, true);
  assert.equal(authorization.calls[0].body, '');

  let changedCalls = 0;
  const changed = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    artifactRoot,
    fetchImpl: async () => {
      changedCalls += 1;
      return jsonResponse(200, { code: 0, data: { uri: 'unused' } });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const rejected = await changed.send({
    toolName: 'tiktok.product.image.upload',
    plan: {
      ...plan,
      imageUpload: {
        ...plan.imageUpload,
        sha256: 'f'.repeat(64),
      },
    },
  });
  assert.equal(rejected.kind, 'rejected');
  assert.equal(rejected.errorCode, 'WORKFLOW_TOOL_IMAGE_ARTIFACT_CHANGED');
  assert.equal(changedCalls, 0);
});

test('workflow delete sends one product id and confirms absence by official readback', async () => {
  const requests = [];
  const authorization = authorizationRecorder();
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (options.method === 'DELETE') {
      return jsonResponse(200, { code: 0, data: {} });
    }
    return jsonResponse(404, {
      code: 12052032,
      message: 'The product does not exist',
      data: {},
    });
  };
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
  });
  const readback = new WorkflowOfficialToolReadback({
    authorizeRequest: authorization.authorize,
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
  });
  const plan = { storeCode: STORE, productId: PRODUCT_ID };
  const sent = await sender.send({
    toolName: 'tiktok.product.delete',
    plan,
  });
  assert.equal(sent.kind, 'accepted');
  assert.equal(requests[0].options.method, 'DELETE');
  assert.equal(requests[0].url.pathname, '/product/202309/products');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    product_ids: [PRODUCT_ID],
  });
  const checked = await readback.read({
    toolName: 'tiktok.product.delete',
    plan,
    sent,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(checked.payload.absent, true);
  assert.equal(requests[1].options.method, 'GET');

  const perItemFailure = await new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => jsonResponse(200, {
      code: 0,
      data: {
        errors: [{
          code: 12052901,
          message: 'Product status unavailable',
          detail: { product_id: PRODUCT_ID },
        }],
      },
    }),
    tiktokBaseUrl: 'https://example.invalid',
  }).send({
    toolName: 'tiktok.product.delete',
    plan,
  });
  assert.equal(perItemFailure.kind, 'rejected');
});

test('workflow price, inventory and status readbacks confirm official state', async () => {
  const requests = [];
  const authorization = authorizationRecorder();
  const productBase = {
    id: PRODUCT_ID,
    status: 'DRAFT',
    skus: [{
      id: '9000000000000000001',
      seller_sku: 'SKU-A',
      price: {
        amount: '21.90',
        currency: 'SGD',
      },
      inventory: [{
        warehouse_id: WAREHOUSE_ID,
        quantity: 12,
      }],
    }],
  };
  const products = new Map([
    ['tiktok.product.price.update', productBase],
    ['tiktok.product.inventory.update', productBase],
    ['tiktok.product.activate', { ...productBase, status: 'ACTIVATE' }],
    [
      'tiktok.product.deactivate',
      { ...productBase, status: 'SELLER_DEACTIVATED' },
    ],
  ]);
  const cases = [
    ['tiktok.product.price.update', {
      storeCode: STORE,
      productId: PRODUCT_ID,
      body: {
        skus: [{
          id: '9000000000000000001',
          price: { amount: '21.90', currency: 'SGD' },
        }],
      },
    }],
    ['tiktok.product.inventory.update', {
      storeCode: STORE,
      productId: PRODUCT_ID,
      body: {
        skus: [{
          id: '9000000000000000001',
          inventory: [{
            warehouse_id: WAREHOUSE_ID,
            quantity: 12,
          }],
        }],
      },
    }],
    ['tiktok.product.activate', {
      storeCode: STORE,
      productId: PRODUCT_ID,
    }],
    ['tiktok.product.deactivate', {
      storeCode: STORE,
      productId: PRODUCT_ID,
    }],
  ];
  for (const [toolName, plan] of cases) {
    const readback = new WorkflowOfficialToolReadback({
      authorizeRequest: authorization.authorize,
      fetchImpl: async (url, options) => {
        requests.push({ url: new URL(url), options });
        const product = products.get(toolName);
        return jsonResponse(200, {
          code: 0,
          data: { product },
        });
      },
      tiktokBaseUrl: 'https://example.invalid',
    });
    const checked = await readback.read({
      toolName,
      plan,
      sent: { kind: 'accepted' },
    });
    assert.equal(checked.confirmed, true);
  }
  assert.equal(requests.length, 4);
  assert.ok(requests.every(({ options }) => options.method === 'GET'));
});

test('workflow sender rejects unsafe plans before network and classifies uncertain writes', async () => {
  let calls = 0;
  const authorization = authorizationRecorder();
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(503, { code: 50000 });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const invalidStatus = await sender.send({
    toolName: 'tiktok.product.activate',
    plan: {
      storeCode: STORE,
      productId: PRODUCT_ID,
      body: { product_ids: [PRODUCT_ID, '1729384000000000002'] },
    },
  });
  assert.equal(invalidStatus.kind, 'rejected');
  assert.equal(invalidStatus.errorCode, 'WORKFLOW_TOOL_PLAN_INVALID');
  assert.equal(calls, 0);

  const unknownTool = await sender.send({
    toolName: 'tiktok.product.unknown',
    plan: { storeCode: STORE, productId: PRODUCT_ID },
  });
  assert.equal(unknownTool.kind, 'rejected');
  assert.equal(calls, 0);

  const partialWithoutDraftMode = await sender.send({
    toolName: 'tiktok.product.partial_edit',
    plan: {
      storeCode: STORE,
      productId: PRODUCT_ID,
      body: { title: 'Must not submit directly' },
    },
  });
  assert.equal(partialWithoutDraftMode.kind, 'rejected');
  assert.equal(calls, 0);

  const uncertain = await sender.send({
    toolName: 'tiktok.product.activate',
    plan: { storeCode: STORE, productId: PRODUCT_ID },
  });
  assert.equal(uncertain.kind, 'unknown');
  assert.equal(calls, 1);
  assert.equal(uncertain.errorCode, 'HTTP_503_OUTCOME_UNCERTAIN');
});

test('control-plane authorizer signs with central token and never returns app secret', async () => {
  const brokerCalls = [];
  const authorizer = new TikTokControlPlaneAuthorizer({
    credentialBroker: {
      async getAccessToken(input) {
        brokerCalls.push(['get', input]);
        return {
          accessToken: 'short-lived-access-token',
          expiresAtMs: Date.UTC(2026, 11, 30, 12, 0, 0),
          version: 3,
          refreshed: false,
        };
      },
      async handleUnauthorized(input) {
        brokerCalls.push(['unauthorized', input]);
        return {
          accessToken: 'refreshed-short-token',
          expiresAtMs: Date.UTC(2026, 11, 30, 13, 0, 0),
          version: 4,
          refreshed: true,
        };
      },
    },
    storeProfileResolver: async ({ storeCode }) => ({
      provider: 'tiktok_shop',
      accountId: `account:${storeCode}`,
      shopCipher: 'TEST-CIPHER-ONLY',
    }),
    appCredentialProvider: async () => ({
      appKey: 'test-app-key',
      appSecret: 'test-app-secret-control-plane',
    }),
    clock: () => new Date('2026-12-30T10:00:00.000Z'),
    workerId: 'authorizer-test',
  });
  const authorized = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'POST',
    path: '/product/202309/products/activate',
    body: '{"product_ids":["1729384000000000001"]}',
  });
  assert.equal(authorized.query.app_key, 'test-app-key');
  assert.equal(authorized.query.shop_cipher, 'TEST-CIPHER-ONLY');
  assert.equal(authorized.query.timestamp, '1798624800');
  assert.match(authorized.query.sign, /^[0-9a-f]{64}$/u);
  assert.equal(
    authorized.headers['x-tts-access-token'],
    'short-lived-access-token',
  );
  assert.equal(authorized.credentialVersion, 3);
  assert.equal(
    JSON.stringify(authorized).includes('test-app-secret-control-plane'),
    false,
  );
  assert.equal(brokerCalls[0][0], 'get');

  const deleted = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'DELETE',
    path: '/product/202309/products',
    body: `{"product_ids":["${PRODUCT_ID}"]}`,
  });
  assert.equal(deleted.query.shop_cipher, 'TEST-CIPHER-ONLY');
  assert.match(deleted.query.sign, /^[0-9a-f]{64}$/u);

  const multipart = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'POST',
    path: '/product/202309/images/upload',
    body: '',
    omitShopCipher: true,
  });
  assert.equal(Object.hasOwn(multipart.query, 'shop_cipher'), false);
  assert.match(multipart.query.sign, /^[0-9a-f]{64}$/u);

  const refreshed = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'GET',
    path: `/product/202309/products/${PRODUCT_ID}`,
    body: '',
    rejectedCredentialVersion: 3,
  });
  assert.equal(refreshed.credentialVersion, 4);
  assert.equal(
    refreshed.headers['x-tts-access-token'],
    'refreshed-short-token',
  );
  assert.equal(brokerCalls[3][0], 'unauthorized');
  assert.equal(brokerCalls[3][1].rejectedVersion, 3);
});

test('401 refreshes authorization once while 500 remains outcome_unknown without retry', async () => {
  const authorizationCalls = [];
  const authorization = authorizationRecorder();
  const authResults = [
    {
      query: {
        app_key: 'test-app-key',
        shop_cipher: 'TEST-CIPHER-ONLY',
        timestamp: '1798624800',
        sign: SIGNATURE,
      },
      headers: { 'x-tts-access-token': 'old-token' },
      credentialVersion: 3,
    },
    {
      query: {
        app_key: 'test-app-key',
        shop_cipher: 'TEST-CIPHER-ONLY',
        timestamp: '1798624801',
        sign: 'b'.repeat(64),
      },
      headers: { 'x-tts-access-token': 'new-token' },
      credentialVersion: 4,
    },
  ];
  let networkCalls = 0;
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: async (input) => {
      authorizationCalls.push(input);
      return authResults[Math.min(authorizationCalls.length - 1, 1)];
    },
    fetchImpl: async () => {
      networkCalls += 1;
      return networkCalls === 1
        ? jsonResponse(401, { code: 105001 })
        : jsonResponse(200, { code: 0, data: {} });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const retriedAfter401 = await sender.send({
    toolName: 'tiktok.product.activate',
    plan: { storeCode: STORE, productId: PRODUCT_ID },
  });
  assert.equal(retriedAfter401.kind, 'accepted');
  assert.equal(networkCalls, 2);
  assert.equal(authorizationCalls.length, 2);
  assert.equal(authorizationCalls[0].rejectedCredentialVersion, null);
  assert.equal(authorizationCalls[1].rejectedCredentialVersion, 3);

  let uncertainCalls = 0;
  const uncertainSender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => {
      uncertainCalls += 1;
      return jsonResponse(500, { code: 50000 });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const unknown = await uncertainSender.send({
    toolName: 'tiktok.product.activate',
    plan: { storeCode: STORE, productId: PRODUCT_ID },
  });
  assert.equal(unknown.kind, 'unknown');
  assert.equal(uncertainCalls, 1);
});

test('fixed listing node executor requires frozen exact tool plan and official readback', async () => {
  const sends = [];
  const reads = [];
  const executors = createFixedListingExecutors({
    sender: {
      async send(input) {
        sends.push(input);
        return {
          kind: 'accepted',
          responseBytes: Buffer.from('{"code":0,"data":{}}'),
        };
      },
    },
    readback: {
      async read(input) {
        reads.push(input);
        return { confirmed: true };
      },
    },
  });
  assert.equal(
    FIXED_LISTING_NODE_TOOL_MAP['listing.product.submit'],
    'tiktok.product.activate',
  );
  const exactPlan = {
    toolName: 'tiktok.product.activate',
    toolPlan: {
      storeCode: STORE,
      productId: PRODUCT_ID,
    },
  };
  const claim = {
    nodeCode: 'listing.product.submit',
    shopCode: STORE,
    plan: exactPlan,
  };
  const execution = await executors['listing.product.submit'].execute(claim);
  assert.equal(execution.outcome, 'succeeded');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    toolName: 'tiktok.product.activate',
    plan: exactPlan.toolPlan,
  });
  const checked = await executors['listing.product.submit'].readback({
    request: claim,
    execution,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(reads.length, 1);

  const vague = await executors['listing.product.activate'].execute({
    nodeCode: 'listing.product.activate',
    shopCode: STORE,
    plan: {
      nodeCode: 'listing.product.activate',
      shopCode: STORE,
      payload: { product_id: PRODUCT_ID },
    },
  });
  assert.equal(vague.outcome, 'blocked');
  assert.equal(vague.errorCode, 'WORKFLOW_FIXED_PLAN_NOT_FROZEN');
  assert.equal(sends.length, 1);
});

test('fixed listing map includes image upload and delete, and image response is encrypted', async () => {
  const responseBytes = Buffer.from(JSON.stringify({
    code: 0,
    data: {
      uri: 'tos-product-image-uri',
      use_case: 'MAIN_IMAGE',
      width: 800,
      height: 800,
    },
  }));
  const saved = [];
  const client = {
    async query(statement) {
      return { rows: [], rowCount: 0, statement };
    },
    release() {},
  };
  const executors = createFixedListingExecutors({
    sender: {
      async send() {
        return {
          kind: 'accepted',
          httpStatus: 200,
          apiCode: 0,
          errorCode: null,
          responseBytes,
        };
      },
    },
    readback: new WorkflowOfficialToolReadback({
      authorizeRequest: async () => {
        throw new Error('image proof must not authorize another request');
      },
      fetchImpl: async () => {
        throw new Error('image proof must not fetch');
      },
      tiktokBaseUrl: 'https://example.invalid',
    }),
    encryptedStore: {
      async save(transaction, input) {
        assert.equal(transaction, client);
        saved.push(input);
        return { payloadId: '8001' };
      },
    },
    pool: {
      async connect() {
        return client;
      },
    },
    clock: () => new Date('2026-12-31T06:20:00.000Z'),
  });
  assert.equal(
    FIXED_LISTING_NODE_TOOL_MAP['listing.image.upload'],
    'tiktok.product.image.upload',
  );
  assert.equal(
    FIXED_LISTING_NODE_TOOL_MAP['listing.product.delete'],
    'tiktok.product.delete',
  );
  const request = {
    requestId: '00000000-0000-4000-8000-000000000777',
    nodeCode: 'listing.image.upload',
    shopCode: STORE,
    plan: {
      toolName: 'tiktok.product.image.upload',
      toolPlan: {
        storeCode: STORE,
        imageUpload: {
          relativePath: 'run-123/input/product.png',
          sha256: 'a'.repeat(64),
          bytes: 10,
          fileName: 'product.png',
          useCase: 'MAIN_IMAGE',
        },
      },
    },
  };
  const execution = await executors['listing.image.upload'].execute(request);
  assert.equal(execution.outcome, 'succeeded');
  const checked = await executors['listing.image.upload'].readback({
    request,
    execution,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].sourceDomain, 'tool_response');
  assert.equal(saved[0].dataset, 'listing.image.upload.official_response');
  assert.equal(execution.result.encrypted_result_ref, '8001');
  assert.equal(execution.result.image_result, 'encrypted');
  assert.equal(JSON.stringify(execution.result).includes('tos-product-image-uri'), false);
});
