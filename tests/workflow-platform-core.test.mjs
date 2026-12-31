import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  getWorkflowNode,
  normalizeWorkflowRequest,
  sha256Json,
} from '../workflow-platform/catalog.mjs';
import { WorkflowRequestService } from '../workflow-platform/service.mjs';

const ACTOR = '00000000-0000-4000-8000-000000000001';
const NOW = '2026-12-30T09:00:00.000Z';

function rowSha(value) {
  return sha256Json(value);
}

function requestFor(nodeCode, overrides = {}) {
  return {
    schema_version: 'workflow-request.v1',
    workflow_code: nodeCode.startsWith('tap.')
      ? 'tap_link_export'
      : nodeCode.startsWith('listing.')
        ? 'auto_listing'
        : 'internal_command',
    node_code: nodeCode,
    source: {
      kind: nodeCode.startsWith('internal.')
        ? 'internal_command'
        : 'excel',
      source_ref: `test-source:${nodeCode}`,
      row_sha256: rowSha(nodeCode),
      mapping_version: 'test-mapping-v1',
    },
    rule_version: 'test-rule-v1',
    shop_code: 'CNSGCBCPLLCV',
    payload: { marker: nodeCode },
    ...overrides,
  };
}

function fakePool() {
  const members = new Map([[
    ACTOR,
    {
      member_id: ACTOR,
      external_subject: 'member-one',
      member_role: 'member',
      active: true,
    },
  ]]);
  const requests = new Map();
  const approvals = [];
  let currentActor = null;

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] };
    if (text.startsWith("SELECT set_config('workflow.actor_id'")) {
      currentActor = parameters[0];
      return { rows: [] };
    }
    if (text.startsWith('SELECT member_id, member_role, active')) {
      const member = members.get(parameters[0]);
      return { rows: member ? [member] : [] };
    }
    if (text.startsWith('SELECT request_id FROM workflow_platform.request WHERE idempotency_key')) {
      const found = [...requests.values()].find(
        (row) => row.idempotency_key === parameters[0],
      );
      return { rows: found ? [{ request_id: found.request_id }] : [] };
    }
    if (text.startsWith('INSERT INTO workflow_platform.request')) {
      const row = {
        request_id: parameters[0],
        idempotency_key: parameters[1],
        schema_version: parameters[2],
        workflow_code: parameters[3],
        node_code: parameters[4],
        risk_kind: parameters[5],
        approval_policy: parameters[6],
        source_kind: parameters[7],
        source_ref: parameters[8],
        row_sha256: parameters[9],
        mapping_version: parameters[10],
        rule_version: parameters[11],
        shop_code: parameters[12],
        payload: JSON.parse(parameters[13]),
        payload_sha256: parameters[14],
        plan: parameters[15] === null ? null : JSON.parse(parameters[15]),
        plan_sha256: parameters[16],
        state: 'draft',
        requested_by: parameters[17],
        approved_by: null,
        approved_at: null,
        lease_token: null,
        lease_owner: null,
        lease_expires_at: null,
        result: null,
        error_code: null,
        created_at: parameters[18],
        updated_at: parameters[18],
        finished_at: null,
      };
      requests.set(row.request_id, row);
      return { rows: [] };
    }
    if (text.startsWith('SELECT state, approval_policy, plan_sha256')) {
      const row = requests.get(parameters[0]);
      return {
        rows: row ? [{
          state: row.state,
          approval_policy: row.approval_policy,
          plan_sha256: row.plan_sha256,
        }] : [],
      };
    }
    if (text.startsWith('INSERT INTO workflow_platform.approval')) {
      approvals.push({
        approval_id: parameters[0],
        request_id: parameters[1],
        plan_sha256: parameters[2],
        approved_by: parameters[3],
        decision: 'approved',
        created_at: parameters[4],
      });
      return { rows: [] };
    }
    if (text.startsWith("UPDATE workflow_platform.request SET state = 'approved', approved_by")) {
      const row = requests.get(parameters[0]);
      row.state = 'approved';
      row.approved_by = parameters[1];
      row.approved_at = parameters[2];
      row.updated_at = parameters[2];
      return { rows: [] };
    }
    if (text.startsWith("UPDATE workflow_platform.request SET state = $2, updated_at = $3")) {
      const row = requests.get(parameters[0]);
      row.state = parameters[1];
      row.updated_at = parameters[2];
      return { rows: [] };
    }
    if (text.startsWith("UPDATE workflow_platform.request SET state = 'queued'")) {
      const row = requests.get(parameters[0]);
      row.state = 'queued';
      row.updated_at = parameters[1];
      return { rows: [] };
    }
    if (text.startsWith('SELECT * FROM workflow_platform.request WHERE state =')) {
      const row = [...requests.values()]
        .filter((item) => item.state === 'queued')
        .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith("UPDATE workflow_platform.request SET state = 'running', lease_token")) {
      const row = requests.get(parameters[4]);
      row.state = 'running';
      row.lease_token = parameters[1];
      row.lease_owner = parameters[2];
      row.lease_expires_at = parameters[3];
      row.updated_at = parameters[0];
      return { rows: [] };
    }
    if (text.startsWith('SELECT state, lease_token')) {
      const row = requests.get(parameters[0]);
      return {
        rows: row ? [{
          state: row.state,
          lease_token: row.lease_token,
          workflow_code: row.workflow_code,
          node_code: row.node_code,
          shop_code: row.shop_code,
        }] : [],
      };
    }
    if (text.startsWith('UPDATE workflow_platform.request SET state = $2, lease_token = NULL')) {
      const row = requests.get(parameters[0]);
      row.state = parameters[1];
      row.lease_token = null;
      row.lease_owner = null;
      row.lease_expires_at = null;
      row.result = JSON.parse(parameters[2]);
      row.error_code = parameters[3];
      row.finished_at = parameters[4];
      row.updated_at = parameters[4];
      return { rows: [] };
    }
    if (text.startsWith('SELECT request_id, workflow_code, node_code, shop_code FROM workflow_platform.request WHERE state =')) {
      return {
        rows: [...requests.values()]
          .filter((row) => (
            row.state === 'running'
            && row.lease_expires_at
            && new Date(row.lease_expires_at) <= new Date(parameters[0])
          ))
          .map((row) => ({
            request_id: row.request_id,
            workflow_code: row.workflow_code,
            node_code: row.node_code,
            shop_code: row.shop_code,
          })),
      };
    }
    if (text.startsWith("UPDATE workflow_platform.request SET state = 'outcome_unknown'")) {
      const row = requests.get(parameters[0]);
      row.state = 'outcome_unknown';
      row.lease_token = null;
      row.lease_owner = null;
      row.lease_expires_at = null;
      row.error_code = 'WORKER_LEASE_EXPIRED_OUTCOME_UNKNOWN';
      row.finished_at = parameters[1];
      row.updated_at = parameters[1];
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO ai_platform.event')) {
      return {
        rowCount: 1,
        rows: [{
          event_id: '1',
          status: 'pending',
          created_at: new Date(NOW),
        }],
      };
    }
    if (text === 'SELECT pg_notify(\'ai_orchestrator\', $1)') {
      return { rows: [] };
    }
    throw new Error(`Unexpected workflow service query: ${text}`);
  }

  const client = {
    query,
    release() {},
  };
  return {
    pool: {
      query,
      connect: async () => client,
    },
    requests,
    approvals,
    currentActor() {
      return currentActor;
    },
  };
}

