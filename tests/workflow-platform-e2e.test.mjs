import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { FeishuBitableConnector } from '../workflow-platform/feishu-bitable-connector.mjs';
import {
  getWorkflowNode,
  normalizeWorkflowRequest,
  sha256Json,
} from '../workflow-platform/catalog.mjs';
import { WorkflowExecutionRuntime } from '../workflow-platform/runtime.mjs';

const ACTOR = '00000000-0000-4000-8000-000000000001';
const NOW = '2026-12-30T09:00:00.000Z';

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
      kind: nodeCode === 'tap.link.generate'
        ? 'feishu_bitable'
        : 'internal_command',
      source_ref: nodeCode === 'tap.link.generate'
        ? 'rec-001'
        : `command:${nodeCode}`,
      row_sha256: sha256Json({ nodeCode, source: 'test' }),
      mapping_version: 'test-mapping-v1',
    },
    rule_version: 'test-rule-v1',
    shop_code: 'CNSGCBCPLLCV',
    payload: {
      marker: nodeCode,
    },
    ...overrides,
  };
}

class MemoryRequestService {
  constructor() {
    this.requests = new Map();
    this.idempotency = new Map();
    this.approvals = [];
  }

  async createRequest({ request, actorId, plan = null }) {
    const normalized = normalizeWorkflowRequest(request);
    const existing = this.idempotency.get(normalized.idempotency_key);
    if (existing) {
      return {
        requestId: existing,
        duplicate: true,
        state: 'draft',
        externalWrites: 0,
      };
    }
    const requestId = crypto.randomUUID();
    if (
      normalized.approval_policy === 'one_active_member'
      && plan === null
    ) {
      throw new Error('Approval-controlled workflow request requires frozen plan');
    }
    this.requests.set(requestId, {
      requestId,
      ...normalized,
      plan,
      state: 'draft',
      requestedBy: actorId,
      approvedBy: null,
      leaseToken: null,
      result: null,
      errorCode: null,
      executions: 0,
    });
    this.idempotency.set(normalized.idempotency_key, requestId);
    return {
      requestId,
      duplicate: false,
      state: 'draft',
      approvalPolicy: normalized.approval_policy,
      externalWrites: 0,
    };
  }

  async submitRequest({ requestId }) {
    const row = this.requests.get(requestId);
    if (row.approval_policy === 'none') row.state = 'queued';
    else row.state = 'awaiting_approval';
    return {
      requestId,
      state: row.state,
      approvalRequired: row.state === 'awaiting_approval',
      externalWrites: 0,
    };
  }

  async approveAndQueue({ requestId, approverId }) {
    const row = this.requests.get(requestId);
    assert.equal(row.state, 'awaiting_approval');
    assert.equal(row.approval_policy, 'one_active_member');
    assert.ok(row.plan);
    this.approvals.push({ requestId, approverId, planSha256: sha256Json(row.plan) });
    row.approvedBy = approverId;
    row.state = 'queued';
    return {
      requestId,
      state: 'queued',
      approvedBy: approverId,
      planSha256: sha256Json(row.plan),
      externalWrites: 0,
    };
  }

  async claimNext() {
    const row = [...this.requests.values()].find(
      (item) => item.state === 'queued',
    );
    if (!row) return null;
    row.state = 'running';
    row.leaseToken = crypto.randomUUID();
    row.executions += 1;
    return {
      requestId: row.requestId,
      workflowCode: row.workflow_code,
      nodeCode: row.node_code,
      riskKind: row.risk_kind,
      approvalPolicy: row.approval_policy,
      sourceKind: row.source.kind,
      sourceRef: row.source.source_ref,
      payload: row.payload,
      plan: row.plan,
      planSha256: row.plan ? sha256Json(row.plan) : null,
      leaseToken: row.leaseToken,
    };
  }

