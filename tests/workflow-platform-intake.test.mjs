import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  excelPlanningResultToRequests,
  feishuRecordsToRequests,
} from '../workflow-platform/intake-adapters.mjs';
import { getWorkflowNode } from '../workflow-platform/catalog.mjs';

const IMAGE_SHA = 'a'.repeat(64);
const INPUT_SHA = 'b'.repeat(64);

function runtimeResult() {
  return {
    runId: 'run-001',
    inputSha256: INPUT_SHA,
  };
}

function envelope() {
  return {
    external_writes: 0,
    execution_authority: 'none',
  };
}

function listingProduct(overrides = {}) {
  return {
    'Shop Code': 'CNSGCBCPLLCV',
    商品名称: '测试商品',
    图片: 'main.png',
    SKU与价格: 'SKU-A | 19.90 | 10',
    库存: '8',
    预售到货时间: '',
    品牌ID: '123',
    币种: 'SGD',
    视频链接: '',
    仓库ID: 'WH-SG',
    商品ID: '',
    备注: '可售',
    原始粘贴内容: '{"不可进入标准请求":true}',
    ...overrides,
  };
}

function listingResult(products = [listingProduct()]) {
  return {
    ...envelope(),
    products,
    image_artifacts: [{
      path: 'input/images/main.png',
      name: 'main.png',
      bytes: 128,
      sha256: IMAGE_SHA,
    }],
  };
}

function listingRecord(overrides = {}) {
  return {
    recordId: 'rec-001',
    lastModifiedTime: 1798611600000,
    fields: {
      Workflow: 'auto_listing',
      'Request State': '待执行',
      Action: '草稿',
      'Shop Code': 'CNSGCBCPLLCV',
      商品名称: '测试商品',
      图片: [{
        sha256: IMAGE_SHA,
        object_key: `workflow-inputs/sha256/${IMAGE_SHA}`,
        use_case: 'MAIN_IMAGE',
        order: 0,
      }],
      SKU与价格: 'SKU-A | 19.90 | 10',
      库存: '8',
      预售到货时间: '',
      品牌ID: '123',
      币种: 'SGD',
      视频链接: '',
      仓库ID: 'WH-SG',
      商品ID: '',
      备注: '可售',
      'Record ID': 'rec-001',
      'Approval Link': 'https://approval.invalid/not-an-input',
      Tap: 'output-only',
      'Updated At': 'output-only',
      Result: 'output-only',
      ...overrides,
    },
  };
}

test('Excel and Feishu listing rows share canonical payload and idempotency key', () => {
  const excel = excelPlanningResultToRequests({
    workflowCode: 'auto_listing',
    runtimeResult: runtimeResult(),
    resultDocument: listingResult(),
    ruleVersion: 'legacy-listing-20261217',
  });
  const feishu = feishuRecordsToRequests({
    records: [listingRecord()],
    ruleVersion: 'legacy-listing-20261217',
  });
  assert.equal(excel.requests.length, 1);
  assert.equal(feishu.requests.length, 1);
  assert.deepEqual(
    excel.requests[0].request.payload,
    feishu.requests[0].request.payload,
  );
  assert.equal(
    excel.requests[0].request.idempotency_key,
    feishu.requests[0].request.idempotency_key,
  );
  assert.equal(
    excel.requests[0].request.node_code,
    'listing.product.draft.create',
  );
  assert.equal(getWorkflowNode('listing.product.draft.create').approvalPolicy, 'none');
  assert.equal(excel.requests[0].request.payload.remark, '可售');
  assert.doesNotMatch(
    JSON.stringify(excel.requests[0].request.payload),
    /原始粘贴内容|不可进入标准请求/u,
  );
});

test('Feishu intake ignores output columns and skips records that are not pending', () => {
  const pending = feishuRecordsToRequests({
    records: [listingRecord({
      'Approval Link': 'https://approval.invalid/x',
      Tap: 'https://cdn.invalid/tap?signature=output-only',
      'Updated At': '2026-12-30T09:00:00Z',
      Result: 'never-an-input',
    })],
  });
  assert.equal(pending.requests.length, 1);
  assert.equal('Approval Link' in pending.requests[0].request.payload, false);
  assert.equal('Tap' in pending.requests[0].request.payload, false);

  const skipped = feishuRecordsToRequests({
    records: [listingRecord({ 'Request State': '已完成' })],
  });
  assert.equal(skipped.requests.length, 0);
  assert.deepEqual(skipped.skipped, [{
    recordId: 'rec-001',
    reason: 'request_state_not_pending',
  }]);
});

