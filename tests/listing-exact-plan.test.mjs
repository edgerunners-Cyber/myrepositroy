import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runExternalWorkflow } from '../tool-factory/external-workflow-runtime.mjs';
import {
  createFixedListingExecutors,
} from '../workflow-platform/fixed-node-executors.mjs';
import {
  freezeListingDraftPlans,
} from '../workflow-platform/listing-exact-plan-builder.mjs';

const LEGACY_LISTING_ROOT = path.resolve(
  '..',
  'tiktok-shop-workflow-imports',
  'TikTokShop-智能上架引擎-20261217',
  'TikTokShop-上架流程包',
);

function product({
  index,
  shopCode,
  productName,
  skuLine,
  stockLines = '8',
}) {
  return {
    index,
    shop_code: shopCode,
    product_name: productName,
    sku_price_lines: skuLine,
    stock_lines: stockLines,
    remark: '',
    brand_id: '0',
    category_id: '601611',
    copy: {
      title: `Exact Product ${index}`,
      description: `<p>Exact product ${index}</p>`,
    },
    uploaded_images: [{
      uri: `tos://workflow/main-${index}.jpg`,
      url: `https://cdn.example.invalid/main-${index}.jpg`,
      name: `main-${index}.jpg`,
    }],
  };
}

function planInput(products) {
  return {
    schema_version: 'workflow-listing-payload-request.v1',
    shop_profiles: {
      CNSGCBCPLLCV: {
        currency: 'SGD',
        warehouse_id: '7307509393498326785',
      },
      CNMYCBCPLLCT: {
        currency: 'MYR',
        warehouse_id: '7347860471604102930',
      },
    },
    products,
  };
}

async function bridgeResult(t, input) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-listing-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'exact-plan-input.json');
  fs.writeFileSync(source, JSON.stringify(input));
  const runtime = await runExternalWorkflow('listing.payload', {
    sourceFile: source,
    workflowPackageRoot: LEGACY_LISTING_ROOT,
    runtimeRoot: path.join(root, 'runs'),
  });
  const document = JSON.parse(fs.readFileSync(runtime.resultPath, 'utf8'));
  return { runtime, document };
}

test('exact listing payload bridge builds multi-store draft plans with global unique SKUs', async (t) => {
  const { runtime, document } = await bridgeResult(t, planInput([
    product({
      index: 0,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Multi Store SG',
      skuLine: 'GLOBAL-FIXED-0001:19.90',
    }),
    product({
      index: 1,
      shopCode: 'CNMYCBCPLLCT',
      productName: 'Multi Store MY',
      skuLine: 'GLOBAL-FIXED-0002:29.90',
    }),
  ]));
  assert.equal(runtime.ok, true);
  assert.equal(document.ok, true);
  assert.equal(document.external_writes, 0);
  assert.equal(document.products.length, 2);
  assert.deepEqual(
    document.products.map((item) => item.shop_code),
    ['CNSGCBCPLLCV', 'CNMYCBCPLLCT'],
  );
  assert.deepEqual(
    document.products.map((item) => item.payload.skus[0].seller_sku),
    ['GLOBAL-FIXED-0001', 'GLOBAL-FIXED-0002'],
  );
  assert.ok(
    document.products.every((item) => item.payload.save_mode === 'AS_DRAFT'),
  );
  assert.equal(
    Object.hasOwn(document.products[0].payload, 'pre_sale'),
    false,
  );
  assert.equal(
    document.products[0].payload.skus[0].pre_sale.type,
    'PRE_ORDER',
  );
  assert.equal(
    document.products[0].payload.skus[0].pre_sale.fulfillment_type
      .handling_duration_days,
    30,
  );
});

test('listing payload defaults blank stock to five and preserves explicit stock', async (t) => {
  const { document } = await bridgeResult(t, planInput([
    product({
      index: 0,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Blank Stock Product',
      skuLine: 'STOCK-DEFAULT-001:19.90',
      stockLines: '',
    }),
    product({
      index: 1,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Explicit Stock Product',
      skuLine: 'STOCK-EXPLICIT-002:29.90',
      stockLines: '0',
    }),
  ]));
  assert.equal(document.ok, true);
  assert.equal(
    document.products[0].payload.skus[0].inventory[0].quantity,
    5,
  );
  assert.equal(
    document.products[1].payload.skus[0].inventory[0].quantity,
    0,
  );
});