  async finishRequest({
    requestId,
    leaseToken,
    outcome,
    result = {},
    errorCode = null,
  }) {
    const row = this.requests.get(requestId);
    if (row.state !== 'running' || row.leaseToken !== leaseToken) {
      throw new Error('Workflow request lease is not active');
    }
    if (/"(?:access_token|refresh_token|app_secret)"/iu.test(JSON.stringify(result))) {
      throw new Error('Workflow result must use encrypted result_ref');
    }
    row.state = outcome;
    row.leaseToken = null;
    row.result = result;
    row.errorCode = errorCode;
    return {
      requestId,
      state: outcome,
      automaticRetry: false,
      externalWrites: 0,
    };
  }
}

function recordingOutbox() {
  const deliveries = [];
  return {
    deliveries,
    async enqueueDelivery(delivery) {
      deliveries.push(delivery);
      return {
        deliveryId: crypto.randomUUID(),
        duplicate: false,
        state: 'pending',
        externalWrites: 0,
      };
    },
  };
}

test('daily brief runs after command without approval and keeps audit state', async () => {
  const requests = new MemoryRequestService();
  let executed = 0;
  let readbacks = 0;
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: {
      'internal.daily-brief.read': {
        async execute() {
          executed += 1;
          return {
            outcome: 'succeeded',
            result: { report_ref: 'encrypted-report-ref' },
          };
        },
        async readback() {
          readbacks += 1;
          return { confirmed: true };
        },
      },
    },
  });
  const created = await requests.createRequest({
    request: requestFor('internal.daily-brief.read'),
    actorId: ACTOR,
  });
  const submitted = await requests.submitRequest({
    requestId: created.requestId,
    actorId: ACTOR,
  });
  assert.equal(submitted.state, 'queued');
  assert.equal(submitted.approvalRequired, false);
  const result = await runtime.executeNext({ workerId: 'worker-daily' });
  assert.equal(result.state, 'succeeded');
  assert.equal(result.readbackConfirmed, true);
  assert.equal(executed, 1);
  assert.equal(readbacks, 1);
  assert.equal(requests.approvals.length, 0);
});

test('routine TAP generation runs without approval and projects by Feishu record_id', async () => {
  const requests = new MemoryRequestService();
  const outbox = recordingOutbox();
  const runtime = new WorkflowExecutionRuntime({
    requests,
    outbox,
    executors: {
      'tap.link.generate': {
        async execute() {
          return {
            outcome: 'succeeded',
            result: { encrypted_result_ref: 'vault:tap:001' },
            delivery: {
              safeFields: {
                'Request State': 'succeeded',
                'Product ID': '1729384',
              },
            },
          };
        },
        async readback() {
          return { confirmed: true };
        },
      },
    },
  });
  const created = await requests.createRequest({
    request: requestFor('tap.link.generate'),
    actorId: ACTOR,
  });
  assert.equal(
    (await requests.submitRequest({ requestId: created.requestId })).state,
    'queued',
  );
  const executed = await runtime.executeNext({ workerId: 'worker-tap' });
  assert.equal(executed.state, 'succeeded');
  assert.equal(executed.deliveryQueued, true);
  assert.equal(outbox.deliveries.length, 1);
  assert.equal(outbox.deliveries[0].targetRecordId, 'rec-001');
  assert.equal(requests.approvals.length, 0);

  const writes = [];
  const connector = new FeishuBitableConnector({
    appToken: 'app-token-12345678',
    tableId: 'tbl-workflow',
    accessTokenProvider: async () => 'tenant-access-token',
    fetchImpl: async (url, options) => {
      writes.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify({
          code: 0,
          data: {
            record: {
              record_id: 'rec-001',
            },
          },
        })),
      };
    },
  });
  await connector.updateRecord(
    outbox.deliveries[0].targetRecordId,
    outbox.deliveries[0].safeFields,
  );
  assert.equal(writes.length, 1);
  assert.equal(writes[0].options.method, 'PUT');
  assert.match(writes[0].url, /\/records\/rec-001$/u);
  assert.deepEqual(JSON.parse(writes[0].options.body), {
    fields: {
      'Request State': 'succeeded',
      'Product ID': '1729384',
    },
  });
});

