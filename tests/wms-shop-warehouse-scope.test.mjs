import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  KNOWN_SG_SCOPE_CANDIDATES,
  WmsShopWarehouseScopeService,
} from '../lib/wms/shop-warehouse-scope.mjs';
import {
  parseManageWmsOptions,
  resolveWmsBinding,
  runManageWmsShopScope,
} from '../scripts/manage-wms-shop-scope.mjs';

const SHOP_ID = '8647084055408379024';
const SOURCE_ACCOUNT_ID = '806650f3-d032-4f85-b8c5-7930204d1f46';
const SCOPE_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_SCOPE_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-24T00:00:00.000Z');

function scopeRow(overrides = {}) {
  return {
    scope_id: SCOPE_ID,
    shop_id: SHOP_ID,
    provider_code: 'boostware',
    source_account_id: SOURCE_ACCOUNT_ID,
    external_warehouse_id: KNOWN_SG_SCOPE_CANDIDATES[0].externalWarehouseId,
    purpose: 'sales',
    approval_status: 'proposed',
    valid_from: NOW,
    valid_to: null,
    evidence_present: true,
    proposed_by: 'system:formal-proposal',
    reviewed_by: null,
    reviewed_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

test('proposal writes proposed state only and never auto-approves', async () => {
  const calls = [];
  const service = new WmsShopWarehouseScopeService({
    clock: () => NOW,
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        if (sql.includes('INSERT INTO wms.shop_warehouse_scope')) {
          return { rowCount: 1, rows: [scopeRow()] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  });
  const result = await service.proposeScope({
    shopId: SHOP_ID,
    providerCode: 'boostware',
    sourceAccountId: SOURCE_ACCOUNT_ID,
    externalWarehouseId: KNOWN_SG_SCOPE_CANDIDATES[0].externalWarehouseId,
    purpose: 'sales',
    proposedBy: 'operator:test',
    evidence: { source: 'unit-test' },
    validFrom: NOW,
  });
  assert.equal(result.approvalStatus, 'proposed');
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /'proposed'/);
  assert.equal(calls[0].sql.includes("'approved'"), false);
  assert.equal(calls[0].params[4], 'sales');
  assert.equal(calls[0].params[8], 'operator:test');
});

test('eligible sales query enforces approved, sales, and current validity', async () => {
  let observed;
  const service = new WmsShopWarehouseScopeService({
    clock: () => NOW,
    pool: {
      async query(sql, params) {
        observed = { sql, params };
        return { rowCount: 0, rows: [] };
      },
    },
  });
  const result = await service.listEligibleSalesScopes({
    shopId: SHOP_ID,
    providerCode: 'boostware',
    sourceAccountId: SOURCE_ACCOUNT_ID,
  });
  assert.deepEqual(result, []);
  assert.match(observed.sql, /approval_status = 'approved'/);
  assert.match(observed.sql, /purpose = 'sales'/);
  assert.match(observed.sql, /valid_from <=/);
  assert.match(observed.sql, /valid_to IS NULL OR valid_to >/);
  assert.equal(observed.params.at(-1), 100);
  assert.equal(observed.params.includes(NOW.toISOString()), true);
});

test('return, rejected, retired, pending and future scopes cannot enter sales view', () => {
  const migration = fs.readFileSync(
    new URL('../database/migrations/040_wms_shop_warehouse_scope.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /WHERE approval_status = 'approved'/);
  assert.match(migration, /AND purpose = 'sales'/);
  assert.match(migration, /AND valid_from <= now\(\)/);
  assert.match(migration, /AND \(valid_to IS NULL OR valid_to > now\(\)\)/);
  assert.match(migration, /approval_status = 'proposed'/);
  assert.match(
    migration,
    /approval_status IN \('proposed', 'approved', 'rejected', 'retired'\)/,
  );
});

test('review requires reviewer and non-empty evidence and records an append-only event', async () => {
  const queries = [];
  let connections = 0;
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rowCount: null, rows: [] };
      }
      if (sql.includes('UPDATE wms.shop_warehouse_scope')) {
        return {
          rowCount: 1,
          rows: [scopeRow({
            approval_status: 'approved',
            reviewed_by: 'reviewer:test',
            reviewed_at: NOW,
          })],
        };
      }
      if (sql.includes('INSERT INTO wms.shop_warehouse_scope_review_event')) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release() {},
  };
  const service = new WmsShopWarehouseScopeService({
    clock: () => NOW,
    pool: {
      async connect() {
        connections += 1;
        return client;
      },
    },
  });
  await assert.rejects(
    () => service.reviewScope({
      scopeId: SCOPE_ID,
      decision: 'approved',
      reviewedBy: 'reviewer:test',
      evidence: {},
    }),
    /evidence is required/,
  );
  assert.equal(connections, 0);
  const result = await service.reviewScope({
    scopeId: SCOPE_ID,
    decision: 'approved',
    reviewedBy: 'reviewer:test',
    evidence: { ticket: 'APP-1' },
  });
  assert.equal(result.approvalStatus, 'approved');
  assert.equal(connections, 1);
  assert.equal(queries.filter((sql) => sql === 'BEGIN').length, 1);
  assert.equal(queries.filter((sql) => sql === 'COMMIT').length, 1);
  assert.equal(
    queries.some((sql) => sql.includes('shop_warehouse_scope_review_event')),
    true,
  );
});

test('illegal review transition rolls back and does not create an event', async () => {
  const queries = [];
  let released = 0;
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql === 'BEGIN') return { rowCount: null, rows: [] };
      if (sql === 'ROLLBACK') return { rowCount: null, rows: [] };
      if (sql.includes('UPDATE wms.shop_warehouse_scope')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO wms.shop_warehouse_scope_review_event')) {
        throw new Error('event must not be inserted');
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    release() {
      released += 1;
    },
  };
  const service = new WmsShopWarehouseScopeService({
    pool: {
      async connect() { return client; },
    },
  });
  await assert.rejects(
    () => service.reviewScope({
      scopeId: SCOPE_ID,
      decision: 'retired',
      reviewedBy: 'reviewer:test',
      evidence: { ticket: 'APP-2' },
    }),
    /transition not allowed/,
  );
  assert.equal(queries.includes('ROLLBACK'), true);
  assert.equal(
    queries.some((sql) => sql.includes('INSERT INTO wms.shop_warehouse_scope_review_event')),
    false,
  );
  assert.equal(released, 1);
});

test('known SG proposal uses official warehouse ID/type/status and stays proposed', async () => {
  const inserts = [];
  const observed = [
    {
      external_warehouse_id: KNOWN_SG_SCOPE_CANDIDATES[0].externalWarehouseId,
      native_type: 'SALES_WAREHOUSE',
      native_status: 'ACTIVE',
      record_hash: 'a'.repeat(64),
      fetched_at: NOW,
    },
    {
      external_warehouse_id: KNOWN_SG_SCOPE_CANDIDATES[1].externalWarehouseId,
      native_type: 'RETURN_WAREHOUSE',
      native_status: 'ACTIVE',
      record_hash: 'b'.repeat(64),
      fetched_at: NOW,
    },
  ];
  const service = new WmsShopWarehouseScopeService({
    clock: () => NOW,
    pool: {
      async query(sql, params) {
        if (sql.includes('FROM wms.warehouse_source_record')) {
          assert.equal(sql.includes('name'), false);
          assert.equal(sql.includes('approval_status'), false);
          return { rowCount: observed.length, rows: observed };
        }
        if (sql.includes('INSERT INTO wms.shop_warehouse_scope')) {
          inserts.push(params);
          return {
            rowCount: 1,
            rows: [scopeRow({
              scope_id: inserts.length === 1 ? SCOPE_ID : SECOND_SCOPE_ID,
              external_warehouse_id: params[3],
              purpose: params[4],
            })],
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  });
  const result = await service.proposeKnownSgScopes({
    shopId: SHOP_ID,
    sourceAccountId: SOURCE_ACCOUNT_ID,
  });
  assert.equal(result.proposed.length, 2);
  assert.equal(result.skipped.length, 0);
  assert.deepEqual(
    result.proposed.map((scope) => scope.approvalStatus),
    ['proposed', 'proposed'],
  );
  assert.deepEqual(
    inserts.map((params) => params.slice(3, 5)),
    [
      [KNOWN_SG_SCOPE_CANDIDATES[0].externalWarehouseId, 'sales'],
      [KNOWN_SG_SCOPE_CANDIDATES[1].externalWarehouseId, 'return'],
    ],
  );
});

test('known SG proposal skips mismatched type or inactive warehouses', async () => {
  let inserts = 0;
  const service = new WmsShopWarehouseScopeService({
    clock: () => NOW,
    pool: {
      async query(sql) {
        if (sql.includes('FROM wms.warehouse_source_record')) {
          return {
            rowCount: 2,
            rows: [
              {
                external_warehouse_id: KNOWN_SG_SCOPE_CANDIDATES[0].externalWarehouseId,
                native_type: 'SALES_WAREHOUSE',
                native_status: 'INACTIVE',
                record_hash: 'a'.repeat(64),
                fetched_at: NOW,
              },
              {
                external_warehouse_id: KNOWN_SG_SCOPE_CANDIDATES[1].externalWarehouseId,
                native_type: 'SALES_WAREHOUSE',
                native_status: 'ACTIVE',
                record_hash: 'b'.repeat(64),
                fetched_at: NOW,
              },
            ],
          };
        }
        inserts += 1;
        throw new Error('No proposal insert is allowed');
      },
    },
  });
  const result = await service.proposeKnownSgScopes({
    shopId: SHOP_ID,
    sourceAccountId: SOURCE_ACCOUNT_ID,
  });
  assert.equal(result.proposed.length, 0);
  assert.equal(result.skipped.length, 2);
  assert.equal(inserts, 0);
});

test('WMS CLI refuses ambiguous bindings instead of guessing', async () => {
  await assert.rejects(
    () => resolveWmsBinding({
      async query(sql) {
        if (sql.includes('meta.authorized_shop')) {
          return {
            rowCount: 2,
            rows: [{ shop_id: '1' }, { shop_id: '2' }],
          };
        }
        throw new Error('source query must not run');
      },
    }, {}, { requireSource: false }),
    /Multiple selected authorized SG shops/,
  );
  const binding = await resolveWmsBinding({
    async query(sql) {
      if (sql.includes('meta.authorized_shop')) {
        return { rowCount: 1, rows: [{ shop_id: SHOP_ID }] };
      }
      if (sql.includes('wms.source_account')) {
        return {
          rowCount: 1,
          rows: [{ source_account_id: SOURCE_ACCOUNT_ID }],
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  }, {});
  assert.deepEqual(binding, {
    shopId: SHOP_ID,
    providerCode: 'boostware',
    sourceAccountId: SOURCE_ACCOUNT_ID,
  });
});

test('review CLI requires explicit scope, reviewer and non-empty evidence', async () => {
  assert.deepEqual(
    parseManageWmsOptions(['eligible-sales', '--shop-id', SHOP_ID]),
    { command: 'eligible-sales', options: { 'shop-id': SHOP_ID } },
  );
  let reviewCalls = 0;
  const service = {
    async reviewScope() {
      reviewCalls += 1;
      return {};
    },
  };
  await assert.rejects(
    () => runManageWmsShopScope({
      argv: ['approve', `--scope-id=${SCOPE_ID}`, '--reviewed-by=reviewer'],
      pool: {},
      service,
    }),
    /evidence-json is required/,
  );
  assert.equal(reviewCalls, 0);
  await runManageWmsShopScope({
    argv: [
      'approve',
      `--scope-id=${SCOPE_ID}`,
      '--reviewed-by=reviewer',
      '--evidence-json={"ticket":"APP-1"}',
    ],
    pool: {},
    service,
  });
  assert.equal(reviewCalls, 1);
});
