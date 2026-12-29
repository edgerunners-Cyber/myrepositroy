import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { canonicalJson } from '../lib/wms-provider-contract.mjs';
import {
  MiaoshouErpMcpClient,
} from '../lib/wms/providers/miaoshou_erp/mcp-client.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';

const providerCode = 'miaoshou_erp';
const outputPath = path.resolve(
  'reports',
  'miaoshou-erp-gap-verification-v1.json',
);
const runtime = createWmsRuntime({ providerCode });
const diagnosticReadTools = [
  'orderDataOrderStatSearchDtStat',
  'orderDataGoodsSkuSaleSearchSaleList',
  'orderPackageFetchSearchPackageList',
];
const client = new MiaoshouErpMcpClient({
  manifest: {
    ...runtime.manifest,
    readOnlyTools: [
      ...(runtime.manifest.readOnlyTools ?? []),
      ...diagnosticReadTools,
    ],
  },
  vault: runtime.vault,
});
const checks = [];

function shiftDate(date, days) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function singaporeDate(instant = new Date()) {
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
}

function singaporeDateTime(instant) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day} `
    + `${values.hour}:${values.minute}:${values.second}`;
}

function safeToolError(parsed) {
  const message = typeof parsed?.message === 'string'
    ? parsed.message
    : '';
  if (message === '没有符合条件的数据') return 'NO_MATCHING_DATA';
  if (message === '开放平台响应解析失败') return 'RESPONSE_PARSE_ERROR';
  if (message === '服务商类型不支持') return 'PROVIDER_TYPE_UNSUPPORTED';
  if (message.includes('时间范围不能超过15天')) {
    return 'RANGE_EXCEEDS_15_DAYS';
  }
  if (message.includes('结束时间不能晚于当前时间')) {
    return 'END_AFTER_CURRENT_TIME';
  }
  if (message === 'saleDetailShowType错误') return 'INVALID_DISPLAY_TYPE';
  return typeof parsed?.code === 'string'
    ? parsed.code.replaceAll(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
    : 'OFFICIAL_TOOL_FAILED';
}

async function readTool(toolName, params) {
  if (!client.allowedTools.has(toolName)) {
    throw new Error(`Miaoshou gap probe tool not allowlisted: ${toolName}`);
  }
  const response = await client.rpc('tools/call', {
    name: client.callWrapperTool,
    arguments: { toolName, params },
  });
  const text = (response?.result?.content ?? [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'NON_JSON_OFFICIAL_RESULT' };
  }
  if (
    response?.result?.isError === true
    || parsed?.result !== 'success'
    || parsed?.code !== 'success'
  ) {
    return { ok: false, code: safeToolError(parsed) };
  }
  return { ok: true, json: parsed };
}

function totalOf(result, listKey) {
  if (!result.ok) return result.code === 'NO_MATCHING_DATA' ? 0 : null;
  const value = Number(result.json?.data?.total);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function rowsOf(result, listKey) {
  if (!result.ok) return [];
  const rows = result.json?.data?.[listKey];
  return Array.isArray(rows) ? rows : [];
}

async function probePackagePartitionCompleteness() {
  const unfilteredBefore = totalOf(
    await readTool('orderPackageFetchSearchPackageList', {
      page: 1,
      pageSize: 20,
      platform: 'tiktok',
    }),
    'orderPackageList',
  );
  const dateRangeRejection = await readTool(
    'orderPackageFetchSearchPackageList',
    {
      page: 1,
      pageSize: 20,
      platform: 'tiktok',
      gmtCreateFrom: '2026-01-01 00:00:00',
      gmtCreateTo: '2026-01-20 00:00:00',
    },
  );
  const start = new Date('2026-01-01T00:00:00+08:00');
  const end = new Date(Date.now() - 5 * 60_000);
  let partitionTotal = 0;
  let maxPartitionTotal = 0;
  let scannedPartitions = 0;
  let emptyPartitions = 0;
  for (let cursor = new Date(start); cursor < end;) {
    const next = new Date(cursor);
    next.setUTCDate(next.getUTCDate() + 14);
    if (next > end) next.setTime(end.getTime());
    const result = await readTool('orderPackageFetchSearchPackageList', {
      page: 1,
      pageSize: 20,
      platform: 'tiktok',
      gmtCreateFrom: singaporeDateTime(cursor),
      gmtCreateTo: singaporeDateTime(next),
    });
    const total = totalOf(result, 'orderPackageList');
    if (total !== null) partitionTotal += total;
    if (result.code === 'NO_MATCHING_DATA') emptyPartitions += 1;
    maxPartitionTotal = Math.max(maxPartitionTotal, total ?? 0);
    scannedPartitions += 1;
    cursor = next;
  }
  const unfilteredAfter = totalOf(
    await readTool('orderPackageFetchSearchPackageList', {
      page: 1,
      pageSize: 20,
      platform: 'tiktok',
    }),
    'orderPackageList',
  );
  const stable = unfilteredBefore !== null
    && unfilteredBefore === unfilteredAfter;
  const completeByTotal = stable && partitionTotal === unfilteredBefore;
  checks.push({
    gap: 'shipment_package',
    capability_state: 'unsupported',
    detected: !completeByTotal,
    unfiltered_total: unfilteredBefore,
    unfiltered_total_after_scan: unfilteredAfter,
    partition_total: partitionTotal,
    missing_from_partition_union: stable
      ? unfilteredBefore - partitionTotal
      : null,
    scanned_partitions: scannedPartitions,
    empty_partitions: emptyPartitions,
    max_partition_total: maxPartitionTotal,
    long_range_rejection_code: dateRangeRejection.ok
      ? null
      : dateRangeRejection.code,
  });
}

async function probeCancellationPagination() {
  const today = singaporeDate();
  const startDate = shiftDate(today, -30);
  const query = {
    platform: 'tiktok',
    gmtStartFrom: startDate,
    gmtStartTo: today,
    pageSize: 20,
  };
  const first = await readTool(
    'orderAfterSalesFetchOrderCancelList',
    { ...query, page: 1 },
  );
  const second = await readTool(
    'orderAfterSalesFetchOrderCancelList',
    { ...query, page: 2 },
  );
  const idOf = (row) => String(
    row?.opOrderCancelId ?? row?.platformOrderSn ?? '',
  );
  const firstIds = rowsOf(first, 'cancelList').map(idOf).filter(Boolean);
  const secondIds = rowsOf(second, 'cancelList').map(idOf).filter(Boolean);
  const seen = new Set(firstIds);
  const freshSecond = secondIds.filter((id) => !seen.has(id));
  let partitionTotal = 0;
  let maxPartitionTotal = 0;
  let densePartitionDate = null;
  for (let date = startDate; date < today; date = shiftDate(date, 1)) {
    const result = await readTool(
      'orderAfterSalesFetchOrderCancelList',
      {
        platform: 'tiktok',
        gmtStartFrom: date,
        gmtStartTo: shiftDate(date, 1),
        page: 1,
        pageSize: 20,
      },
    );
    const total = totalOf(result, 'cancelList');
    if (total !== null) partitionTotal += total;
    if ((total ?? 0) > maxPartitionTotal) {
      maxPartitionTotal = total;
      densePartitionDate = date;
    }
  }
  let densePartitionFreshSecond = null;
  if (densePartitionDate) {
    const denseFirst = await readTool(
      'orderAfterSalesFetchOrderCancelList',
      {
        platform: 'tiktok',
        gmtStartFrom: densePartitionDate,
        gmtStartTo: shiftDate(densePartitionDate, 1),
        page: 1,
        pageSize: 20,
      },
    );
    const denseSecond = await readTool(
      'orderAfterSalesFetchOrderCancelList',
      {
        platform: 'tiktok',
        gmtStartFrom: densePartitionDate,
        gmtStartTo: shiftDate(densePartitionDate, 1),
        page: 2,
        pageSize: 20,
      },
    );
    const denseSeen = new Set(
      rowsOf(denseFirst, 'cancelList').map(idOf).filter(Boolean),
    );
    densePartitionFreshSecond = rowsOf(denseSecond, 'cancelList')
      .map(idOf)
      .filter((id) => id && !denseSeen.has(id))
      .length;
  }
  const broadTotal = totalOf(first, 'cancelList');
  const duplicatePagination = secondIds.length > 0
    && freshSecond.length === 0;
  checks.push({
    gap: 'after_sales_cancel',
    capability_state: 'unsupported',
    detected: broadTotal !== null
      && broadTotal > seen.size
      && (duplicatePagination || (
        maxPartitionTotal > 20
        && densePartitionFreshSecond === 0
      )),
    broad_total: broadTotal,
    page_1_rows: firstIds.length,
    page_2_rows: secondIds.length,
    page_2_fresh_ids: freshSecond.length,
    unique_ids_from_first_two_pages: seen.size,
    missing_after_first_two_pages: broadTotal === null
      ? null
      : broadTotal - seen.size,
    day_partition_total: partitionTotal,
    max_day_partition_total: maxPartitionTotal,
    dense_day_page_2_fresh_ids: densePartitionFreshSecond,
  });
}

async function probeDailyOrderStatistics(shopIds) {
  const today = singaporeDate();
  const result = await readTool('orderDataOrderStatSearchDtStat', {
    currency: 'SGD',
    dtStart: shiftDate(today, -7),
    dtEnd: today,
    shopIds,
    tzOffsetValue: 8,
  });
  const data = result.ok ? result.json?.data ?? {} : {};
  const nonNullSummaryFields = Object.values(data.sumData ?? {})
    .filter((value) => value !== null && value !== undefined).length;
  const usable = result.ok && (
    Array.isArray(data.list)
    || (Number.isSafeInteger(data.total) && data.total > 0)
    || nonNullSummaryFields > 0
  );
  checks.push({
    gap: 'order_stat_daily',
    capability_state: 'unknown',
    detected: !usable,
    official_result: result.ok ? 'success' : result.code,
    list_is_array: Array.isArray(data.list),
    total_is_integer: Number.isSafeInteger(data.total),
    non_null_summary_fields: nonNullSummaryFields,
  });
}

async function probeThirdPartyInventory() {
  const auth = await readTool(
    'ewmThirdWarehouseFetchSearchThirdProviderAuthPage',
    { page: 1, pageSize: 10 },
  );
  const fbt = await readTool(
    'ewmThirdWarehouseFetchSearchPlatformWarehousePage',
    { page: 1, pageSize: 10, platformWarehouseType: 'FBT' },
  );
  const fba = await readTool(
    'ewmThirdWarehouseFetchSearchPlatformWarehousePage',
    { page: 1, pageSize: 10, platformWarehouseType: 'FBA' },
  );
  const inventory = await readTool(
    'ewmStorageThirdWarehouseSearchThirdGoodsSkuWarehousePage',
    {
      page: 1,
      pageSize: 10,
      type: '1',
      warehouseIds: [],
    },
  );
  const authTotal = totalOf(auth, 'providerAuthList');
  const fbtTotal = totalOf(fbt, 'warehouseList');
  const fbaTotal = totalOf(fba, 'warehouseList');
  checks.push({
    gap: 'third_party_inventory',
    capability_state: 'unknown',
    detected: authTotal === 0
      && fbtTotal === 0
      && fbaTotal === 0
      && !inventory.ok,
    provider_auth_total: authTotal,
    fbt_warehouse_total: fbtTotal,
    fba_warehouse_total: fbaTotal,
    inventory_probe_code: inventory.ok ? 'success' : inventory.code,
  });
}

async function probeNewSalesAnalysis(shopIds) {
  const today = singaporeDate();
  const range = {
    dtStart: shiftDate(today, -7),
    dtEnd: today,
    saleDetailShowType: 'byDay',
    platformList: ['tiktok'],
    countryList: ['SG'],
    page: 1,
    pageSize: 10,
  };
  const aggregate = await readTool(
    'orderDataGoodsSkuSaleSearchSaleList',
    { ...range, shopIds },
  );
  let successShopCount = 0;
  let failedShopCount = 0;
  let successfulRows = 0;
  for (const shopId of shopIds) {
    const result = await readTool(
      'orderDataGoodsSkuSaleSearchSaleList',
      { ...range, shopIds: [shopId] },
    );
    if (result.ok) {
      successShopCount += 1;
      successfulRows += rowsOf(result, 'list').length;
    } else {
      failedShopCount += 1;
    }
  }
  checks.push({
    gap: 'sales_analysis_v2',
    capability_state: 'unsupported',
    detected: !aggregate.ok && failedShopCount > 0,
    aggregate_code: aggregate.ok ? 'success' : aggregate.code,
    successful_shop_count: successShopCount,
    failed_shop_count: failedShopCount,
    successful_rows: successfulRows,
  });
}

await client.ensureInitialized();
const shops = await client.callDirectReadTool('productShopGetShopList', {
  platform: 'tiktok',
  pageNo: 1,
  pageSize: 100,
});
const shopIds = (shops.json?.data?.shopList ?? [])
  .map((row) => Number(row?.shopId))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
if (shopIds.length === 0) {
  throw new Error('Miaoshou gap probe shop scope empty');
}

await probePackagePartitionCompleteness();
await probeCancellationPagination();
await probeDailyOrderStatistics(shopIds);
await probeThirdPartyInventory();
await probeNewSalesAnalysis(shopIds);

const ok = checks.every((check) => check.detected === true);
const evidence = {
  schema_version: 1,
  report: 'miaoshou-erp-gap-verification-v1',
  provider_code: providerCode,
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
