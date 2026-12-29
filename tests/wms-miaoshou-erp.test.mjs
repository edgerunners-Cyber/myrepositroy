import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  loadProviderManifests,
  validateProviderManifest,
} from '../lib/wms-provider-contract.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  MiaoshouErpMcpClient,
} from '../lib/wms/providers/miaoshou_erp/mcp-client.mjs';
import {
  createMiaoshouNormalizer,
} from '../lib/wms/providers/miaoshou_erp/normalize.mjs';
import {
  loadWriteCapabilityCatalog,
  validateWriteCapabilityCatalog,
  writeCapabilitySummary,
} from '../lib/wms/write-capability-catalog.mjs';
import {
  loadWriteCapabilityContracts,
  validateWriteCapabilityContracts,
} from '../lib/wms/controlled-write-contracts.mjs';
import {
  buildControlledWritePlan,
  jsonPointer,
} from '../lib/wms/controlled-write-workflow.mjs';

const providers = path.join(projectRoot, 'config', 'wms', 'providers');
const manifest = loadProviderManifests(providers)
  .map((item) => item.manifest)
  .find((item) => item.providerCode === 'miaoshou_erp');

test('Miaoshou ERP manifest is read-only and separate from Boostware', () => {
  assert.deepEqual(validateProviderManifest(manifest), []);
  assert.equal(manifest.service.transport, 'streamable_http_mcp');
  assert.equal(manifest.authentication.credentialVaultNamespace, 'wms/miaoshou_erp');
  assert.equal(
    manifest.readOnlyTools.includes('ewmGoodsOperateAddGoods'),
    false,
  );
  assert.equal(
    manifest.prohibitedTools.includes('ewmGoodsOperateAddGoods'),
    true,
  );
});

test('MCP client injects header, calls only allowlisted reads, and rejects writes', async () => {
  const calls = [];
  const responses = [
    new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'miaoshou-erp-mcp', version: '1.0.0' },
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    new Response('', { status: 202 }),
    new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            result: 'success',
            code: 'success',
            message: '',
            data: { warehouseList: [], total: 0 },
          }),
        }],
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ];
  const client = new MiaoshouErpMcpClient({
    manifest,
    vault: { getSecret: (name) => name === 'mcp-key' ? 'test-key' : null },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return responses.shift();
    },
  });
  const result = await client.callReadTool(
    'ewmWarehouseFetchSearchWarehousePage',
    { page: 1, pageSize: 10 },
  );
  assert.equal(result.json.result, 'success');
  assert.equal(calls[0].init.headers['X-Mcp-Key'], 'test-key');
  assert.equal(calls.length, 3);
  await assert.rejects(
    () => client.callReadTool('ewmGoodsOperateAddGoods', {}),
    (error) => error.code === 'MIAOSHOU_MCP_TOOL_NOT_ALLOWED',
  );
  assert.equal(calls.length, 3);
});

