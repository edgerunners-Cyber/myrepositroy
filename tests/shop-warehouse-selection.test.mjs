import assert from 'node:assert/strict';
import test from 'node:test';

import {
  selectShopWarehouseProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';

function fakePool() {
  const profile = {
    shop_id: '8647030893313557642',
    shop_code: 'CNSGCB48LLG2',
    credential_status: 'authorized',
    currency: 'SGD',
    warehouse_id: null,
    warehouse_selection_source: null,
    runtime_profile_status: 'profile_pending',
    warehouse_candidates: [
      {
        id: '7327903513727305474',
        name: 'boostware SG',
        status: 'ENABLED',
      },
      {
        id: '7532361573818943250',
        name: '菜鸟香港',
        status: 'ENABLED',
      },
    ],
  };
  const events = [];
  const sql = [];
  async function query(statement, parameters = []) {
    const text = statement.replace(/\s+/g, ' ').trim();
    sql.push(text);
    if (text.startsWith(
      'SELECT shop_id, shop_code, credential_status, currency',
    )) {
      return { rows: [{ ...profile }], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.shop_authorization_profile SET warehouse_id',
    )) {
      profile.warehouse_id = parameters[1];
      profile.warehouse_selection_source = parameters[2];
      profile.runtime_profile_status = 'ready';
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.shop_warehouse_selection_event',
    )) {
      events.push({
        selection_id: parameters[0],
        shop_code: parameters[2],
        previous_warehouse_id: parameters[3],
        selected_warehouse_id: parameters[4],
        selected_warehouse_name: parameters[5],
        selection_source: parameters[6],
        selected_by: parameters[7],
        reason: parameters[8],
        candidate_snapshot_sha256: parameters[9],
      });
      return { rows: [], rowCount: 1 };
    }
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected warehouse selection query: ${text}`);
  }
  const client = { query, release() {} };
  return {
    events,
    profile,
    sql,
    pool: { connect: async () => client },
  };
}

test('explicit Boostware SG selection updates the profile and appends provenance', async () => {
  const fake = fakePool();
  const result = await selectShopWarehouseProfile(fake.pool, {
    shopCode: 'CNSGCB48LLG2',
    warehouseName: 'BOOSTWARE SG',
    selectionSource: 'official_boostware',
    selectedBy: 'local-owner-27896',
    reason: 'User selected Boostware SG temporarily',
    clock: () => new Date('2026-12-31T06:40:00.000Z'),
  });
  assert.equal(result.duplicate, false);
  assert.equal(result.warehouseId, '7327903513727305474');
  assert.equal(result.warehouseName, 'boostware SG');
  assert.equal(result.runtimeProfileStatus, 'ready');
  assert.equal(fake.profile.warehouse_id, '7327903513727305474');
  assert.equal(fake.profile.warehouse_selection_source, 'official_boostware');
  assert.equal(fake.profile.runtime_profile_status, 'ready');
  assert.equal(fake.events.length, 1);
  assert.equal(
    fake.events[0].selected_warehouse_id,
    '7327903513727305474',
  );
  assert.equal(fake.events[0].previous_warehouse_id, null);
  assert.equal(fake.events[0].selected_by, 'local-owner-27896');
  assert.match(fake.events[0].candidate_snapshot_sha256, /^[0-9a-f]{64}$/u);
});

test('official Boostware source rejects a candidate with a different name', async () => {
  const fake = fakePool();
  await assert.rejects(
    selectShopWarehouseProfile(fake.pool, {
      shopCode: 'CNSGCB48LLG2',
      warehouseName: '菜鸟香港',
      selectionSource: 'official_boostware',
      selectedBy: 'local-owner-27896',
      reason: 'Must not mislabel source',
    }),
    /boostware selection mismatch/u,
  );
  assert.equal(fake.events.length, 0);
});
