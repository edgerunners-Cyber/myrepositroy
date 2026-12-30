import assert from 'node:assert/strict';
import test from 'node:test';

import { validateProviderManifest } from '../lib/wms-provider-contract.mjs';
import { loadValidatedWmsProviders } from '../lib/wms/registry.mjs';
import { createMiaoshouErpAdapter } from '../lib/wms/providers/miaoshou_erp/adapter.mjs';
import { createMiaoshouNormalizer } from '../lib/wms/providers/miaoshou_erp/normalize.mjs';

const manifest = loadValidatedWmsProviders().find(
  ({ manifest: candidate }) => candidate.providerCode === 'miaoshou_erp',
).manifest;

test('Miaoshou extended reads are explicit, allowlisted, and provider scoped', () => {
  assert.deepEqual(validateProviderManifest(manifest), []);
  const requiredDatasets = [
    'third_party_warehouse_auth',
    'third_party_warehouse',
    'sales_stat',
    'order_stat_item',
    'after_sales_cancel',
    'after_sales_return',
  ];
  for (const dataset of requiredDatasets) {
    assert.ok(manifest.datasets[dataset], `missing dataset ${dataset}`);
  }
  assert.equal(manifest.capabilities.sales_stat, 'supported');
  assert.equal(manifest.capabilities.order_stat_item, 'supported');
  assert.equal(manifest.capabilities.after_sales_return, 'supported');
  assert.equal(manifest.capabilities.after_sales_cancel, 'unsupported');
  assert.equal(manifest.capabilities.sales_analysis_v2, 'unsupported');
  assert.equal(manifest.capabilities.shipment_package, 'unsupported');
  for (const tool of [
    'ewmStatGoodsSaleDataSearchGoodsSaleDataPage',
    'orderDataOrderStatSearchItemStatList',
    'orderAfterSalesFetchOrderCancelList',
    'orderAfterSalesFetchOrderReturnList',
  ]) {
    assert.equal(manifest.readOnlyTools.includes(tool), true);
    assert.equal(manifest.prohibitedTools.includes(tool), false);
  }
});

