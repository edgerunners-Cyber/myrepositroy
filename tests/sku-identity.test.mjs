import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GlobalSkuIdentityRegistry,
  normalizeSkuKey,
  skuReservationOwner,
} from '../workflow-platform/sku-registry.mjs';

const NOW = '2026-12-30T10:30:00.000Z';

function fakePool() {
  const identities = new Map();
  const liveObserved = new Set();
  let snapshot = null;

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text === 'BEGIN') {
      snapshot = new Map(
        [...identities.entries()].map(([key, value]) => [key, { ...value }]),
      );
      return { rows: [] };
    }
    if (text === 'ROLLBACK') {
      identities.clear();
      for (const [key, value] of snapshot ?? []) {
        identities.set(key, { ...value });
      }
      snapshot = null;
      return { rows: [] };
    }
    if (text === 'COMMIT') {
      snapshot = null;
      return { rows: [] };
    }
    if (text.startsWith(
      'SELECT sku_key, state, reservation_owner, reserved_shop_code, reserved_product_name FROM workflow_platform.sku_identity',
    )) {
      const keys = new Set(parameters[0]);
      const owner = parameters[1];
      return {
        rows: [...identities.values()]
          .filter((row) => keys.has(row.sku_key) || row.reservation_owner === owner)
          .map((row) => ({ ...row })),
      };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.sku_identity ( sku_key, display_sku, state, owner_count,',
    )) {
      if (identities.has(parameters[0])) {
        return { rows: [], rowCount: 0 };
      }
      identities.set(parameters[0], {
        sku_key: parameters[0],
        display_sku: parameters[1],
        state: 'reserved',
        owner_count: 0,
        reservation_owner: parameters[2],
        reserved_shop_code: parameters[3],
        reserved_product_name: parameters[4],
        bound_product_id: null,
        created_at: parameters[5],
        updated_at: parameters[5],
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'SELECT count(DISTINCT sku_key)::int AS matches FROM workflow_platform.sku_identity_observation',
    )) {
      const keys = new Set(parameters[0]);
      const matches = [...identities.values()].filter((row) => (
        keys.has(row.sku_key)
        && row.owner_count > 0
      )).length;
      return {
        rows: [{
          matches: matches + [...liveObserved].filter((key) => keys.has(key)).length,
        }],
      };
    }
    if (text.startsWith(
      'SELECT sku_key, state, bound_product_id FROM workflow_platform.sku_identity WHERE reservation_owner',
    )) {
      return {
        rows: [...identities.values()]
          .filter((row) => row.reservation_owner === parameters[0])
          .map((row) => ({ ...row })),
      };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.sku_identity SET state = 'bound'",
    )) {
      let rowCount = 0;
      for (const row of identities.values()) {
        if (
          row.reservation_owner === parameters[0]
          && row.state === 'reserved'
        ) {
          row.state = 'bound';
          row.bound_product_id = parameters[1];
          row.updated_at = parameters[2];
          rowCount += 1;
        }
      }
      return { rows: [], rowCount };
    }
    if (text.startsWith(
      'SELECT state, count(*)::int AS identities',
    )) {
      const grouped = new Map();
      for (const row of identities.values()) {
        const current = grouped.get(row.state) ?? {
          state: row.state,
          identities: 0,
          observed_owners: 0,
        };
        current.identities += 1;
        current.observed_owners += row.owner_count;
        grouped.set(row.state, current);
      }
      return { rows: [...grouped.values()] };
    }
    throw new Error(`Unexpected SKU registry query: ${text}`);
  }

  const client = {
    query,
    release() {},
  };
  return {
    identities,
    liveObserved,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

function body(sellerSkus) {
  return {
    save_mode: 'AS_DRAFT',
    skus: sellerSkus.map((seller_sku) => ({ seller_sku })),
  };
}

function registryFor(fake) {
  return new GlobalSkuIdentityRegistry({
    pool: fake.pool,
    clock: () => new Date(NOW),
  });
}

test('SKU identity normalizes one global key independent of case or Unicode form', () => {
  assert.equal(normalizeSkuKey('  ｓｋｕ-a  '), 'SKU-A');
  assert.equal(normalizeSkuKey('sku-a'), 'SKU-A');
  assert.equal(
    skuReservationOwner('run-20261230-001', 12),
    'sku-reservation:run-20261230-001:12',
  );
  assert.throws(() => normalizeSkuKey(''), /SKU_IDENTITY_VALUE_INVALID/u);
});

test('global SKU reservation blocks any historical key and rolls back the whole payload', async () => {
  const fake = fakePool();
  fake.identities.set('USED-BY-OTHER-STORE', {
    sku_key: 'USED-BY-OTHER-STORE',
    display_sku: 'used-by-other-store',
    state: 'observed_conflict',
    owner_count: 2,
    reservation_owner: null,
    reserved_shop_code: null,
    reserved_product_name: null,
    bound_product_id: null,
  });
  const registry = registryFor(fake);
  const blocked = await registry.reserveExactPayload({
    ownerRunId: 'run-20261230-001',
    productIndex: 0,
    shopCode: 'CNSGCBCPLLCV',
    productName: 'Global collision',
    payload: body(['NEW-SKU-ONE', 'used-by-other-store']),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'sku_identity_conflict');
  assert.equal(fake.identities.has('NEW-SKU-ONE'), false);
});

test('reservation is idempotent for one frozen plan and permanent across stores', async () => {
  const fake = fakePool();
  const registry = registryFor(fake);
  const input = {
    ownerRunId: 'run-20261230-002',
    productIndex: 0,
    shopCode: 'CNSGCBCPLLCV',
    productName: 'SG Product',
    payload: body(['GLOBAL-SKU-001', 'GLOBAL-SKU-002']),
  };
  const first = await registry.reserveExactPayload(input);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const duplicate = await registry.reserveExactPayload(input);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);

  const otherStore = await registry.reserveExactPayload({
    ownerRunId: 'run-20261230-003',
    productIndex: 0,
    shopCode: 'CNMYCBCPLLCT',
    productName: 'MY Product',
    payload: body(['global-sku-001']),
  });
  assert.equal(otherStore.ok, false);
  assert.equal(otherStore.reason, 'sku_identity_conflict');
  assert.equal(fake.identities.size, 2);
});

test('reservation also blocks a just-observed SKU before registry refresh', async () => {
  const fake = fakePool();
  fake.liveObserved.add('FRESH-WMS-SKU-001');
  const registry = registryFor(fake);
  const blocked = await registry.reserveExactPayload({
    ownerRunId: 'run-20261230-005',
    productIndex: 0,
    shopCode: 'CNSGCBCPLLCV',
    productName: 'Fresh WMS Collision',
    payload: body(['FRESH-WMS-SKU-001']),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'sku_identity_conflict');
  assert.equal(fake.identities.size, 0);
});

test('confirmed product readback atomically binds reserved SKUs to one product id', async () => {
  const fake = fakePool();
  const registry = registryFor(fake);
  const reserved = await registry.reserveExactPayload({
    ownerRunId: 'run-20261230-004',
    productIndex: 5,
    shopCode: 'CNSGCBCPLLCV',
    productName: 'Bind Product',
    payload: body(['GLOBAL-BIND-001']),
  });
  const bound = await registry.confirmBinding({
    reservationOwner: reserved.reservationOwner,
    productId: '1729384000000000001',
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.bound, 1);
  const duplicate = await registry.confirmBinding({
    reservationOwner: reserved.reservationOwner,
    productId: '1729384000000000001',
  });
  assert.equal(duplicate.duplicate, true);
  await assert.rejects(
    () => registry.confirmBinding({
      reservationOwner: reserved.reservationOwner,
      productId: '1729384000000000002',
    }),
    /SKU_IDENTITY_BINDING_CONFLICT/u,
  );
  assert.equal(
    fake.identities.get('GLOBAL-BIND-001').bound_product_id,
    '1729384000000000001',
  );
  const status = await registry.status();
  assert.equal(status.states.bound.identities, 1);
  assert.equal(status.globalReuseAllowed, false);
});

test('global SKU migration seeds every observed source and forbids key deletion', async () => {
  const fs = await import('node:fs');
  const sql = fs.readFileSync(
    new URL(
      '../workflow-platform/migrations/004_workflow_platform_global_sku_identity.sql',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(sql, /sku_identity_owner/u);
  assert.match(sql, /core\.product_sku_snapshot/u);
  assert.match(sql, /wms\.item_source_record/u);
  assert.match(sql, /wms\.item_identifier/u);
  assert.match(sql, /wms\.channel_catalog_mapping/u);
  assert.match(sql, /global SKU identities cannot be deleted/u);
  assert.match(sql, /Every generated seller_sku is reserved before send/u);
});
