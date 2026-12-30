import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildProductLinkOptimizationProposal,
  createProductOptimizationPublishPlan,
  PRODUCT_OPTIMIZATION_TOOL_NAME,
} from '../workflow-platform/product-link-optimization.mjs';
import {
  ProductOptimizationApiClient,
} from '../workflow-platform/product-optimization-client.mjs';
import {
  createProductOptimizationExecutors,
} from '../workflow-platform/product-optimization-executor.mjs';
import {
  WorkflowOfficialToolReadback,
  WorkflowOfficialToolSender,
} from '../tool-factory/workflow-official-adapters.mjs';
import {
  getWorkflowNode,
} from '../workflow-platform/catalog.mjs';
import {
  TikTokControlPlaneAuthorizer,
} from '../workflow-platform/tiktok-control-plane-authorizer.mjs';
import {
  main as productOptimizationMain,
} from '../scripts/product-optimization.mjs';

const STORE = 'CNSGCBCPLLCV';
const PRODUCT_ID = '1729384000000000001';
const CATEGORY_ID = '601611';
const SIGNATURE = 'a'.repeat(64);

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function authorizationRecorder() {
  const calls = [];
  return {
    calls,
    authorize: async (input) => {
      calls.push(input);
      return {
        query: {
          ...(input.query ?? {}),
          app_key: 'test-app-key',
          shop_cipher: 'TEST-CIPHER-ONLY',
          timestamp: '1798626000',
          sign: SIGNATURE,
        },
        headers: { 'x-tts-access-token': 'short-lived-token' },
        credentialVersion: 3,
      };
    },
  };
}

test('product optimization client reads official suggestions, SEO words and diagnoses', async () => {
  const authorization = authorizationRecorder();
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (url.pathname.endsWith('/suggestions')) {
      return response(200, {
        code: 0,
        data: {
          products: [{
            id: PRODUCT_ID,
            suggestions: [
              { field: 'TITLE', items: [{ text: 'Platform Optimized Product Title' }] },
              { field: 'DESCRIPTION', items: [{ text: '<p>Platform optimized description</p>' }] },
            ],
          }],
        },
        request_id: 'req-suggestions',
      });
    }
    if (url.pathname.endsWith('/seo_words')) {
      return response(200, {
        code: 0,
        data: {
          products: [{
            id: PRODUCT_ID,
            seo_words: [{ text: 'optimized' }, { text: 'product' }],
          }],
        },
      });
    }
    if (url.pathname.endsWith('/diagnoses')) {
      return response(200, {
        code: 0,
        data: {
          products: [{
            id: PRODUCT_ID,
            diagnoses: [{
              field: 'TITLE',
              diagnosis_results: [{
                code: 'TITLE_LESS_THAN_40_CHARACTERS',
                how_to_solve: 'Add product-identifying information.',
                quality_tier: 'FAIR',
              }],
              suggestion: {
                seo_words: [{ text: 'shoes' }],
                smart_texts: [{ text: 'Improved title' }],
              },
            }],
            listing_quality: undefined,
          }],
        },
      });
    }
    if (url.pathname.endsWith('/diagnose_optimize')) {
      return response(200, {
        code: 0,
        data: {
          diagnoses: [{
            field: 'DESCRIPTION',
            diagnosis_results: [],
            suggestion: {
              smart_texts: [{ text: '<p>Improved candidate description</p>' }],
            },
          }],
          listing_quality: {
            current_tier: 'FAIR',
            remaining_recommendations: 1,
          },
        },
      });
    }
    throw new Error('unexpected endpoint');
  };
  const client = new ProductOptimizationApiClient({
    authorizeRequest: authorization.authorize,
    fetchImpl,
    tiktokBaseUrl: 'https://example.invalid',
  });
  const suggestions = await client.getTitleDescriptionSuggestions({
    storeCode: STORE,
    productIds: [PRODUCT_ID],
  });
  assert.deepEqual(suggestions.products[0].suggestions, {
    TITLE: ['Platform Optimized Product Title'],
    DESCRIPTION: ['<p>Platform optimized description</p>'],
  });
  const seo = await client.getSeoWords({
    storeCode: STORE,
    productIds: [PRODUCT_ID],
  });
  assert.deepEqual(seo.products[0].seoWords, ['optimized', 'product']);
  const diagnoses = await client.getProductDiagnoses({
    storeCode: STORE,
    productIds: [PRODUCT_ID],
  });
  assert.equal(
    diagnoses.products[0].diagnoses[0].diagnosisResults[0].code,
    'TITLE_LESS_THAN_40_CHARACTERS',
  );
  const candidate = await client.diagnoseProduct({
    storeCode: STORE,
    productId: PRODUCT_ID,
    categoryId: CATEGORY_ID,
    title: 'Candidate title',
    description: '<p>Candidate description</p>',
    optimizationFields: ['TITLE', 'DESCRIPTION'],
  });
  assert.equal(candidate.listingQuality.currentTier, 'FAIR');
  assert.equal(
    candidate.diagnoses[0].smartTexts[0],
    '<p>Improved candidate description</p>',
  );
  assert.equal(requests.length, 4);
  assert.equal(
    requests[0].url.searchParams.get('product_ids'),
    PRODUCT_ID,
  );
  assert.deepEqual(JSON.parse(requests[3].options.body), {
    product_id: PRODUCT_ID,
    category_id: CATEGORY_ID,
    optimization_fields: ['TITLE', 'DESCRIPTION'],
    title: 'Candidate title',
    description: '<p>Candidate description</p>',
  });
});

