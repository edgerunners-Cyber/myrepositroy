import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { loadValidatedWmsProviders } from '../lib/wms/registry.mjs';
import { createMiaoshouErpAdapter } from '../lib/wms/providers/miaoshou_erp/adapter.mjs';
import { walkSearchPages } from '../lib/wms/providers/boostware/pagination.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function pageResponse(total, page, limit, mutate = null) {
  const all = Array.from({ length: total }, (_, index) => ({
    id: `record-${index + 1}`,
  }));
  const records = all.slice((page - 1) * limit, page * limit);
  if (mutate) mutate(records, page);
  return {
    data: {
      data: records,
      metadata: { total, page, limit },
    },
  };
}

async function expectReject(work, pattern) {
  try {
    await work();
  } catch (error) {
    if (pattern.test(String(error?.message ?? error))) return String(error.message);
    throw error;
  }
  throw new Error(`expected rejection matching ${pattern}`);
}

async function collect(work) {
  const records = [];
  const pages = [];
  for await (const page of work()) {
    pages.push(page.metadata.page);
    records.push(...page.records);
  }
  return { pages, records };
}

async function runScenario(name, work) {
  const started = performance.now();
  try {
    const result = await work();
    return {
      name,
      ok: result.ok === true,
      duration_ms: Number((performance.now() - started).toFixed(3)),
      detail: result.detail,
    };
  } catch (error) {
    return {
      name,
      ok: false,
      duration_ms: Number((performance.now() - started).toFixed(3)),
      error: String(error?.message ?? error).slice(0, 240),
    };
  }
}

const scenarios = [];

scenarios.push(await runScenario('transient_timeout_retry_recovers_complete_set', async () => {
  const attempts = new Map();
  const flaky = async ({ page }) => {
    const count = (attempts.get(page) ?? 0) + 1;
    attempts.set(page, count);
    if (page === 2 && count === 1) throw new Error('transient_timeout');
    return {
      response: { page },
      json: pageResponse(250, page, 100),
    };
  };
  const result = await collect(() => walkSearchPages({
    dataset: 'outbound_order',
    pageLimit: 100,
    maxConcurrency: 4,
    recordIdentity: (record) => record.id,
    fetchPage: async (request) => {
      try {
        return await flaky(request);
      } catch {
        return flaky(request);
      }
    },
  }));
  return {
    ok:
      result.pages.join(',') === '1,2,3'
      && result.records.length === 250
      && new Set(result.records.map((record) => record.id)).size === 250
      && attempts.get(2) === 2,
    detail: { pages: result.pages, records: result.records.length, page2_attempts: attempts.get(2) },
  };
}));

scenarios.push(await runScenario('duplicate_identity_across_pages_rejected', async () => {
  const message = await expectReject(
    () => collect(() => walkSearchPages({
      dataset: 'outbound_order',
      pageLimit: 100,
      maxConcurrency: 3,
      recordIdentity: (record) => record.id,
      fetchPage: async ({ page }) => ({
        response: { page },
        json: pageResponse(250, page, 100, (records) => {
          if (page === 2) records[0] = { id: 'record-1' };
        }),
      }),
    })),
    /duplicate record identity across pages/,
  );
  return { ok: true, detail: { rejected: true, message } };
}));

scenarios.push(await runScenario('missing_record_identity_rejected', async () => {
  const message = await expectReject(
    () => collect(() => walkSearchPages({
      dataset: 'outbound_order',
      pageLimit: 100,
      recordIdentity: (record) => record.id,
      fetchPage: async ({ page }) => ({
        response: { page },
        json: pageResponse(20, page, 100, (records) => {
          records[0] = { id: null };
        }),
      }),
    })),
    /missing record identity on page 1/,
  );
  return { ok: true, detail: { rejected: true, message } };
}));

scenarios.push(await runScenario('total_count_drift_rejected', async () => {
  const message = await expectReject(
    () => collect(() => walkSearchPages({
      dataset: 'outbound_order',
      pageLimit: 100,
      maxConcurrency: 3,
      recordIdentity: (record) => record.id,
      fetchPage: async ({ page }) => ({
        response: { page },
        json: pageResponse(page === 3 ? 251 : 250, page, 100),
      }),
    })),
    /total changed mid-walk/,
  );
  return { ok: true, detail: { rejected: true, message } };
}));

