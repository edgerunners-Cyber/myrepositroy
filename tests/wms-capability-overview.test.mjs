import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  getWmsCapabilityOverview,
  projectWmsCapabilityOverview,
  wmsCapabilityOverviewInternals,
} from '../lib/wms/capability-overview.mjs';
import { loadValidatedWmsProviders } from '../lib/wms/registry.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BOOSTWARE_ACCOUNT = 'c5a41ce4-c016-4de7-b988-82aa7fe82d01';
const MIAOSHOU_ACCOUNT = '9d66df66-834e-4401-b360-bc2e6f178652';
const MIAOSHOU_CONTRACT =
  '0f94d3174a01c16cd96a78427487f76f7b1a55e5d80e1b87f830843d9b5fd110';

function loadedManifests() {
  return new Map(
    loadValidatedWmsProviders().map((item) => [
      item.manifest.providerCode,
      {
        manifest: item.manifest,
        manifestSha256: item.manifestSha256,
      },
    ]),
  );
}

function fixture() {
  const manifests = loadedManifests();
  const boostware = manifests.get('boostware');
  const miaoshou = manifests.get('miaoshou_erp');
  const providers = [
    {
      provider_code: 'boostware',
      provider_display_name: 'Boostware Open API',
      adapter_version: boostware.manifest.adapterVersion,
      manifest_sha256: boostware.manifestSha256,
      provider_enabled: true,
      source_account_id: BOOSTWARE_ACCOUNT,
      account_display_name: 'Boostware SG',
      account_enabled: true,
      region: 'SG',
      timezone: 'Asia/Singapore',
      default_currency: 'SGD',
      onboarding_stage: 'active',
    },
    {
      provider_code: 'miaoshou_erp',
      provider_display_name: '妙手ERP MCP',
      adapter_version: miaoshou.manifest.adapterVersion,
      manifest_sha256: miaoshou.manifestSha256,
      provider_enabled: true,
      source_account_id: MIAOSHOU_ACCOUNT,
      account_display_name: 'Miaoshou SG',
      account_enabled: true,
      region: 'SG',
      timezone: 'Asia/Singapore',
      default_currency: 'SGD',
      onboarding_stage: 'active',
    },
  ];
  return {
    generatedAt: '2026-12-29T08:00:00.000Z',
    providers,
    manifests,
    capabilities: [
      {
        provider_code: 'boostware',
        source_account_id: BOOSTWARE_ACCOUNT,
        capability_code: 'warehouse',
        support_status: 'supported',
        delivery_mode: 'snapshot',
        verified_at: new Date('2026-12-28T00:00:00.000Z'),
        updated_at: new Date('2026-12-28T00:00:00.000Z'),
      },
      ...Object.entries(miaoshou.manifest.capabilities).map(
        ([capability, status]) => ({
          provider_code: 'miaoshou_erp',
          source_account_id: MIAOSHOU_ACCOUNT,
          capability_code: capability,
          support_status: status,
          delivery_mode: 'snapshot',
          verified_at: new Date('2026-12-29T00:00:00.000Z'),
          updated_at: new Date('2026-12-29T00:00:00.000Z'),
        }),
      ),
    ],
    syncRuns: [
      {
        source_account_id: BOOSTWARE_ACCOUNT,
        dataset: 'warehouse',
        run_id: 'boostware-run',
        status: 'succeeded',
        started_at: new Date('2026-12-29T07:00:00.000Z'),
        completed_at: new Date('2026-12-29T07:00:03.000Z'),
        page_count: 1,
        request_count: 1,
        record_count: 2,
        failed_count: 0,
        complete_pagination: true,
        error_code: null,
      },
      {
        source_account_id: MIAOSHOU_ACCOUNT,
        dataset: 'inventory_balance',
        run_id: 'miaoshou-run',
        status: 'succeeded',
        started_at: new Date('2026-12-29T07:00:00.000Z'),
        completed_at: new Date('2026-12-29T07:00:04.000Z'),
        page_count: 3,
        request_count: 3,
        record_count: 201,
        failed_count: 0,
        complete_pagination: true,
        error_code: null,
      },
    ],
    maintenanceRuns: [
      {
        provider_code: 'boostware',
        maintenance_run_id: 'm-boostware',
        trigger_source: 'scheduled-runtime',
        status: 'succeeded',
        started_at: new Date('2026-12-29T07:10:00.000Z'),
        completed_at: new Date('2026-12-29T07:12:00.000Z'),
        duration_ms: 120000,
        finding_count: 0,
        collection_failure_count: 0,
        error_present: false,
      },
      {
        provider_code: 'miaoshou_erp',
        maintenance_run_id: 'm-miaoshou',
        trigger_source: 'scheduled-runtime',
        status: 'succeeded',
        started_at: new Date('2026-12-29T07:12:00.000Z'),
        completed_at: new Date('2026-12-29T07:12:10.000Z'),
        duration_ms: 10000,
        finding_count: 0,
        collection_failure_count: 0,
        error_present: false,
      },
    ],
    mappings: [
      {
        source_account_id: MIAOSHOU_ACCOUNT,
        status: 'proposed',
        row_count: 77,
      },
      {
        source_account_id: MIAOSHOU_ACCOUNT,
        status: 'approved',
        row_count: 0,
      },
    ],
    authorities: [
      {
        source_account_id: MIAOSHOU_ACCOUNT,
        status: 'proposed',
        row_count: 2,
      },
    ],
    workOrders: [
      {
        provider_code: 'boostware',
        open_count: 1,
        p0_count: 0,
        p1_count: 0,
        p2_count: 1,
      },
      {
        provider_code: 'miaoshou_erp',
        open_count: 0,
        p0_count: 0,
        p1_count: 0,
        p2_count: 0,
      },
    ],
    counts: new Map([
      [
        `boostware:${BOOSTWARE_ACCOUNT}`,
        {
          core: {
            warehouse: 2,
            item: 1724,
            inventory_balance: 1724,
            outbound_order: 22391,
          },
          auxiliary: {},
        },
      ],
      [
        `miaoshou_erp:${MIAOSHOU_ACCOUNT}`,
        {
          core: {
            warehouse: 3,
            item: 212,
            inventory_balance: 201,
          },
          auxiliary: {
            stock_movement: 105,
            turnover_stat: 62,
            supplier: 17,
            purchase_order: 1,
            sales_stat: 3,
            order_stat_item: 54,
            after_sales_return: 4,
          },
        },
      ],
    ]),
  };
}