function serviceFor(fake, ids = []) {
  let next = 0;
  return new WorkflowRequestService({
    pool: fake.pool,
    id: () => ids[next++] ?? crypto.randomUUID(),
    clock: () => new Date(NOW),
  });
}

test('workflow catalog approves only key nodes and exceptions', () => {
  assert.equal(getWorkflowNode('internal.daily-brief.read').approvalPolicy, 'none');
  assert.equal(getWorkflowNode('listing.product.draft.create').approvalPolicy, 'none');
  assert.equal(getWorkflowNode('tap.link.generate').approvalPolicy, 'none');
  assert.equal(getWorkflowNode('listing.product.activate').approvalPolicy, 'one_active_member');
  assert.equal(getWorkflowNode('listing.product.delete').approvalPolicy, 'one_active_member');
  assert.equal(getWorkflowNode('tap.exception.remediate').approvalPolicy, 'one_active_member');
});

test('daily brief command queues directly without approval', async () => {
  const fake = fakePool();
  const requestId = '00000000-0000-4000-8000-000000000101';
  const service = serviceFor(fake, [requestId]);
  const created = await service.createRequest({
    request: requestFor('internal.daily-brief.read'),
    actorId: ACTOR,
  });
  const submitted = await service.submitRequest({
    requestId: created.requestId,
    actorId: ACTOR,
  });
  assert.equal(submitted.state, 'queued');
  assert.equal(submitted.approvalRequired, false);
  assert.equal(fake.approvals.length, 0);
});