scenarios.push(await runScenario('incomplete_page_rejected', async () => {
  const message = await expectReject(
    () => collect(() => walkSearchPages({
      dataset: 'outbound_order',
      pageLimit: 100,
      recordIdentity: (record) => record.id,
      fetchPage: async ({ page }) => {
        const json = pageResponse(250, page, 100);
        if (page === 2) json.data.data.pop();
        return { response: { page }, json };
      },
    })),
    /returned incomplete page/,
  );
  return { ok: true, detail: { rejected: true, message } };
}));

scenarios.push(await runScenario('concurrent_failure_preserves_yield_order', async () => {
  const yielded = [];
  const message = await expectReject(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'outbound_order',
        pageLimit: 100,
        maxConcurrency: 4,
        recordIdentity: (record) => record.id,
        fetchPage: async ({ page }) => {
          if (page === 3) throw new Error('external_page_failure');
          return { response: { page }, json: pageResponse(550, page, 100) };
        },
      })) {
        yielded.push(page.metadata.page);
      }
    },
    /external_page_failure/,
  );
  return {
    ok: yielded.join(',') === '1,2',
    detail: { yielded_pages_before_failure: yielded, message },
  };
}));

scenarios.push(await runScenario('page_maximum_guard_stops_oversized_walk', async () => {
  const yielded = [];
  const message = await expectReject(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'return_order',
        pageLimit: 100,
        pageMaximum: 5,
        maxConcurrency: 2,
        recordIdentity: (record) => record.id,
        fetchPage: async ({ page }) => ({
          response: { page },
          json: pageResponse(600, page, 100),
        }),
      })) {
        yielded.push(page.metadata.page);
      }
    },
    /exceeded page maximum/,
  );
  return {
    ok: yielded.join(',') === '1',
    detail: { yielded_pages_before_stop: yielded, message },
  };
}));

scenarios.push(await runScenario('miaoshou_duplicate_identity_rejected_by_adapter', async () => {
  const manifest = loadValidatedWmsProviders().find(
    ({ manifest: candidate }) => candidate.providerCode === 'miaoshou_erp',
  ).manifest;
  const client = {
    async callReadTool(toolName, params) {
      const start = (params.page - 1) * params.pageSize + 1;
      const rows = Array.from(
        { length: params.page === 1 ? 100 : 50 },
        (_, index) => ({
          warehouseId: params.page === 2 && index === 0 ? 100 : start + index,
          warehouseName: `Warehouse ${start + index}`,
        }),
      );
      return {
        fetchedAt: '2026-12-30T00:00:00.000Z',
        text: '{}',
        json: {
          result: 'success',
          code: 'success',
          data: { warehouseList: rows, total: 150 },
        },
      };
    },
  };
  const adapter = createMiaoshouErpAdapter({ manifest, client });
  const message = await expectReject(
    async () => {
      for await (const page of adapter.walkList('warehouse')) {
        void page;
      }
    },
    /duplicate record identity across pages/,
  );
  return { ok: true, detail: { rejected: true, message } };
}));

const report = {
  schema_version: 1,
  generated_at: new Date().toISOString(),
  scope: 'deterministic_external_pagination_fault_injection',
  external_network_calls: 0,
  scenarios,
  checks: {
    all_scenarios_passed: scenarios.every((scenario) => scenario.ok),
    scenario_count: scenarios.length,
    failed_scenarios: scenarios.filter((scenario) => !scenario.ok).map((scenario) => scenario.name),
  },
  ok: scenarios.every((scenario) => scenario.ok),
};

const argv = process.argv.slice(2);
const output = argv.find((argument) => argument.startsWith('--output='))
  ?.slice('--output='.length)
  ?? 'reports/engineering-pagination-faults-v1.json';
const unknown = argv.filter((argument) => !argument.startsWith('--output='));
if (unknown.length > 0) {
  throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
}
const resolved = path.resolve(projectRoot, output);
if (resolved !== projectRoot && !resolved.startsWith(`${projectRoot}${path.sep}`)) {
  throw new Error('Pagination fault report must stay inside the project');
}
fs.mkdirSync(path.dirname(resolved), { recursive: true });
fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({
  ok: report.ok,
  report_path: resolved,
  scenario_count: scenarios.length,
  passed: scenarios.filter((scenario) => scenario.ok).length,
  failed: report.checks.failed_scenarios,
})}\n`);
if (!report.ok) process.exitCode = 1;
