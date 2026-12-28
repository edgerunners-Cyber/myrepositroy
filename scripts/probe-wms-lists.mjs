import { createWmsRuntime } from '../lib/wms/runtime.mjs';

function recordFrom(json) {
  return json?.data && !Array.isArray(json.data) ? json.data : json;
}

function pageSummary(dataset, response, json) {
  if (dataset === 'warehouse') {
    const rows = Array.isArray(json?.data) ? json.data : [];
    return {
      dataset,
      operation_id: response.operationId,
      count: rows.length,
      http_status: response.status,
    };
  }
  if (dataset === 'merchant') {
    return {
      dataset,
      operation_id: response.operationId,
      merchant_id_present: Boolean(recordFrom(json)?.merchantId),
      http_status: response.status,
    };
  }
  const metadata = json?.data?.metadata ?? {};
  const rows = json?.data?.data;
  return {
    dataset,
    operation_id: response.operationId,
    total: metadata.total ?? null,
    page: metadata.page ?? null,
    limit: metadata.limit ?? null,
    row_count: Array.isArray(rows) ? rows.length : null,
    http_status: response.status,
  };
}

async function main() {
  const runtime = createWmsRuntime();
  const adapter = runtime.registry.require('boostware').adapter;
  const results = [];

  for (const dataset of ['merchant', 'warehouse']) {
    const page = await adapter.listStatic(dataset);
    results.push(pageSummary(dataset, page.response, page.json));
  }
  for (const dataset of [
    'product',
    'asn',
    'outbound_order',
    'return_order',
  ]) {
    const page = await adapter.listPage(dataset, { page: 1, limit: 1 });
    results.push(pageSummary(dataset, page.response, page.json));
  }
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      checked_at: new Date().toISOString(),
      results,
    })}\n`,
  );
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      error: error?.message ?? 'unknown error',
      code: error?.code ?? null,
      status: error?.status ?? null,
    })}\n`,
  );
  process.exitCode = 1;
}