test('optimization client refreshes once after 401 and bounds product ids', async () => {
  const authorization = authorizationRecorder();
  let network = 0;
  const client = new ProductOptimizationApiClient({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => {
      network += 1;
      if (network === 1) return response(401, { code: 105001 });
      return response(200, {
        code: 0,
        data: { products: [] },
      });
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const result = await client.getSeoWords({
    storeCode: STORE,
    productIds: [PRODUCT_ID],
  });
  assert.deepEqual(result.products, []);
  assert.equal(network, 2);
  assert.equal(authorization.calls[1].rejectedCredentialVersion, 3);
  await assert.rejects(
    () => client.getSeoWords({
      storeCode: STORE,
      productIds: Array.from({ length: 21 }, (_, index) => String(1000 + index)),
    }),
    /PRODUCT_IDS_INVALID/u,
  );
});

test('control-plane signature includes product_ids query parameters', async () => {
  const brokerCalls = [];
  const authorizer = new TikTokControlPlaneAuthorizer({
    credentialBroker: {
      async getAccessToken(input) {
        brokerCalls.push(input);
        return {
          accessToken: 'short-lived-access-token',
          expiresAtMs: Date.now() + 3_600_000,
          version: 2,
        };
      },
      async handleUnauthorized() {
        throw new Error('not used');
      },
    },
    storeProfileResolver: async () => ({
      provider: 'tiktok_shop',
      accountId: 'account-1',
      shopCipher: 'TEST-CIPHER-ONLY',
    }),
    appCredentialProvider: async () => ({
      appKey: 'test-app-key',
      appSecret: 'test-app-secret-only',
    }),
    clock: () => new Date('2026-12-30T10:30:00.000Z'),
    workerId: 'optimization-authorizer-test',
  });
  const first = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'GET',
    path: '/product/202405/products/suggestions',
    body: '',
    query: { product_ids: `${PRODUCT_ID},1729384000000000002` },
  });
  const second = await authorizer.authorizeRequest({
    storeCode: STORE,
    method: 'GET',
    path: '/product/202405/products/suggestions',
    body: '',
    query: { product_ids: PRODUCT_ID },
  });
  assert.equal(
    first.query.product_ids,
    `${PRODUCT_ID},1729384000000000002`,
  );
  assert.match(first.query.sign, /^[0-9a-f]{64}$/u);
  assert.notEqual(first.query.sign, second.query.sign);
  assert.equal(brokerCalls.length, 2);
});

test('proposal builder validates official and generated text and derives consistent search terms', () => {
  const proposal = buildProductLinkOptimizationProposal({
    storeCode: STORE,
    region: 'SG',
    product: {
      productId: PRODUCT_ID,
      status: 'ACTIVATE',
      title: 'Original Product Title For Search Exposure',
      description: '<p>Original running shoes description with enough factual detail.</p>',
      searchTerms: [],
    },
    platform: {
      suggestions: {
        TITLE: ['Breathable Running Shoes Lightweight Sports Trainers For Daily Wear'],
        DESCRIPTION: ['<p>Detailed running shoes and sports trainers description with factual product features.</p>'],
      },
      seoWords: ['running shoes', 'sports trainers', 'not in description'],
      diagnosis: {
        diagnoses: [{ field: 'TITLE', diagnosisResults: [] }],
      },
    },
    generated: {
      titleCandidates: [
        'Breathable Running Shoes 🚀 Lightweight Sports Trainers For Daily Wear',
        '<script>alert(1)</script> Breathable Running Shoes Lightweight Sports Trainers',
      ],
      descriptionCandidates: [
        '<p>Unsafe<script>alert(1)</script> description</p>',
      ],
      searchTerms: ['running shoes', 'sports trainers'],
    },
  });
  assert.equal(proposal.recommended.readyToPublish, true);
  assert.deepEqual(proposal.recommended.changedFields, [
    'title',
    'description',
    'search_terms',
  ]);
  assert.deepEqual(proposal.recommended.searchTerms, [
    'running shoes',
    'sports trainers',
  ]);
  assert.equal(
    proposal.recommended.searchTerms.includes('not in description'),
    false,
  );
  assert.ok(
    proposal.rejectedCandidates.some((item) => item.reason === 'title_characters_invalid'),
  );
  assert.ok(
    proposal.rejectedCandidates.some((item) => item.reason === 'description_unsafe_html'),
  );
  assert.equal(proposal.externalWrites, 0);
});

test('proposal builder accepts an image-only live description but redacts signed URLs', () => {
  const proposal = buildProductLinkOptimizationProposal({
    storeCode: STORE,
    region: 'SG',
    product: {
      productId: PRODUCT_ID,
      status: 'ACTIVATE',
      title: 'INOHERB Silk Hydrating & Brightening Sheet Mask – 10 Sheets/Box',
      description: '<img src="https://cdn.example.invalid/image.jpg?signature=secret" width="568" height="482">',
      searchTerms: [],
    },
    generated: {
      titleCandidates: [
        'INOHERB Silk Hydrating & Brightening Sheet Mask, 10 Sheets/Box, Hydrating Face Mask',
      ],
      descriptionCandidates: [
        '<p>INOHERB Silk Hydrating &amp; Brightening Sheet Mask.</p><ul><li>Pack size: 10 sheets per box</li><li>Product type: sheet mask</li></ul>',
      ],
      searchTerms: ['sheet mask', 'hydrating'],
    },
  });
  assert.equal(proposal.recommended.readyToPublish, true);
  assert.equal(proposal.current.descriptionImageCount, 1);
  assert.match(proposal.current.descriptionSha256, /^[0-9a-f]{64}$/u);
  assert.match(proposal.current.description, /\[redacted-url\]/u);
  assert.doesNotMatch(JSON.stringify(proposal), /signature=secret/u);
});

test('optimization publish plan contains only approved text fields and requires one approval', () => {
  const proposal = buildProductLinkOptimizationProposal({
    storeCode: STORE,
    region: 'SG',
    product: {
      productId: PRODUCT_ID,
      status: 'ACTIVATE',
      title: 'Original Product Title For Search Exposure',
      description: '<p>Original running shoes description with enough factual detail.</p>',
      searchTerms: [],
    },
    platform: {
      suggestions: {
        TITLE: ['Breathable Running Shoes Lightweight Sports Trainers For Daily Wear'],
        DESCRIPTION: ['<p>Detailed running shoes description with factual product features.</p>'],
      },
      seoWords: ['running shoes'],
    },
  });
  const plan = createProductOptimizationPublishPlan({
    proposal,
    productId: PRODUCT_ID,
    storeCode: STORE,
  });
  assert.equal(plan.toolName, PRODUCT_OPTIMIZATION_TOOL_NAME);
  assert.deepEqual(Object.keys(plan.toolPlan.body).sort(), [
    'description',
    'save_mode',
    'search_terms',
    'title',
  ]);
  assert.equal(plan.toolPlan.body.save_mode, 'LISTING');
  assert.equal('skus' in plan.toolPlan.body, false);
  assert.equal('main_images' in plan.toolPlan.body, false);
  assert.equal(
    getWorkflowNode('listing.optimization.publish').approvalPolicy,
    'one_active_member',
  );
  assert.equal(
    getWorkflowNode('listing.optimization.diagnose').approvalPolicy,
    'none',
  );
  assert.throws(
    () => buildProductLinkOptimizationProposal({
      storeCode: STORE,
      region: 'SG',
      product: {
        productId: PRODUCT_ID,
        status: 'DRAFT',
        title: 'Original Product Title For Search Exposure',
        description: '<p>Original running shoes description with enough factual detail.</p>',
      },
    }),
    /REQUIRES_LIVE_PRODUCT/u,
  );
});

test('LISTING partial edit sends only text fields and handles platform review pending', async () => {
  const requests = [];
  const authorization = authorizationRecorder();
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (options.method === 'POST') {
      return response(200, {
        code: 0,
        data: { audit: { status: 'AUDITING' }, errors: [] },
      });
    }
    return response(200, {
      code: 0,
      data: {
        product: {
          id: PRODUCT_ID,
          status: 'ACTIVATE',
          title: 'Old live title that is still visible',
          description: '<p>Old live description</p>',
          search_terms: [],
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
  const registrations = [];
  const executors = createProductOptimizationExecutors({
    sender,
    readback,
    reviewRegistrar: {
      async register(input) {
        registrations.push(input);
        return { state: 'pending' };
      },
    },
  });
  const toolPlan = {
    storeCode: STORE,
    productId: PRODUCT_ID,
    body: {
      save_mode: 'LISTING',
      title: 'Breathable Running Shoes Lightweight Sports Trainers For Daily Wear',
      description: '<p>Detailed running shoes description with factual product features.</p>',
      search_terms: ['running shoes'],
    },
  };
  const claim = {
    requestId: '00000000-0000-4000-8000-000000000901',
    nodeCode: 'listing.optimization.publish',
    shopCode: STORE,
    plan: {
      toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
      toolPlan,
      proposalSha256: 'b'.repeat(64),
    },
  };
  const execution = await executors['listing.optimization.publish'].execute(claim);
  assert.equal(execution.outcome, 'succeeded');
  const checked = await executors['listing.optimization.publish'].readback({
    request: claim,
    execution,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(checked.payload.platform_review_pending, true);
  assert.equal(execution.result.platform_review_pending, true);
  assert.equal(execution.result.publication_state, 'auditing');
  assert.equal(execution.result.review_tracking_registered, true);
  assert.deepEqual(registrations, [{
    requestId: '00000000-0000-4000-8000-000000000901',
    storeCode: STORE,
    productId: PRODUCT_ID,
    expectedBody: toolPlan.body,
    proposalSha256: 'b'.repeat(64),
    referenceProfileSha256: null,
  }]);
  assert.equal(requests.length, 2);
  assert.equal(
    requests[0].url.pathname,
    `/product/202509/products/${PRODUCT_ID}/partial_edit`,
  );
  assert.deepEqual(JSON.parse(requests[0].options.body), toolPlan.body);
});

test('optimization sender rejects injected SKU or image fields before network', async () => {
  let calls = 0;
  const authorization = authorizationRecorder();
  const sender = new WorkflowOfficialToolSender({
    authorizeRequest: authorization.authorize,
    fetchImpl: async () => {
      calls += 1;
      return response(500, {});
    },
    tiktokBaseUrl: 'https://example.invalid',
  });
  const invalid = await sender.send({
    toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
    plan: {
      storeCode: STORE,
      productId: PRODUCT_ID,
      body: {
        save_mode: 'LISTING',
        title: 'Breathable Running Shoes Lightweight Sports Trainers For Daily Wear',
        skus: [{ id: 'must-not-change' }],
      },
    },
  });
  assert.equal(invalid.kind, 'rejected');
  assert.equal(invalid.errorCode, 'WORKFLOW_TOOL_PLAN_INVALID');
  assert.equal(calls, 0);
});

test('local product optimization command creates proposal and frozen publish plan', async () => {
  const proposalInput = {
    storeCode: STORE,
    region: 'SG',
    product: {
      productId: PRODUCT_ID,
      status: 'ACTIVATE',
      title: 'Original Product Title For Search Exposure',
      description: '<p>Original running shoes description with enough factual detail.</p>',
      searchTerms: [],
    },
    platform: {
      suggestions: {
        TITLE: ['Breathable Running Shoes Lightweight Sports Trainers For Daily Wear'],
        DESCRIPTION: ['<p>Detailed running shoes description with factual product features.</p>'],
      },
      seoWords: ['running shoes'],
    },
  };
  const inputs = new Map([
    ['D:\\tmp\\optimization-input.json', JSON.stringify(proposalInput)],
  ]);
  const fsImpl = {
    statSync() {
      return {
        isFile() {
          return true;
        },
        size: 500,
      };
    },
    readFileSync(file) {
      return inputs.get(file);
    },
  };
  let outputText = '';
  const output = {
    write(chunk) {
      outputText += String(chunk);
    },
  };
  assert.equal(await productOptimizationMain([
    'propose',
    '--input=D:\\tmp\\optimization-input.json',
  ], { output, fsImpl }), 0);
  const proposed = JSON.parse(outputText.trim());
  assert.equal(proposed.ok, true);
  assert.equal(proposed.externalWrites, 0);
  assert.equal(proposed.proposal.recommended.readyToPublish, true);

  inputs.set('D:\\tmp\\proposal.json', JSON.stringify(proposed.proposal));
  outputText = '';
  assert.equal(await productOptimizationMain([
    'publish-plan',
    '--proposal=D:\\tmp\\proposal.json',
    `--product-id=${PRODUCT_ID}`,
    `--store-code=${STORE}`,
  ], { output, fsImpl }), 0);
  const planned = JSON.parse(outputText.trim());
  assert.equal(planned.plan.toolPlan.body.save_mode, 'LISTING');
  assert.equal(planned.externalWrites, 0);
});