test('final activation waits for one approver and same requester may approve', async () => {
  const requests = new MemoryRequestService();
  let executed = 0;
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: {
      'listing.product.activate': {
        async execute() {
          executed += 1;
          return {
            outcome: 'succeeded',
            result: { product_id: '1729384', status: 'active' },
          };
        },
        async readback() {
          return { confirmed: true };
        },
      },
    },
  });
  const created = await requests.createRequest({
    request: requestFor('listing.product.activate'),
    actorId: ACTOR,
    plan: {
      nodeCode: 'listing.product.activate',
      shopCode: 'CNSGCBCPLLCV',
      payload: { product_id: '1729384' },
    },
  });
  const submitted = await requests.submitRequest({
    requestId: created.requestId,
    actorId: ACTOR,
  });
  assert.equal(submitted.state, 'awaiting_approval');
  assert.equal(await runtime.executeNext({ workerId: 'worker-activate' }), null);
  assert.equal(executed, 0);
  const approved = await requests.approveAndQueue({
    requestId: created.requestId,
    approverId: ACTOR,
  });
  assert.equal(approved.state, 'queued');
  assert.equal(
    getWorkflowNode('listing.product.activate').approvalPolicy,
    'one_active_member',
  );
  assert.equal(
    (await runtime.executeNext({ workerId: 'worker-activate' })).state,
    'succeeded',
  );
  assert.equal(executed, 1);
  assert.equal(requests.approvals.length, 1);
});

test('ambiguous execution and failed readback become outcome_unknown with no retry', async () => {
  const requests = new MemoryRequestService();
  let executed = 0;
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: {
      'listing.product.draft.create': {
        async execute() {
          executed += 1;
          throw new Error('socket closed after request body sent');
        },
      },
      'tap.link.generate': {
        async execute() {
          return {
            outcome: 'succeeded',
            result: { encrypted_result_ref: 'vault:tap:unconfirmed' },
          };
        },
        async readback() {
          return { confirmed: false };
        },
      },
    },
  });
  const draft = await requests.createRequest({
    request: requestFor('listing.product.draft.create'),
    actorId: ACTOR,
  });
  await requests.submitRequest({ requestId: draft.requestId });
  const unknown = await runtime.executeNext({ workerId: 'worker-unknown' });
  assert.equal(unknown.state, 'outcome_unknown');
  assert.equal(unknown.automaticRetry, false);
  assert.equal(await runtime.executeNext({ workerId: 'worker-unknown' }), null);
  assert.equal(executed, 1);

  const tap = await requests.createRequest({
    request: requestFor('tap.link.generate'),
    actorId: ACTOR,
  });
  await requests.submitRequest({ requestId: tap.requestId });
  const unconfirmed = await runtime.executeNext({
    workerId: 'worker-readback',
  });
  assert.equal(unconfirmed.state, 'outcome_unknown');
  assert.equal(unconfirmed.readbackConfirmed, false);
});

test('unsafe executor result cannot leak and is converted to outcome_unknown', async () => {
  const requests = new MemoryRequestService();
  let readbacks = 0;
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: {
      'listing.product.draft.create': {
        async execute() {
          return {
            outcome: 'succeeded',
            result: {
              access_token: 'must-not-enter-workflow-result',
            },
          };
        },
        async readback() {
          readbacks += 1;
          return { confirmed: true };
        },
      },
    },
  });
  const created = await requests.createRequest({
    request: requestFor('listing.product.draft.create', {
      payload: { marker: 'unsafe-result-case' },
    }),
    actorId: ACTOR,
  });
  await requests.submitRequest({ requestId: created.requestId });
  const result = await runtime.executeNext({ workerId: 'worker-unsafe' });
  assert.equal(result.state, 'outcome_unknown');
  assert.equal(readbacks, 1);
  assert.doesNotMatch(
    JSON.stringify(result),
    /must-not-enter-workflow-result|access_token/u,
  );
});