test('listing actions require only fields needed by their node', () => {
  const activate = feishuRecordsToRequests({
    records: [listingRecord({
      Action: 'activate',
      商品名称: '',
      图片: [],
      SKU与价格: '',
      库存: '',
      商品ID: '13800138000',
    })],
  });
  assert.equal(activate.requests.length, 1);
  assert.equal(
    activate.requests[0].request.node_code,
    'listing.product.activate',
  );
  assert.equal(
    activate.requests[0].request.payload.product_id,
    '13800138000',
  );
  assert.equal(
    getWorkflowNode('listing.product.activate').approvalPolicy,
    'one_active_member',
  );
  assert.deepEqual(activate.requests[0].plan, {
    toolName: 'tiktok.product.activate',
    toolPlan: {
      storeCode: 'CNSGCBCPLLCV',
      productId: '13800138000',
    },
  });

  const draftMissing = feishuRecordsToRequests({
    records: [listingRecord({ 商品名称: '', 图片: [] })],
  });
  assert.equal(draftMissing.requests.length, 0);
  assert.match(draftMissing.blocked[0].reason, /product_name_missing/u);

  const activateMissing = feishuRecordsToRequests({
    records: [listingRecord({
      Action: 'activate',
      商品名称: '',
      图片: [],
      SKU与价格: '',
      库存: '',
      商品ID: '',
    })],
  });
  assert.equal(activateMissing.requests.length, 0);
  assert.equal(activateMissing.blocked[0].reason, 'product_id_missing');

  const exactPricePlan = {
    toolName: 'tiktok.product.price.update',
    toolPlan: {
      storeCode: 'CNSGCBCPLLCV',
      productId: '13800138000',
      body: {
        skus: [{
          id: '9000000000000000001',
          price: { amount: '19.90', currency: 'SGD' },
        }],
      },
    },
  };
  const priceRecord = listingRecord({
    Action: 'price',
    商品ID: '13800138000',
    SKU与价格: 'SKU-A | 19.90 | 10',
  });
  priceRecord.recordId = 'rec-price';
  const exactPrice = feishuRecordsToRequests({
    records: [priceRecord],
    exactListingPlans: new Map([['rec-price', exactPricePlan]]),
  });
  assert.equal(exactPrice.requests.length, 1);
  assert.deepEqual(exactPrice.requests[0].plan, exactPricePlan);

  const wrongToolPrice = feishuRecordsToRequests({
    records: [priceRecord],
    exactListingPlans: new Map([[
      'rec-price',
      {
        toolName: 'tiktok.product.delete',
        toolPlan: exactPricePlan.toolPlan,
      },
    ]]),
  });
  assert.equal(wrongToolPrice.requests.length, 0);
  assert.equal(wrongToolPrice.blocked[0].reason, 'listing_exact_plan_invalid');
});

test('unknown, duplicate, credential, PII and signed URL fields block only their row', () => {
  const records = [
    listingRecord({ 神秘字段: 'x' }),
    listingRecord({ product_name: '重复商品名称' }),
    listingRecord({ 'Access Token': 'must-not-leak' }),
    listingRecord({ 邮箱: 'buyer@example.test' }),
    listingRecord({ 视频链接: 'https://cdn.example.test/video?signature=secret' }),
    listingRecord(),
  ];
  records.forEach((record, index) => {
    record.recordId = `rec-10${index}`;
  });
  const result = feishuRecordsToRequests({ records });
  assert.equal(result.requests.length, 1);
  assert.equal(result.blocked.length, 5);
  assert.equal(result.blocked[0].reason, 'unknown_field:神秘字段');
  assert.equal(result.blocked[1].reason, 'duplicate_mapping:product_name');
  assert.equal(result.blocked[2].reason, 'input_security_policy_blocked');
  assert.equal(result.blocked[3].reason, 'input_security_policy_blocked');
  assert.equal(result.blocked[4].reason, 'input_security_policy_blocked');
  assert.doesNotMatch(
    JSON.stringify(result),
    /must-not-leak|buyer@example\.test|signature=secret/u,
  );
});

