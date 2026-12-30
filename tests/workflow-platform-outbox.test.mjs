import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

import {
  normalizeProjectedResultFields,
  normalizeSafeResultFields,
  WorkflowResultOutboxService,
} from '../workflow-platform/result-outbox.mjs';

const REQUEST_ID = '00000000-0000-4000-8000-000000000010';
const PROJECTION_REF = 'projection:00000000-0000-4000-8000-000000000020';
const NOW = '2026-12-30T09:00:00.000Z';

function fakePool() {
  const requests = new Map([[
    REQUEST_ID,
    { request_id: REQUEST_ID, state: 'succeeded' },
  ]]);
  const outbox = new Map();

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] };
    if (text.startsWith('SELECT state FROM workflow_platform.request')) {
      const row = requests.get(parameters[0]);
      return { rows: row ? [{ state: row.state }] : [] };
    }
    if (text.startsWith(
      'SELECT delivery_id, state FROM workflow_platform.result_outbox WHERE delivery_key',
    )) {
      const row = [...outbox.values()].find(
        (item) => item.delivery_key === parameters[0],
      );
      return {
        rows: row ? [{ delivery_id: row.delivery_id, state: row.state }] : [],
      };
    }
    if (text.startsWith('INSERT INTO workflow_platform.result_outbox')) {
      const row = {
        delivery_id: parameters[0],
        request_id: parameters[1],
        target_record_id: parameters[2],
        delivery_key: parameters[3],
        safe_fields: JSON.parse(parameters[4]),
        projection_ref: parameters[5],
        state: 'pending',
        attempt_count: 0,
        lease_token: null,
        lease_owner: null,
        lease_expires_at: null,
        error_code: null,
        created_at: parameters[6],
        updated_at: parameters[6],
        delivered_at: null,
        finished_at: null,
      };
      outbox.set(row.delivery_id, row);
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'SELECT delivery_id, request_id, target_record_id, safe_fields, projection_ref FROM workflow_platform.result_outbox WHERE state',
    )) {
      const row = [...outbox.values()]
        .filter((item) => item.state === 'pending')
        .sort((a, b) => (
          a.created_at.localeCompare(b.created_at)
          || a.delivery_id.localeCompare(b.delivery_id)
        ))[0];
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.result_outbox SET state = 'sending', attempt_count",
    )) {
      const row = outbox.get(parameters[4]);
      if (!row || row.state !== 'pending') {
        return { rows: [], rowCount: 0 };
      }
      row.state = 'sending';
      row.attempt_count += 1;
      row.lease_token = parameters[1];
      row.lease_owner = parameters[2];
      row.lease_expires_at = parameters[3];
      row.updated_at = parameters[0];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.result_outbox SET state = $2, lease_token = NULL',
    )) {
      const row = outbox.get(parameters[0]);
      if (
        !row
        || row.state !== 'sending'
        || row.lease_token !== parameters[4]
      ) {
        return { rows: [], rowCount: 0 };
      }
      row.state = parameters[1];
      row.lease_token = null;
      row.lease_owner = null;
      row.lease_expires_at = null;
      row.error_code = parameters[2];
      row.delivered_at = parameters[1] === 'delivered' ? parameters[3] : null;
      row.finished_at = parameters[3];
      row.updated_at = parameters[3];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'SELECT delivery_id FROM workflow_platform.result_outbox WHERE state',
    )) {
      return {
        rows: [...outbox.values()]
          .filter((item) => (
            item.state === 'sending'
            && new Date(item.lease_expires_at) <= new Date(parameters[0])
          ))
          .map((item) => ({ delivery_id: item.delivery_id })),
      };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.result_outbox SET state = 'outcome_unknown'",
    )) {
      const row = outbox.get(parameters[0]);
      row.state = 'outcome_unknown';
      row.lease_token = null;
      row.lease_owner = null;
      row.lease_expires_at = null;
      row.error_code = 'RESULT_DELIVERY_LEASE_EXPIRED_OUTCOME_UNKNOWN';
      row.finished_at = parameters[1];
      row.updated_at = parameters[1];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'SELECT delivery_id, request_id, target_record_id, safe_fields, projection_ref, state FROM workflow_platform.result_outbox WHERE delivery_id',
    )) {
      const row = outbox.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.result_outbox SET state = 'delivered'",
    )) {
      const row = outbox.get(parameters[0]);
      if (!row || row.state !== 'outcome_unknown') {
        return { rows: [], rowCount: 0 };
      }
      row.state = 'delivered';
      row.error_code = null;
      row.delivered_at = parameters[1];
      row.updated_at = parameters[1];
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected outbox query: ${text}`);
  }

  const client = {
    query,
    release() {},
  };
  return {
    outbox,
    requests,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

function serviceFor(fake, currentTime = NOW) {
  let now = currentTime;
  const service = new WorkflowResultOutboxService({
    pool: fake.pool,
    id: () => crypto.randomUUID(),
    clock: () => new Date(now),
  });
  return {
    service,
    setClock(value) {
      now = value;
    },
  };
}

test('result outbox persists only safe fields and projects transient Tap output', () => {
  assert.deepEqual(normalizeSafeResultFields({
    request_state: 'succeeded',
    'Plan Hash': 'a'.repeat(64),
    'Product ID': '1729384',
  }), {
    'Request State': 'succeeded',
    'Plan Hash': 'a'.repeat(64),
    'Product ID': '1729384',
  });
  assert.throws(
    () => normalizeSafeResultFields({ 'Access Token': 'secret' }),
    /forbidden|credential/u,
  );
  assert.throws(
    () => normalizeSafeResultFields({
      'Approval Link': 'https://example.test/secret',
    }),
    /forbidden|URL/u,
  );
  assert.deepEqual(normalizeProjectedResultFields({
    tap: 'https://example.test/tap?signature=transient',
  }), {
    Tap: 'https://example.test/tap?signature=transient',
  });
});

test('result outbox sends by record id once and never claims it again', async () => {
  const fake = fakePool();
  const { service } = serviceFor(fake);
  const queued = await service.enqueueDelivery({
    requestId: REQUEST_ID,
    targetRecordId: 'rec-001',
    safeFields: { 'Request State': 'succeeded' },
    projectionRef: PROJECTION_REF,
  });
  const duplicate = await service.enqueueDelivery({
    requestId: REQUEST_ID,
    targetRecordId: 'rec-001',
    safeFields: { 'Request State': 'succeeded' },
    projectionRef: PROJECTION_REF,
  });
  assert.equal(duplicate.deliveryId, queued.deliveryId);
  assert.equal(duplicate.duplicate, true);

  const sent = [];
  const delivered = await service.deliverNext({
    workerId: 'worker-one',
    sender: async (payload) => {
      sent.push(payload);
    },
    projectionLoader: async () => ({
      Tap: 'https://example.test/tap?signature=transient',
    }),
  });
  assert.equal(delivered.state, 'delivered');
  assert.deepEqual(sent, [{
    recordId: 'rec-001',
    fields: {
      'Request State': 'succeeded',
      Tap: 'https://example.test/tap?signature=transient',
    },
  }]);
  assert.equal(await service.deliverNext({
    workerId: 'worker-two',
    sender: async () => {
      throw new Error('must not send twice');
    },
  }), null);
  assert.equal(fake.outbox.get(queued.deliveryId).attempt_count, 1);
});

test('ambiguous Feishu write becomes outcome_unknown and is confirmed by readback only', async () => {
  const fake = fakePool();
  const { service } = serviceFor(fake);
  const queued = await service.enqueueDelivery({
    requestId: REQUEST_ID,
    targetRecordId: 'rec-002',
    safeFields: {
      'Request State': 'succeeded',
      'Product ID': '1729384',
    },
  });
  const unknown = await service.deliverNext({
    workerId: 'worker-one',
    sender: async () => {
      throw new Error('FEISHU_WRITE_OUTCOME_UNKNOWN');
    },
  });
  assert.equal(unknown.state, 'outcome_unknown');
  assert.equal(await service.deliverNext({
    workerId: 'worker-two',
    sender: async () => {
      throw new Error('must not resend');
    },
  }), null);

  const partial = await service.confirmOutcomeByReadback({
    deliveryId: queued.deliveryId,
    reader: async () => ({ 'Request State': 'succeeded' }),
  });
  assert.equal(partial.confirmed, false);
  const confirmed = await service.confirmOutcomeByReadback({
    deliveryId: queued.deliveryId,
    reader: async () => ({
      'Request State': 'succeeded',
      'Product ID': '1729384',
    }),
  });
  assert.equal(confirmed.confirmed, true);
  assert.equal(fake.outbox.get(queued.deliveryId).state, 'delivered');
  assert.equal(fake.outbox.get(queued.deliveryId).attempt_count, 1);
});

test('definite insert rejection blocks while a lost lease becomes outcome_unknown', async () => {
  const fake = fakePool();
  const { service, setClock } = serviceFor(fake);
  const rejected = await service.enqueueDelivery({
    requestId: REQUEST_ID,
    targetRecordId: 'rec-003',
    safeFields: { 'Request State': 'blocked' },
  });
  const blocked = await service.deliverNext({
    workerId: 'worker-one',
    sender: async () => {
      throw new Error('Feishu Bitable request rejected: HTTP 422');
    },
  });
  assert.equal(blocked.state, 'blocked');
  assert.equal(fake.outbox.get(rejected.deliveryId).attempt_count, 1);

  const fakeLease = fakePool();
  const held = serviceFor(fakeLease);
  const queued = await held.service.enqueueDelivery({
    requestId: REQUEST_ID,
    targetRecordId: 'rec-004',
    safeFields: { 'Request State': 'succeeded' },
  });
  const claim = await held.service.claimNext({
    workerId: 'worker-one',
    leaseSeconds: 30,
  });
  assert.equal(claim.deliveryId, queued.deliveryId);
  held.setClock('2026-12-30T09:01:00.000Z');
  const recovered = await held.service.recoverExpiredLeases();
  assert.equal(recovered.recovered, 1);
  assert.equal(fakeLease.outbox.get(queued.deliveryId).state, 'outcome_unknown');
  assert.equal(fakeLease.outbox.get(queued.deliveryId).attempt_count, 1);
});

test('result outbox migration freezes bindings and forbids automatic resend', () => {
  const sql = fs.readFileSync(
    new URL(
      '../workflow-platform/migrations/002_workflow_platform_result_outbox.sql',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(sql, /attempt_count BETWEEN 0 AND 1/u);
  assert.match(
    sql,
    /OLD\.state = 'outcome_unknown' AND NEW\.state = 'delivered'/u,
  );
  assert.match(sql, /result outbox events are append-only/u);
  assert.doesNotMatch(
    sql,
    /OLD\.state = 'outcome_unknown' AND NEW\.state = 'sending'/u,
  );
});