test('Miaoshou third-party warehouse read partitions both supported types', async () => {
  const calls = [];
  const client = {
    async callReadTool(toolName, params) {
      calls.push({ toolName, params });
      const type = params.platformWarehouseType;
      return {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: {
            warehouseList: type === 'FBT'
              ? [{
                  warehouseId: 501,
                  platformWarehouseType: 'FBT',
                  warehouseName: 'FBT warehouse',
                  address: 'private address',
                }]
              : [],
            total: type === 'FBT' ? 1 : 0,
          },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  const pages = [];
  for await (const page of adapter.walkList('third_party_warehouse')) {
    pages.push(page);
  }
  assert.deepEqual(
    calls.map((call) => call.params.platformWarehouseType),
    ['FBT', 'FBA'],
  );
  assert.equal(pages.length, 2);
  assert.equal(pages[0].records[0].warehouseId, 501);
  const normalized = adapter.normalizeList(
    'third_party_warehouse',
    pages[0].records[0],
  ).roots[0];
  assert.equal(normalized.recordKey, '501');
  assert.equal(JSON.stringify(normalized).includes('private address'), false);
});

test('Miaoshou inventory identity does not depend on product normalization order', () => {
  const record = {
    goodsId: 100,
    goodsSkuId: 200,
    warehouseId: 10,
    stockNum: 15,
    availableStockNum: 12,
  };
  const fresh = createMiaoshouNormalizer().normalizeInventory(record).roots[0];
  const prefetched = createMiaoshouNormalizer();
  prefetched.normalizeProduct({
    goodsId: 100,
    goodsSkuId: 200,
    goodsSkuOuterId: 'MERCHANT-SKU-200',
  });
  const afterProduct = prefetched.normalizeInventory(record).roots[0];
  assert.equal(fresh.recordKey, '200:10');
  assert.equal(fresh.observations[0].columns.external_sku, '200');
  assert.equal(afterProduct.recordKey, fresh.recordKey);
  assert.equal(afterProduct.recordHash, fresh.recordHash);
  assert.equal(
    afterProduct.observations[0].columns.external_sku,
    fresh.observations[0].columns.external_sku,
  );
});

test('Miaoshou product detail backfills multi-mode SKUs without costs', async () => {
  const calls = [];
  const client = {
    async callReadTool(toolName, params) {
      calls.push({ toolName, params });
      return {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: {
            goodsDetail: {
              goodsId: 1481192,
              goodsName: 'Multi SKU product',
              goodsMode: 'multi',
              goodsStatus: 'ON',
              goodsSaleStatus: 'ON_SALE',
              minGoodsSkuPurchasePrice: 12.34,
              skuList: [{
                goodsSkuId: 2773439,
                goodsSkuOuterId: 'MULTI-SKU-1',
                goodsMode: 'multi',
                stockNum: 5,
                purchasePrice: 9.99,
                lastPurchasePrice: 8.88,
                goodsSkuNote: 'private note',
                logoUrl: 'https://private.test/logo.jpg',
              }],
            },
          },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  const detail = await adapter.getDetail('product', '1481192');
  assert.equal(detail.response.operationId, 'miaoshou_erp.product.detail');
  assert.deepEqual(calls, [{
    toolName: 'ewmGoodsFetchGetGoodsInfo',
    params: { goodsId: 1481192 },
  }]);
  const normalized = adapter.normalizeDetail('product', detail.json);
  assert.equal(normalized.roots.length, 1);
  assert.equal(normalized.roots[0].recordKey, '1481192:MULTI-SKU-1');
  const serialized = JSON.stringify(normalized);
  for (const forbidden of ['12.34', '9.99', '8.88', 'private note', 'https://']) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('Miaoshou sales and order statistics bind shop scope and exclude money', async () => {
  const calls = [];
  const client = {
    async callDirectReadTool(toolName, params) {
      calls.push({ direct: true, toolName, params });
      return {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: {
            shopList: [
              { shopId: 11, platform: 'tiktok' },
              { shopId: 12, platform: 'tiktok' },
            ],
          },
        },
      };
    },
    async callReadTool(toolName, params) {
      calls.push({ direct: false, toolName, params });
      const record = toolName
        === 'ewmStatGoodsSaleDataSearchGoodsSaleDataPage'
        ? {
            goodsSkuId: 201,
            orderSaleCount: 4,
            goodsSaleCount: 5,
            goodsRefundCount: 1,
            goodsSaleAmount: 99.95,
            goodsCostAmount: 41.25,
            goodsRefundAmount: 19.9,
            goodsSkuInfo: {
              goodsId: 101,
              goodsSkuId: 201,
              goodsSkuOuterId: 'SKU-201',
              logoUrl: 'https://private.test/logo.jpg',
            },
          }
        : {
            platformItemId: 'item-1',
            platformItemNum: 'ITEM-1',
            platformOuterSkuId: 'SKU-1',
            payOrderCount: 3,
            paySaleCount: 4,
            paySaleAmount: 88.88,
            refundSaleAmount: 10.1,
            validOrderCount: 2,
            validSaleCount: 3,
            refundOrderCount: 1,
            refundSaleCount: 1,
            refundRate: '25%',
          };
      return {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        text: JSON.stringify(record),
        json: {
          result: 'success',
          code: 'success',
          data: toolName
            === 'ewmStatGoodsSaleDataSearchGoodsSaleDataPage'
            ? { goodsSaleList: [record], total: 1 }
            : { statList: [record], total: 1 },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  const query = {
    gmtStart: '2026-12-01',
    gmtEnd: '2026-12-29',
    dtStart: '2026-12-01',
    dtEnd: '2026-12-29',
  };
  const sales = await adapter.listPage('sales_stat', {
    page: 1,
    limit: 10,
    query,
  });
  const orders = await adapter.listPage('order_stat_item', {
    page: 1,
    limit: 10,
    query,
  });
  const toolCalls = calls.filter((call) => call.direct === false);
  assert.deepEqual(toolCalls[0].params.shopIds, [11, 12]);
  assert.deepEqual(toolCalls[1].params.shopIds, [11, 12]);
  assert.equal(toolCalls[1].params.currency, 'SGD');
  assert.equal(toolCalls[1].params.dimension, 'sku');
  const salesRoot = adapter.normalizeList(
    'sales_stat',
    sales.json.data.goodsSaleList[0],
    query,
  ).roots[0];
  const orderRoot = adapter.normalizeList(
    'order_stat_item',
    orders.json.data.statList[0],
    query,
  ).roots[0];
  assert.deepEqual(salesRoot.observations[0].columns.payload, {
    goodsSkuId: '201',
    orderSaleCount: 4,
    goodsSaleCount: 5,
    goodsRefundCount: 1,
    rank: null,
    goodsSkuInfo: {
      goodsName: null,
      goodsMode: null,
      goodsId: '101',
      goodsSkuId: '201',
      goodsSkuOuterId: 'SKU-201',
      goodsSkuSubName: null,
      goodsSkuCustomCode: null,
    },
  });
  const serialized = JSON.stringify({ salesRoot, orderRoot });
  for (const forbidden of [
    '99.95',
    '41.25',
    '19.9',
    '88.88',
    '10.1',
    'https://',
    'SaleAmount',
    'CostAmount',
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('Miaoshou after-sales allows only safe return metadata and item quantities', () => {
  const normalizer = createMiaoshouNormalizer();
  const root = normalizer.normalizeAfterSalesReturn({
    opOrderReturnId: 901,
    opOrderId: 902,
    platformReturnSn: 'RETURN-901',
    platformOrderSn: 'ORDER-902',
    shopId: 10,
    platform: 'tiktok',
    status: 'OPEN',
    refundAmount: 77.77,
    textReason: 'private reason',
    returnTrackingNo: 'PRIVATE-TRACKING',
    consigneeInfo: { name: 'Private Buyer', phone: '12345' },
    items: [{
      platformOuterSkuId: 'SKU-1',
      platformSkuId: 'P-SKU-1',
      quantity: 2,
      title: 'private product title',
      picUrl: 'https://private.test/image.jpg',
    }],
  }, {
    platform: 'tiktok',
    gmtStartFrom: '2026-12-01',
    gmtStartTo: '2026-12-29',
  }).roots[0];
  const payload = root.observations[0].columns.payload;
  assert.equal(payload.itemCount, 1);
  assert.deepEqual(payload.items, [{
    platformOuterSkuId: 'SKU-1',
    platformSkuId: 'P-SKU-1',
    quantity: 2,
  }]);
  const serialized = JSON.stringify(root);
  for (const forbidden of [
    '77.77',
    'private reason',
    'PRIVATE-TRACKING',
    'Private Buyer',
    '12345',
    'private product title',
    'https://',
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('Miaoshou after-sales pagination uses the verified 20-row server cap', async () => {
  const calls = [];
  const total = 65;
  const client = {
    async callReadTool(toolName, params) {
      calls.push({ toolName, params });
      assert.equal(params.pageSize, 20);
      const remaining = Math.max(0, total - (params.page - 1) * 20);
      const count = Math.min(20, remaining);
      return {
        fetchedAt: '2026-12-29T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: {
            cancelList: Array.from({ length: count }, (_, index) => ({
              opOrderCancelId: `${params.page}-${index}`,
              platformOrderSn: `ORDER-${params.page}-${index}`,
            })),
            total,
          },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  const pages = [];
  for await (const page of adapter.walkList('after_sales_cancel', {
    query: {
      platform: 'tiktok',
      gmtStartFrom: '2026-12-01',
      gmtStartTo: '2026-12-29',
    },
  })) {
    pages.push(page);
  }
  assert.equal(pages.length, 4);
  assert.equal(pages.reduce((sum, page) => sum + page.records.length, 0), 65);
  assert.deepEqual(calls.map((call) => call.params.page), [1, 2, 3, 4]);
});

test('Miaoshou pagination rejects duplicate identities across valid-looking pages', async () => {
  const client = {
    async callReadTool(toolName, params) {
      const start = (params.page - 1) * params.pageSize + 1;
      const records = Array.from(
        { length: params.page === 1 ? 100 : 50 },
        (_, index) => ({
          warehouseId: params.page === 2 && index === 0
            ? 100
            : start + index,
          warehouseName: `Warehouse ${start + index}`,
        }),
      );
      return {
        fetchedAt: '2026-12-30T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: { warehouseList: records, total: 150 },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  await assert.rejects(
    async () => {
      for await (const page of adapter.walkList('warehouse')) {
        void page;
      }
    },
    /duplicate record identity across pages: first_page=1 repeated_page=2/,
  );
});

test('Miaoshou pagination rejects records without stable identity', async () => {
  const client = {
    async callReadTool() {
      return {
        fetchedAt: '2026-12-30T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: {
            warehouseList: [{ warehouseId: null, warehouseName: 'Broken row' }],
            total: 1,
          },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  await assert.rejects(
    async () => {
      for await (const page of adapter.walkList('warehouse')) {
        void page;
      }
    },
    /missing record identity on page 1/,
  );
});