test('WMS capability overview keeps providers, accounts and counts isolated', () => {
  const overview = projectWmsCapabilityOverview(fixture());
  assert.equal(overview.schema_version, 1);
  assert.equal(overview.read_only, true);
  assert.equal(overview.external_writes_performed, 0);
  assert.equal(overview.provider_count, 2);
  assert.deepEqual(
    overview.providers.map((provider) => provider.provider_code),
    ['boostware', 'miaoshou_erp'],
  );

  const boostware = overview.providers[0];
  const miaoshou = overview.providers[1];
  assert.equal(boostware.writes.catalog_present, false);
  assert.equal(boostware.writes.automatic_execution, false);
  assert.equal(boostware.writes.capability_count, 0);
  assert.equal(boostware.accounts[0].current_counts.by_dataset.warehouse, 2);
  assert.equal(boostware.accounts[0].current_counts.by_dataset.product, 1724);
  assert.equal(boostware.maintenance.open_work_orders.open_count, 1);

  assert.equal(miaoshou.writes.catalog_present, true);
  assert.equal(miaoshou.writes.automatic_execution, false);
  assert.equal(miaoshou.writes.capability_count, 20);
  assert.equal(miaoshou.writes.contract_version, '2026-12-29.1');
  assert.equal(miaoshou.writes.contract_sha256, MIAOSHOU_CONTRACT);
  assert.deepEqual(miaoshou.read_summary, {
    supported: 13,
    unknown: 2,
    unsupported: 3,
  });
  assert.equal(
    miaoshou.accounts.some(
      (account) => account.source_account_id === BOOSTWARE_ACCOUNT,
    ),
    false,
  );
  assert.equal(
    miaoshou.accounts[0].current_counts.by_dataset.inventory_balance,
    201,
  );
  assert.equal(
    miaoshou.accounts[0].current_counts.by_dataset.after_sales_return,
    4,
  );
  assert.equal(miaoshou.accounts[0].mappings.sku_pending, 77);
  assert.equal(miaoshou.accounts[0].inventory_authority.pending, 2);
  assert.equal(
    miaoshou.accounts[0].sync.by_dataset.inventory_balance.record_count,
    201,
  );
  assert.equal(miaoshou.accounts[0].sync.latest_status, 'succeeded');
  assert.equal(miaoshou.maintenance.latest.status, 'succeeded');
  assert.equal(miaoshou.external_writes_performed, 0);
});

