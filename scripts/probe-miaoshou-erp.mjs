import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { canonicalJson } from '../lib/wms-provider-contract.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

const providerCode = 'miaoshou_erp';
const outputPath = path.resolve(
  'reports',
  'miaoshou-erp-readonly-verification-v1.json',
);
const runtime = createWmsRuntime({ providerCode });
const adapter = runtime.registry.require(providerCode).adapter;
const checks = [];
const unsupportedChecks = [];

async function probe(label, dataset, query = {}, limit = 10) {
  const page = await adapter.listPage(dataset, {
    page: 1,
    limit,
    query,
  });
  const listKey = {
    warehouse: 'warehouseList',
    product: 'goodsSkuList',
    inventory_balance: 'goodsSkuWarehouseList',
    package: 'orderPackageList',
    stock_movement: 'goodsSkuWarehouseLogList',
    turnover_stat: 'goodsList',
    supplier: 'supplierList',
    purchase_order: 'goodsPurchaseOrderList',
    third_party_warehouse_auth: 'providerAuthList',
    third_party_warehouse: 'warehouseList',
    sales_stat: 'goodsSaleList',
    order_stat_item: 'statList',
    after_sales_cancel: 'cancelList',
    after_sales_return: 'returnList',
  }[dataset];
  const records = page.json?.data?.[listKey];
  if (!Array.isArray(records)) {
    throw new Error(`Miaoshou ${label} list missing`);
  }
  let normalizedRoots = 0;
  for (const record of records) {
    const normalized = adapter.normalizeList(dataset, record);
    normalizedRoots += normalized.roots?.length ?? 0;
  }
  checks.push({
    label,
    dataset,
    query_keys: Object.keys(query).sort(),
    returned_rows: records.length,
    expected_total: Number.isSafeInteger(page.json?.data?.total)
      ? page.json.data.total
      : null,
    normalized_roots: normalizedRoots,
    succeeded: normalizedRoots === records.length,
  });
}

async function probeAfterSalesCancelPagination(query) {
  const first = await adapter.listPage('after_sales_cancel', {
    page: 1,
    limit: 20,
    query,
  });
  const second = await adapter.listPage('after_sales_cancel', {
    page: 2,
    limit: 20,
    query,
  });
  const rows = (page) => page.json?.data?.cancelList ?? [];
  const ids = (page) => rows(page)
    .map((row) => String(row.opOrderCancelId ?? row.platformOrderSn ?? ''))
    .filter(Boolean);
  const firstIds = ids(first);
  const secondIds = ids(second);
  const firstSet = new Set(firstIds);
  const freshSecondPageIds = secondIds.filter((id) => !firstSet.has(id));
  const detected =
    firstIds.length > 0
    && secondIds.length > 0
    && freshSecondPageIds.length === 0;
  unsupportedChecks.push({
    label: 'after_sales_cancellations',
    dataset: 'after_sales_cancel',
    reason_code: 'official_duplicate_page_payload',
    expected_total: Number.isSafeInteger(second.json?.data?.total)
      ? second.json.data.total
      : null,
    page_1_rows: firstIds.length,
    page_2_rows: secondIds.length,
    page_2_fresh_ids: freshSecondPageIds.length,
    detected,
  });
}

await probe('self_warehouses', 'warehouse');
await probe('sku_single', 'product', { goodsMode: 'single' });
await probe('sku_bundle', 'product', { goodsMode: 'bundle' });
const detailSource = await adapter.listPage('product', {
  page: 1,
  limit: 10,
  query: { goodsMode: 'single' },
});
const detailGoodsId = detailSource.json?.data?.goodsSkuList?.[0]?.goodsId;
if (detailGoodsId == null) {
  throw new Error('Miaoshou product detail source missing');
}
const productDetail = await adapter.getDetail('product', String(detailGoodsId));
const normalizedDetail = adapter.normalizeDetail('product', productDetail.json);
const detailRows =
  productDetail.json?.data?.goodsDetail?.skuList?.length ?? 0;
checks.push({
  label: 'product_detail',
  dataset: 'product',
  query_keys: ['goodsId'],
  returned_rows: detailRows,
  expected_total: detailRows,
  normalized_roots: normalizedDetail.roots.length,
  succeeded: detailRows > 0 && normalizedDetail.roots.length === detailRows,
});
await probe('self_inventory', 'inventory_balance');
await probe('stock_movements', 'stock_movement');
const now = new Date();
const dateInSingapore = (instant) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
};
const endDate = dateInSingapore(now);
const startDate = new Date(`${endDate}T00:00:00.000Z`);
startDate.setUTCDate(startDate.getUTCDate() - 30);
await probe('turnover_stats', 'turnover_stat', {
  gmtStart: startDate.toISOString().slice(0, 10),
  gmtEnd: endDate,
});
await probe('suppliers', 'supplier');
await probe('purchase_orders', 'purchase_order');
await probe('third_party_warehouse_auth', 'third_party_warehouse_auth');
await probe('third_party_warehouse_fbt', 'third_party_warehouse', {
  platformWarehouseType: 'FBT',
});
await probe('third_party_warehouse_fba', 'third_party_warehouse', {
  platformWarehouseType: 'FBA',
});
await probe('sales_stats', 'sales_stat', {
  gmtStart: startDate.toISOString().slice(0, 10),
  gmtEnd: endDate,
});
await probe('order_stats_by_sku', 'order_stat_item', {
  dtStart: startDate.toISOString().slice(0, 10),
  dtEnd: endDate,
  currency: 'SGD',
  dimension: 'sku',
});
await probeAfterSalesCancelPagination({
  platform: 'tiktok',
  gmtStartFrom: startDate.toISOString().slice(0, 10),
  gmtStartTo: endDate,
});
await probe('after_sales_returns', 'after_sales_return', {
  platform: 'tiktok',
  gmtStartFrom: startDate.toISOString().slice(0, 10),
  gmtStartTo: endDate,
}, 20);

const ok =
  checks.every((check) => check.succeeded)
  && unsupportedChecks.every((check) => check.detected);
const evidence = {
  schema_version: 1,
  report: 'miaoshou-erp-readonly-verification-v1',
  provider_code: providerCode,
  mcp_server: {
    name: 'miaoshou-erp-mcp',
    version: '1.0.0',
    protocol_version: '2025-03-26',
  },
  generated_at: new Date().toISOString(),
  read_only: true,
  external_writes: 0,
  credential_exposed: false,
  checks,
  unsupported_checks: unsupportedChecks,
  ok,
};
const evidenceSha256 = crypto
  .createHash('sha256')
  .update(canonicalJson(evidence))
  .digest('hex');
const report = { ...evidence, evidence_sha256: evidenceSha256 };
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({
  ok,
  output: outputPath,
  evidenceSha256,
  checks,
  unsupportedChecks,
})}\n`);
if (!ok) process.exitCode = 1;