test('routine TAP link generation queues directly while final activation needs one-person approval', async () => {
  const fake = fakePool();
  const tapService = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000201',
  ]);
  const tap = await tapService.createRequest({
    request: requestFor('tap.link.generate'),
    actorId: ACTOR,
    plan: { campaignId: '1', productId: '2', creatorCommissionRate: 2000 },
  });
  assert.equal(
    (await tapService.submitRequest({
      requestId: tap.requestId,
      actorId: ACTOR,
    })).state,
    'queued',
  );

  const approvalService = serviceFor(fake, [
    '00000000-0000-4000-8000-000000000210',
    '00000000-0000-4000-8000-000000000211',
  ]);
  const activation = await approvalService.createRequest({
    request: requestFor('listing.product.activate'),
    actorId: ACTOR,
    plan: { productId: '123', shopCode: 'CNSGCBCPLLCV' },
  });
  assert.equal(
    (await approvalService.submitRequest({
      requestId: activation.requestId,
      actorId: ACTOR,
    })).state,
    'awaiting_approval',
  );
  const approved = await approvalService.approveAndQueue({
    requestId: activation.requestId,
    approverId: ACTOR,
  });
  assert.equal(approved.state, 'queued');
  assert.equal(fake.approvals.length, 1);
});

test('queued request claims once and lease loss becomes outcome_unknown without retry', async () => {
  const fake = fakePool();
  const requestId = '00000000-0000-4000-8000-000000000301';
  const service = serviceFor(fake, [
    requestId,
    '00000000-0000-4000-8000-000000000302',
  ]);
  await service.createRequest({
    request: requestFor('listing.product.draft.create'),
    actorId: ACTOR,
  });
  await service.submitRequest({ requestId, actorId: ACTOR });
  const claim = await service.claimNext({ workerId: 'worker-1', leaseSeconds: 30 });
  assert.equal(claim.requestId, requestId);
  assert.equal(fake.requests.get(requestId).state, 'running');
  const later = new WorkflowRequestService({
    pool: fake.pool,
    clock: () => new Date('2026-12-30T09:01:00.000Z'),
  });
  const recovered = await later.recoverExpiredLeases();
  assert.equal(recovered.recovered, 1);
  assert.equal(fake.requests.get(requestId).state, 'outcome_unknown');
  assert.equal(fake.requests.get(requestId).error_code, 'WORKER_LEASE_EXPIRED_OUTCOME_UNKNOWN');
});

test('credential and raw sensitive result fields are rejected', async () => {
  assert.throws(
    () => normalizeWorkflowRequest(requestFor('internal.analysis.read', {
      payload: { access_token: 'forbidden' },
    })),
    /credential field forbidden/u,
  );
  const fake = fakePool();
  const requestId = '00000000-0000-4000-8000-000000000401';
  const service = serviceFor(fake, [
    requestId,
    '00000000-0000-4000-8000-000000000402',
  ]);
  await service.createRequest({
    request: requestFor('listing.product.draft.create'),
    actorId: ACTOR,
  });
  await service.submitRequest({ requestId, actorId: ACTOR });
  const claim = await service.claimNext({ workerId: 'worker-1', leaseSeconds: 300 });
  await assert.rejects(
    () => service.finishRequest({
      requestId,
      leaseToken: claim.leaseToken,
      outcome: 'succeeded',
      result: { product_promotion_link: 'must-be-encrypted' },
    }),
    /encrypted result_ref/u,
  );
});

test('workflow migration freezes request/plan and enforces one-person key/exception approval', async () => {
  const sql = fs.readFileSync(
    path.resolve(
      'workflow-platform',
      'migrations',
      '001_workflow_platform_foundation.sql',
    ),
    'utf8',
  );
  assert.match(sql, /workflow approval plan hash mismatch/u);
  assert.match(sql, /workflow plan binding is immutable once set/u);
  assert.match(sql, /finished workflow request is immutable/u);
  assert.match(sql, /workflow request events are append-only/u);
  assert.match(sql, /member_active IS NOT TRUE/u);
});