test('WMS capability overview exposes explicit official read blockers', () => {
  const miaoshou = projectWmsCapabilityOverview(fixture()).providers[1];
  const capabilities = new Map(
    miaoshou.read_capabilities.map((item) => [item.capability, item]),
  );
  assert.equal(
    capabilities.get('shipment_package').blocker.reason_code,
    'official_deep_pagination_scope_defect',
  );
  assert.equal(
    capabilities.get('after_sales_cancel').blocker.reason_code,
    'official_duplicate_page_payload',
  );
  assert.equal(
    capabilities.get('sales_analysis_v2').blocker.reason_code,
    'official_response_parse_error',
  );
  assert.equal(
    capabilities.get('order_stat_daily').blocker.reason_code,
    'official_empty_summary_payload',
  );
  assert.equal(
    capabilities.get('third_party_inventory').blocker.reason_code,
    'authorized_warehouse_ids_required',
  );
  const dataset = miaoshou.datasets.find(
    (item) => item.dataset === 'after_sales_cancel',
  );
  assert.equal(dataset.status, 'unsupported');
  assert.equal(dataset.blocker.reason_code, 'official_duplicate_page_payload');
});

test('WMS capability overview filters one provider and rejects invalid input', () => {
  const overview = projectWmsCapabilityOverview({
    ...fixture(),
    providerCode: 'miaoshou_erp',
  });
  assert.equal(overview.provider_count, 1);
  assert.equal(overview.providers[0].provider_code, 'miaoshou_erp');
  assert.throws(
    () => projectWmsCapabilityOverview({
      ...fixture(),
      providerCode: 'SECRET provider',
    }),
    /provider invalid/,
  );
});

test('WMS capability overview remains read-only and allowlisted', async () => {
  const source = fs.readFileSync(
    path.join(projectRoot, 'lib', 'wms', 'capability-overview.mjs'),
    'utf8',
  );
  assert.match(source, /BEGIN TRANSACTION READ ONLY/);
  assert.doesNotMatch(
    wmsCapabilityOverviewInternals.CORE_COUNT_SQL,
    /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER)\b/i,
  );
  assert.doesNotMatch(
    wmsCapabilityOverviewInternals.AUXILIARY_COUNT_SQL,
    /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER)\b/i,
  );

  const output = JSON.stringify(projectWmsCapabilityOverview(fixture()));
  for (const forbidden of [
    'Bearer ',
    'mcp-key.dpapi',
    'purchasePrice',
    'bankCardNumber',
    'consigneeInfo',
    'raw_payload',
  ]) {
    assert.equal(output.includes(forbidden), false);
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(projectRoot, 'scripts', 'wms-capabilities.mjs'), '--help'],
    { cwd: projectRoot, encoding: 'utf8' },
  );
  assert.match(stdout, /Usage: npm run wms:capabilities/);
  await assert.rejects(
    () => execFileAsync(
      process.execPath,
      [path.join(projectRoot, 'scripts', 'wms-capabilities.mjs'), '--secret=x'],
      { cwd: projectRoot, encoding: 'utf8' },
    ),
    (error) => {
      assert.equal(error.stdout, '');
      assert.match(
        error.stderr,
        /^WMS_CAPABILITY_OVERVIEW_FAILED:[0-9a-f]{16}/,
      );
      assert.equal(error.stderr.includes('secret'), false);
      return true;
    },
  );
});

test('DB loader uses a read-only transaction and provider query', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM wms.provider p')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const overview = await getWmsCapabilityOverview({
    pool: { connect: async () => client },
    now: () => new Date('2026-12-29T08:00:00.000Z'),
  });
  assert.equal(overview.provider_count, 0);
  assert.equal(queries[0].sql, 'BEGIN TRANSACTION READ ONLY');
  assert.equal(queries.at(-1).sql, 'COMMIT');
  assert.deepEqual(queries[1].params, [null]);
});