test('Miaoshou normalizers keep warehouse facts and exclude PII and finance', () => {
  const normalizer = createMiaoshouNormalizer();
  const warehouse = normalizer.normalizeWarehouse({
    warehouseId: 10,
    warehouseName: 'SG Warehouse',
    address: 'Private street',
    fullAddress: 'Private full address',
  }).roots[0];
  assert.equal(warehouse.recordKey, '10');
  assert.equal(JSON.stringify(warehouse).includes('Private'), false);

  const product = normalizer.normalizeProduct({
    goodsId: 100,
    goodsSkuId: 200,
    goodsSkuOuterId: 'SKU-200',
    goodsName: 'Product',
    goodsMode: 'single',
    purchasePrice: '9.99',
    lastPurchasePrice: '8.88',
    logoUrl: 'https://example.test/logo.jpg',
    weight: '1.2',
    width: '10',
    height: '11',
    length: '12',
  }).roots[0];
  assert.equal(product.recordKey, '100:SKU-200');
  assert.equal(JSON.stringify(product).includes('9.99'), false);
  assert.equal(JSON.stringify(product).includes('https://'), false);

  const inventory = normalizer.normalizeInventory({
    goodsId: 100,
    goodsSkuId: 200,
    warehouseId: 10,
    stockNum: '15',
    availableStockNum: '12',
    lockedStockNum: '3',
    onWayNum: '2',
    onPlanNum: '4',
  }).roots[0];
  const balance = inventory.observations[0].columns;
  assert.equal(balance.external_sku, '200');
  assert.equal(balance.on_hand_quantity, 15);
  assert.equal(balance.allocated_quantity, 3);
  assert.equal(balance.available_quantity, 12);
  assert.equal(balance.in_transit_quantity, 2);

  const packageRoot = normalizer.normalizePackage({
    opOrderPackageId: 300,
    appPackageNo: 'APP-300',
    appPackageStatus: 'SHIPPED',
    appPackageStatusText: 'Shipped',
    logisticsNo: 'TRACK-300',
    consigneeInfo: { city: 'Private City' },
    orderInfo: {
      opOrderId: 400,
      platformOrderSn: 'ORDER-400',
      buyerMessage: 'private buyer text',
      payAmount: 99,
    },
    items: [{
      opOrderItemId: 'line-1',
      platformItemId: 'item-1',
      platformOuterSkuId: 'sku-1',
      quantity: 2,
      title: 'private title',
      originalPrice: 50,
      picUrl: 'https://example.test/image.jpg',
    }],
  }).roots[0];
  const packageRow = packageRoot.observations.find((item) => item.root).columns;
  assert.equal(packageRow.external_package_id, '300');
  assert.equal(packageRow.external_order_id, '400');
  assert.equal(packageRow.tracking_number, 'TRACK-300');
  const serialized = JSON.stringify(packageRoot);
  assert.equal(serialized.includes('Private'), false);
  assert.equal(serialized.includes('private buyer text'), false);
  assert.equal(serialized.includes('private title'), false);
  assert.equal(serialized.includes('https://'), false);
  assert.equal(serialized.includes('originalPrice'), false);
});

test('Miaoshou write catalog is complete, distinct from reads and cannot auto-send', () => {
  const catalog = loadWriteCapabilityCatalog();
  const contracts = loadWriteCapabilityContracts();
  assert.deepEqual(validateWriteCapabilityCatalog(catalog, {
    readOnlyTools: manifest.readOnlyTools,
    prohibitedTools: manifest.prohibitedTools,
  }), []);
  assert.deepEqual(validateWriteCapabilityContracts(catalog, contracts, {
    allowedReadTools: manifest.readOnlyTools,
  }), []);
  const summary = writeCapabilitySummary(catalog);
  assert.equal(summary.capabilityCount, 20);
  assert.equal(summary.automaticExecution, false);
  assert.equal(summary.byRisk.critical + summary.byRisk.high > 0, true);
  assert.equal(summary.byState.enabled, 20);
  assert.equal(contracts.reviewState, 'reviewed');
});

test('controlled write plans bind exact arguments and readback, and reject credentials', () => {
  const catalog = loadWriteCapabilityCatalog();
  const contracts = loadWriteCapabilityContracts();
  const capability = catalog.capabilities.find(
    (item) => item.id === 'catalog.safety_stock.set',
  );
  const contract = contracts.capabilities[capability.id];
  const plan = buildControlledWritePlan({
    providerCode: 'miaoshou_erp',
    sourceAccountId: '00000000-0000-4000-8000-000000000001',
    capability,
    contract,
    contracts,
    targetRef: 'sku-1:warehouse-1',
    arguments: {
      goodsSuggestConfigList: [{
        goodsSkuId: 1,
        warehouseId: 2,
        computeMode: 'newValue',
        safeStock: 10,
      }],
    },
    readback: {
      toolName: 'ewmStorageWarehouseGetGoodsSkuSafeStockNumList',
      params: { goodsSkuOuterIds: ['SKU-1'], warehouseId: 2 },
      pointer: '/data/list/0/safeStock',
      expected: 10,
    },
  });
  assert.match(plan.plan_hash, /^[0-9a-f]{64}$/);
  assert.equal(plan.tool_name, 'ewmGoodsOperateBatchSaveGoodsSuggestConfig');
  assert.deepEqual(jsonPointer({ a: [{ b: 1 }] }, '/a/0/b'), 1);
  assert.throws(
    () => buildControlledWritePlan({
      providerCode: 'miaoshou_erp',
      sourceAccountId: '00000000-0000-4000-8000-000000000001',
      capability,
      contract,
      contracts,
      targetRef: 'sku-1',
      arguments: { token: 'forbidden' },
      readback: plan.readback,
    }),
    (error) => error.code === 'WMS_WRITE_PLAN_CREDENTIAL_FORBIDDEN',
  );
});