test('SKU collision blocks across shops both before and after legacy sanitization', async (t) => {
  const rawDuplicate = await bridgeResult(t, planInput([
    product({
      index: 0,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Raw Duplicate SG',
      skuLine: 'SAME-SKU:10',
    }),
    product({
      index: 1,
      shopCode: 'CNMYCBCPLLCT',
      productName: 'Raw Duplicate MY',
      skuLine: 'same-sku:12',
    }),
  ]));
  assert.equal(rawDuplicate.document.ok, false);
  assert.equal(rawDuplicate.document.products.length, 0);
  assert.deepEqual(
    rawDuplicate.document.blocked.map((item) => item.reason),
    ['sku_code_duplicate', 'sku_code_duplicate'],
  );

  const sanitizedDuplicate = await bridgeResult(t, planInput([
    product({
      index: 0,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Sanitized Collision SG',
      skuLine: 'A/B:10',
    }),
    product({
      index: 1,
      shopCode: 'CNMYCBCPLLCT',
      productName: 'Sanitized Collision MY',
      skuLine: 'AB:12',
    }),
  ]));
  assert.equal(sanitizedDuplicate.document.ok, false);
  assert.equal(sanitizedDuplicate.document.products.length, 0);
  assert.deepEqual(
    sanitizedDuplicate.document.blocked.map((item) => item.reason),
    ['seller_sku_duplicate', 'seller_sku_duplicate'],
  );
});

test('exact plan builder reserves global SKU identities and preserves per-row stores', async (t) => {
  const { document } = await bridgeResult(t, planInput([
    product({
      index: 0,
      shopCode: 'CNSGCBCPLLCV',
      productName: 'Reserve SG',
      skuLine: 'RESERVE-GLOBAL-001:19.90',
    }),
    product({
      index: 1,
      shopCode: 'CNMYCBCPLLCT',
      productName: 'Reserve MY',
      skuLine: 'RESERVE-GLOBAL-002:29.90',
    }),
  ]));
  const reservations = [];
  const registry = {
    async reserveExactPayload(input) {
      reservations.push(input);
      return {
        ok: true,
        reservationOwner: `sku-reservation:run-exact-001:${input.productIndex}`,
      };
    },
  };
  const frozen = await freezeListingDraftPlans({
    payloadResult: document,
    skuRegistry: registry,
    ownerRunId: 'run-exact-001',
  });
  assert.equal(frozen.ok, true);
  assert.equal(frozen.plans.length, 2);
  assert.deepEqual(
    frozen.plans.map((item) => item.plan.toolPlan.storeCode),
    ['CNSGCBCPLLCV', 'CNMYCBCPLLCT'],
  );
  assert.deepEqual(
    frozen.plans.map((item) => item.plan.reservationOwner),
    [
      'sku-reservation:run-exact-001:0',
      'sku-reservation:run-exact-001:1',
    ],
  );
  assert.equal(reservations.length, 2);
});

test('draft executor requires SKU reservation and binds only after confirmed readback', async () => {
  const bindings = [];
  const presales = [];
  let sends = 0;
  const registry = {
    async confirmBinding(input) {
      bindings.push(input);
      return { ok: true, bound: 1 };
    },
  };
  const executors = createFixedListingExecutors({
    skuRegistry: registry,
    presaleRegistry: {
      async registerCreated(input) {
        presales.push(input);
        return {
          registered: true,
          renewalId: '00000000-0000-4000-8000-000000000901',
          nextDueAt: '2027-01-30T00:00:00.000Z',
        };
      },
    },
    sender: {
      async send() {
        sends += 1;
        return {
          kind: 'accepted',
          responseBytes: Buffer.from(JSON.stringify({
            code: 0,
            data: {
              product_id: '1729384000000000001',
            },
          })),
        };
      },
    },
    readback: {
      async read() {
        return {
          confirmed: true,
          payload: {
            product_id: '1729384000000000001',
            confirmed: true,
          },
        };
      },
    },
  });
  const claim = {
    nodeCode: 'listing.product.draft.create',
    shopCode: 'CNSGCBCPLLCV',
    plan: {
      toolName: 'tiktok.product.create',
      toolPlan: {
        storeCode: 'CNSGCBCPLLCV',
        body: {
          save_mode: 'AS_DRAFT',
          skus: [{
            seller_sku: 'RESERVED-001',
            pre_sale: {
              type: 'PRE_ORDER',
              fulfillment_type: { handling_duration_days: 30 },
            },
          }],
        },
      },
      reservationOwner: 'sku-reservation:run-exact-002:0',
    },
  };
  const execution = await executors['listing.product.draft.create'].execute(claim);
  assert.equal(execution.outcome, 'succeeded');
  const checked = await executors['listing.product.draft.create'].readback({
    request: claim,
    execution,
  });
  assert.equal(checked.confirmed, true);
  assert.equal(sends, 1);
  assert.deepEqual(bindings, [{
    reservationOwner: 'sku-reservation:run-exact-002:0',
    productId: '1729384000000000001',
  }]);
  assert.equal(presales.length, 1);
  assert.equal(presales[0].productId, '1729384000000000001');
  assert.equal(execution.result.presale_renewal_id, '00000000-0000-4000-8000-000000000901');

  const unreserved = await executors['listing.product.draft.create'].execute({
    ...claim,
    plan: {
      toolName: claim.plan.toolName,
      toolPlan: claim.plan.toolPlan,
    },
  });
  assert.equal(unreserved.outcome, 'blocked');
  assert.equal(sends, 1);
});
