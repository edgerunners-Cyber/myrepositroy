import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ListingPresaleRegistry,
} from '../workflow-platform/listing-presale-registry.mjs';

const RENEWAL_ID = '00000000-0000-4000-8000-000000000901';
const REQUEST_ID = '00000000-0000-4000-8000-000000000902';

function fakePool() {
  const renewals = new Map();
  const events = [];
  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith(
      'SELECT * FROM workflow_platform.listing_presale_renewal WHERE store_code = $1',
    )) {
      const row = [...renewals.values()].find((item) => (
        item.store_code === parameters[0]
        && item.product_id === parameters[1]
      ));
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.listing_presale_renewal_event',
    )) {
      events.push(parameters);
      return { rows: [] };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.listing_presale_renewal',
    )) {
      const row = {
        renewal_id: parameters[0],
        store_code: parameters[1],
        product_id: parameters[2],
        request_id: parameters[3],
        duration_days: parameters[4],
        sku_count: parameters[5],
        state: 'active',
        cycle_started_at: parameters[6],
        next_due_at: parameters[7],
        last_confirmed_at: null,
        created_at: parameters[6],
        updated_at: parameters[6],
      };
      renewals.set(row.renewal_id, row);
      return { rows: [{ ...row }] };
    }
    if (text.startsWith(
      'SELECT * FROM workflow_platform.listing_presale_renewal WHERE ($1::boolean = true',
    )) {
      return {
        rows: [...renewals.values()].map((row) => ({ ...row })),
      };
    }
    if (text.startsWith(
      'SELECT * FROM workflow_platform.listing_presale_renewal WHERE renewal_id = $1',
    )) {
      const row = renewals.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.listing_presale_renewal SET cycle_started_at',
    )) {
      const row = renewals.get(parameters[0]);
      row.cycle_started_at = parameters[1];
      row.next_due_at = parameters[2];
      row.last_confirmed_at = parameters[1];
      row.updated_at = parameters[1];
      return { rows: [{ ...row }] };
    }
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) {
      return { rows: [] };
    }
    throw new Error(`Unexpected presale registry query: ${text}`);
  }
  const client = { query, release() {} };
  return {
    events,
    renewals,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

function plan() {
  return {
    storeCode: 'CNSGCBCPLLCV',
    body: {
      skus: [
        {
          seller_sku: 'PRESALE-1',
          pre_sale: {
            type: 'PRE_ORDER',
            fulfillment_type: { handling_duration_days: 30 },
          },
        },
        {
          seller_sku: 'PRESALE-2',
          pre_sale: {
            type: 'PRE_ORDER',
            fulfillment_type: { handling_duration_days: 30 },
          },
        },
      ],
    },
  };
}

test('presale registry tracks 30-day cycle, reports due items and records manual renewal', async () => {
  const fake = fakePool();
  let now = Date.parse('2026-12-31T00:00:00.000Z');
  const registry = new ListingPresaleRegistry({
    pool: fake.pool,
    id: () => RENEWAL_ID,
    clock: () => new Date(now),
  });
  const created = await registry.registerCreated({
    requestId: REQUEST_ID,
    productId: '1730064726487763199',
    storeCode: 'CNSGCBCPLLCV',
    plan: plan(),
  });
  assert.equal(created.registered, true);
  assert.equal(created.durationDays, 30);
  assert.equal(created.skuCount, 2);
  assert.equal(created.nextDueAt, '2027-01-30T00:00:00.000Z');
  assert.equal(fake.events.length, 1);

  const duplicate = await registry.registerCreated({
    requestId: REQUEST_ID,
    productId: '1730064726487763199',
    storeCode: 'CNSGCBCPLLCV',
    plan: plan(),
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(fake.renewals.size, 1);

  now = Date.parse('2027-01-31T00:00:00.000Z');
  const due = await registry.list();
  assert.equal(due.due, 1);
  assert.equal(due.renewals[0].overdueDays, 1);
  assert.equal(due.externalWrites, 0);

  const confirmed = await registry.confirmManualRenewal({
    renewalId: RENEWAL_ID,
    actor: 'local-owner-27896',
    reason: 'Renewed in Seller Center',
  });
  assert.equal(confirmed.nextDueAt, '2027-03-02T00:00:00.000Z');
  assert.equal(fake.events.length, 2);
  assert.equal(
    (await registry.list()).due,
    0,
  );
});

test('presale registry ignores regular listings and rejects mixed presale SKUs', async () => {
  const fake = fakePool();
  const registry = new ListingPresaleRegistry({
    pool: fake.pool,
    id: () => RENEWAL_ID,
  });
  const regular = await registry.registerCreated({
    requestId: REQUEST_ID,
    productId: '1730064726487763200',
    storeCode: 'CNSGCBCPLLCV',
    plan: { body: { skus: [{ seller_sku: 'REGULAR-1' }] } },
  });
  assert.equal(regular.registered, false);
  await assert.rejects(
    registry.registerCreated({
      requestId: REQUEST_ID,
      productId: '1730064726487763201',
      storeCode: 'CNSGCBCPLLCV',
      plan: {
        body: {
          skus: [
            {
              pre_sale: {
                type: 'PRE_ORDER',
                fulfillment_type: { handling_duration_days: 30 },
              },
            },
            {},
          ],
        },
      },
    }),
    /LISTING_PRESALE_MIXED_SKUS/u,
  );
});
