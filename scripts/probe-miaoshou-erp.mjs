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

async function probe(label, dataset, query = {}) {
  const page = await adapter.listPage(dataset, {
    page: 1,
    limit: 10,
    query,
  });
  const listKey = {
    warehouse: 'warehouseList',
    product: 'goodsSkuList',
    inventory_balance: 'goodsSkuWarehouseList',
    package: 'orderPackageList',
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

await probe('self_warehouses', 'warehouse');
await probe('sku_single', 'product', { goodsMode: 'single' });
await probe('sku_bundle', 'product', { goodsMode: 'bundle' });
await probe('self_inventory', 'inventory_balance');

const ok = checks.every((check) => check.succeeded);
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
})}\n`);
if (!ok) process.exitCode = 1;
