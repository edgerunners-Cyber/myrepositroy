import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isRedactedKey } from '../lib/order-transform.mjs';
import {
  parquetQueryFor,
  parquetTableSpecs,
} from '../lib/parquet-specs.mjs';
import {
  isWmsParquetSpec,
  wmsParquetSpecs,
} from '../lib/parquet-wms-specs.mjs';
import { wmsParquetRowIssues } from '../lib/parquet-verifier.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const forbiddenWmsColumnPattern =
  /(^|_)(address|recipient|buyer|email|phone|bank|cost|profit|price|url|token|secret|signature|payload)(_|$)|tracking_number/iu;
const providerAccountId = '9d66df66-834e-4401-b360-bc2e6f178652';

test('WMS Parquet catalog covers core, fulfillment and auxiliary projections', () => {
  const expectedNames = [
    'wms_warehouses',
    'wms_items',
    'wms_inventory_balances',
    'wms_inventory_lots',
    'wms_merchants',
    'wms_item_inventory_summaries',
    'wms_inbound_orders',
    'wms_inbound_lines',
    'wms_receipt_lines',
    'wms_outbound_orders',
    'wms_outbound_lines',
    'wms_shipment_packages',
    'wms_shipment_package_lines',
    'wms_tracking_events',
    'wms_return_orders',
    'wms_return_lines',
    'wms_return_receipt_lines',
    'wms_inbound_warehouse_breakdowns',
    'wms_return_warehouse_breakdowns',
    'wms_stock_movements',
    'wms_stock_turnover',
    'wms_suppliers',
    'wms_purchase_orders',
    'wms_third_party_warehouse_auth',
    'wms_third_party_warehouses',
    'wms_sales_stats',
    'wms_order_stats',
    'wms_after_sales_returns',
  ];

  assert.deepEqual(
    wmsParquetSpecs.map((spec) => spec.name),
    expectedNames,
  );
  assert.equal(wmsParquetSpecs.length, 28);
  assert.equal(
    parquetTableSpecs.filter(isWmsParquetSpec).length,
    wmsParquetSpecs.length,
  );
  assert.equal(
    new Set(parquetTableSpecs.map((spec) => spec.name)).size,
    parquetTableSpecs.length,
  );
});

test('every WMS Parquet projection is provider, account and region isolated', () => {
  for (const spec of wmsParquetSpecs) {
    assert.equal(spec.domain, 'wms');
    assert.match(spec.sourceTable, /^wms\.(?!raw\.)/u);
    for (const required of [
      'source_region',
      'provider_code',
      'source_account_id',
    ]) {
      assert.ok(
        spec.columns.some((column) => column.name === required),
        `${spec.name} column ${required}`,
      );
      assert.ok(
        spec.keyColumns.includes(required),
        `${spec.name} key ${required}`,
      );
    }
    assert.deepEqual(spec.partitionKey, spec.keyColumns);
  }
});

test('WMS Parquet columns exclude PII, raw payloads, contact, bank and finance fields', () => {
  for (const spec of wmsParquetSpecs) {
    for (const column of spec.columns) {
      assert.match(
        column.name,
        /^[a-z][a-z0-9_]*$/u,
        `${spec.name}.${column.name} must use a stable lowercase name`,
      );
      assert.equal(
        isRedactedKey(column.name),
        false,
        `${spec.name}.${column.name} is redacted`,
      );
      assert.equal(
        forbiddenWmsColumnPattern.test(column.name),
        false,
        `${spec.name}.${column.name} is forbidden`,
      );
    }
  }
});

test('WMS Parquet queries enable only the selected region and enabled provider accounts', () => {
  const inventory = wmsParquetSpecs.find(
    (spec) => spec.name === 'wms_inventory_balances',
  );
  const query = parquetQueryFor(inventory, {
    shopId: 'unused-shop',
    region: 'SG',
  });
  assert.deepEqual(query.values, ['SG']);
  assert.match(query.text, /JOIN wms\.source_account AS account/u);
  assert.match(query.text, /JOIN wms\.provider AS provider/u);
  assert.match(query.text, /account\.enabled = true/u);
  assert.match(query.text, /provider\.enabled = true/u);
  assert.match(query.text, /account\.region = \$1/u);
  assert.equal(query.text.includes('shop_id = $1'), false);

  const auxiliary = wmsParquetSpecs.find(
    (spec) => spec.name === 'wms_stock_movements',
  );
  const auxiliaryQuery = parquetQueryFor(auxiliary, {
    shopId: 'unused-shop',
    region: 'SG',
  });
  assert.deepEqual(auxiliaryQuery.values, ['SG', 'stock_movement']);
  assert.match(auxiliaryQuery.text, /SELECT DISTINCT ON/u);
  assert.match(auxiliaryQuery.text, /source\.dataset = \$2/u);
});

test('existing shop-scoped Parquet queries remain unchanged', () => {
  const products = parquetTableSpecs.find(
    (spec) => spec.name === 'products',
  );
  const query = parquetQueryFor(products, {
    shopId: 'shop-sg',
    region: 'SG',
  });
  assert.deepEqual(query.values, ['shop-sg']);
  assert.match(query.text, /WHERE shop_id = \$1/u);
});

test('WMS row verifier rejects region drift and cross-provider account reuse', () => {
  const spec = wmsParquetSpecs.find(
    (candidate) => candidate.name === 'wms_warehouses',
  );
  const bindings = new Map();
  const row = {
    source_region: 'SG',
    provider_code: 'miaoshou_erp',
    source_account_id: providerAccountId,
  };

  assert.deepEqual(
    wmsParquetRowIssues(spec, row, {
      region: 'SG',
      providerAccountBindings: bindings,
    }),
    [],
  );
  assert.equal(bindings.get(providerAccountId), 'miaoshou_erp');
  assert.match(
    wmsParquetRowIssues(spec, { ...row, source_region: 'MY' }, {
      region: 'SG',
      providerAccountBindings: bindings,
    }).join('\n'),
    /does not match export region/u,
  );
  assert.match(
    wmsParquetRowIssues(spec, { ...row, provider_code: 'boostware' }, {
      region: 'SG',
      providerAccountBindings: bindings,
    }).join('\n'),
    /bound to multiple providers/u,
  );
  assert.match(
    wmsParquetRowIssues(spec, {
      ...row,
      provider_code: 'SECRET provider',
      source_account_id: 'not-a-uuid',
    }, {
      region: 'SG',
      providerAccountBindings: bindings,
    }).join('\n'),
    /invalid WMS provider_code[\s\S]*invalid WMS source_account_id/u,
  );
});

test('export CLI rejects unknown flags without starting publication', async () => {
  const script = path.join(projectRoot, 'scripts', 'export-parquet.mjs');
  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [script, '--help'],
        { cwd: projectRoot, encoding: 'utf8' },
      ),
    (error) => {
      const payload = JSON.parse(error.stdout);
      return payload.ok === false
        && payload.published === false
        && payload.pointer_unchanged === true
        && payload.error_code === 'PARQUET_INVALID_ARGUMENT'
        && /^[0-9a-f]{16}$/u.test(payload.error_fingerprint);
    },
  );
});