test('Excel and Feishu TAP rows share canonical payload while approval needs exact plan', () => {
  const exactPlan = {
    shopCode: 'CNSGCBCPLLCV',
    region: 'SG',
    productId: '1729384',
    campaignId: '7001',
    categoryAssetCipher: 'SG-CIPHER',
    creatorCommissionRate: 800,
    sourceRowId: 'rec-001',
  };
  const excel = excelPlanningResultToRequests({
    workflowCode: 'tap_link_export',
    runtimeResult: runtimeResult(),
    resultDocument: {
      ...envelope(),
      candidates: [{
        state: 'factory_plan_candidate',
        plan: exactPlan,
      }],
    },
    ruleVersion: 'legacy-tap-links-20261218',
  });
  const feishu = feishuRecordsToRequests({
    records: [{
      recordId: 'rec-001',
      fields: {
        Workflow: 'tap_link_export',
        'Request State': 'pending_execution',
        Action: 'generate',
        'Shop Code': 'CNSGCBCPLLCV',
        pid: '1729384',
        'Campaign ID': '7001',
        rate: 800,
      },
    }],
    ruleVersion: 'legacy-tap-links-20261218',
  });
  assert.equal(excel.requests.length, 1);
  assert.equal(feishu.requests.length, 1);
  assert.deepEqual(
    excel.requests[0].request.payload,
    feishu.requests[0].request.payload,
  );
  assert.equal(
    excel.requests[0].request.idempotency_key,
    feishu.requests[0].request.idempotency_key,
  );
  assert.equal(getWorkflowNode('tap.link.generate').approvalPolicy, 'none');

  const overrideRecord = {
    recordId: 'rec-002',
    fields: {
      Workflow: 'tap_link_export',
      'Request State': '待执行',
      Action: 'override_rate',
      'Shop Code': 'CNSGCBCPLLCV',
      pid: '1729384',
      'Campaign ID': '7001',
      rate: 900,
    },
  };
  const missingPlan = feishuRecordsToRequests({ records: [overrideRecord] });
  assert.equal(missingPlan.requests.length, 0);
  assert.equal(missingPlan.blocked[0].reason, 'tap_exact_plan_required');

  const approvedPlan = {
    shopCode: 'CNSGCBCPLLCV',
    region: 'SG',
    productId: '1729384',
    campaignId: '7001',
    categoryAssetCipher: 'SG-CIPHER',
    creatorCommissionRate: 900,
    sourceRowId: 'rec-002',
  };
  const withPlan = feishuRecordsToRequests({
    records: [overrideRecord],
    exactTapPlans: new Map([['rec-002', approvedPlan]]),
  });
  assert.equal(withPlan.requests.length, 1);
  assert.deepEqual(withPlan.requests[0].plan, approvedPlan);
  assert.equal(
    getWorkflowNode('tap.rate.override').approvalPolicy,
    'one_active_member',
  );
});

test('one requirement batch carries independent store plans for listing and TAP', () => {
  const sgListing = listingRecord({
    Action: 'activate',
    商品名称: '',
    图片: [],
    SKU与价格: '',
    库存: '',
    商品ID: '1729384000000000001',
  });
  sgListing.recordId = 'rec-listing-sg';
  const myListing = listingRecord({
    Action: 'activate',
    'Shop Code': 'CNMYCBCPLLCT',
    商品名称: '',
    图片: [],
    SKU与价格: '',
    库存: '',
    商品ID: '1729384000000000001',
  });
  myListing.recordId = 'rec-listing-my';
  const listing = feishuRecordsToRequests({
    records: [sgListing, myListing],
  });
  assert.equal(listing.requests.length, 2);
  assert.deepEqual(
    listing.requests.map(({ request, plan }) => ({
      shopCode: request.shop_code,
      planStore: plan.toolPlan.storeCode,
    })),
    [
      { shopCode: 'CNSGCBCPLLCV', planStore: 'CNSGCBCPLLCV' },
      { shopCode: 'CNMYCBCPLLCT', planStore: 'CNMYCBCPLLCT' },
    ],
  );

  const tapRecords = [
    ['rec-tap-sg', 'CNSGCBCPLLCV', 'SG'],
    ['rec-tap-my', 'CNMYCBCPLLCT', 'MY'],
  ].map(([recordId, shopCode, region]) => ({
    recordId,
    fields: {
      Workflow: 'tap_link_export',
      'Request State': '待执行',
      Action: 'generate',
      'Shop Code': shopCode,
      pid: '1729384',
      'Campaign ID': '7001',
      rate: 800,
    },
  }));
  const exactTapPlans = new Map(tapRecords.map((record) => {
    const shopCode = record.fields['Shop Code'];
    return [record.recordId, {
      shopCode,
      region: shopCode === 'CNSGCBCPLLCV' ? 'SG' : 'MY',
      productId: '1729384',
      campaignId: '7001',
      categoryAssetCipher: `CIPHER-${shopCode}`,
      creatorCommissionRate: 800,
      sourceRowId: record.recordId,
    }];
  }));
  const tap = feishuRecordsToRequests({
    records: tapRecords,
    exactTapPlans,
  });
  assert.equal(tap.requests.length, 2);
  assert.deepEqual(
    tap.requests.map(({ request, plan }) => ({
      shopCode: request.shop_code,
      planShop: plan.shopCode,
    })),
    [
      { shopCode: 'CNSGCBCPLLCV', planShop: 'CNSGCBCPLLCV' },
      { shopCode: 'CNMYCBCPLLCT', planShop: 'CNMYCBCPLLCT' },
    ],
  );
});

test('intake output stays plan-only with zero external write authority', () => {
  const output = feishuRecordsToRequests({ records: [listingRecord()] });
  assert.equal(output.externalWrites, 0);
  assert.equal(output.executionAuthority, 'none');
  assert.equal(
    crypto.createHash('sha256')
      .update(JSON.stringify(output.requests[0].request.payload))
      .digest('hex')
      .length,
    64,
  );
});
