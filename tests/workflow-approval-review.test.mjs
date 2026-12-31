import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  sha256Json,
} from '../workflow-platform/catalog.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';

const ACTOR = '00000000-0000-4000-8000-000000000001';
const REVIEWER = '00000000-0000-4000-8000-000000000002';
const REQUEST_ONE = '00000000-0000-4000-8000-000000000101';
const REQUEST_TWO = '00000000-0000-4000-8000-000000000102';
const REVISION_ONE = '00000000-0000-4000-8000-000000000201';
const REVIEW_ONE = '00000000-0000-4000-8000-000000000301';
const REVIEW_TWO = '00000000-0000-4000-8000-000000000302';
const NOW = '2026-12-31T09:00:00.000Z';

function workflowRequest({
  nodeCode = 'listing.product.activate',
  payload = { marker: 'v1' },
  idempotencySuffix = 'v1',
} = {}) {
  return {
    schema_version: 'workflow-request.v1',
    workflow_code: 'auto_listing',
    node_code: nodeCode,
    source: {
      kind: 'excel',
      source_ref: `approval-review:${idempotencySuffix}`,
      row_sha256: sha256Json({ nodeCode, idempotencySuffix }),
      mapping_version: 'approval-review-mapping-v1',
    },
    rule_version: 'approval-review-rule-v1',
    shop_code: 'CNSGCBCPLLCV',
    payload,
  };
}

function reviewPool() {
  const members = new Map([
    [ACTOR, {
      member_id: ACTOR,
      member_role: 'member',
      active: true,
    }],
    [REVIEWER, {
      member_id: REVIEWER,
      member_role: 'member',
      active: true,
    }],
  ]);
  const requests = new Map();
  const reviews = new Map();
  let currentActor = null;

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) {
      return { rows: [] };
    }
    if (text.startsWith("SELECT set_config('workflow.actor_id'")) {
      currentActor = parameters[0];
      return { rows: [] };
    }
    if (text.startsWith('SELECT member_id, member_role, active')) {
      const member = members.get(parameters[0]);
      return { rows: member ? [member] : [] };
    }
    if (text.startsWith(
      'SELECT request_id FROM workflow_platform.request WHERE idempotency_key',
    )) {
      const found = [...requests.values()].find(
        (row) => row.idempotency_key === parameters[0],
      );
      return { rows: found ? [{ request_id: found.request_id }] : [] };
    }
    if (text.startsWith(
      'SELECT state, error_code FROM workflow_platform.request WHERE request_id = $1 FOR SHARE',
    )) {
      const row = requests.get(parameters[0]);
      return {
        rows: row ? [{
          state: row.state,
          error_code: row.error_code,
        }] : [],
      };
    }
    if (text.startsWith(
      'SELECT predecessor_request_id, state FROM workflow_platform.request WHERE request_id = $1 FOR SHARE',
    )) {
      const row = requests.get(parameters[0]);
      return {
        rows: row ? [{
          predecessor_request_id: row.predecessor_request_id,
          state: row.state,
        }] : [],
      };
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
        created_at: parameters[18],
        updated_at: parameters[18],
        predecessor_request_id: parameters[19] ?? null,
        error_code: null,
        finished_at: null,
      };
      requests.set(row.request_id, row);
      return { rows: [] };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.approval_review SET replacement_request_id = $2',
    )) {
      const review = reviews.get(parameters[0]);
      if (!review || review.replacement_request_id !== null) {
        return { rows: [], rowCount: 0 };
      }
      review.replacement_request_id = parameters[1];
      return {
        rows: [{ review_id: review.review_id }],
        rowCount: 1,
      };
    }
    if (text.startsWith(
      'SELECT state, approval_policy, plan_sha256 FROM workflow_platform.request WHERE request_id = $1 FOR UPDATE',
    )) {
      const row = requests.get(parameters[0]);
      return {
        rows: row ? [{
          state: row.state,
          approval_policy: row.approval_policy,
          plan_sha256: row.plan_sha256,
        }] : [],
      };
    }
    if (text.startsWith('INSERT INTO workflow_platform.approval_review')) {
      const review = {
        review_id: parameters[0],
        request_id: parameters[1],
        plan_sha256: parameters[2],
        decision: parameters[3],
        reviewer_id: parameters[4],
        comment: parameters[5],
        requested_changes: JSON.parse(parameters[6]),
        replacement_request_id: parameters[7],
        created_at: parameters[8],
      };
      reviews.set(review.request_id, review);
      return { rows: [] };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.request SET state = 'blocked'",
    )) {
      const row = requests.get(parameters[0]);
      row.state = 'blocked';
      row.error_code = parameters[1];
      row.finished_at = parameters[2];
      row.updated_at = parameters[2];
      return { rows: [] };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.request SET state = $2, updated_at = $3',
    )) {
      const row = requests.get(parameters[0]);
      row.state = parameters[1];
      row.updated_at = parameters[2];
      return { rows: [] };
    }
    throw new Error(`Unexpected approval review query: ${text}`);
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
    reviews,
    currentActor() {
      return currentActor;
    },
  };
}

function serviceFor(fake, ids = []) {
  let index = 0;
  return new WorkflowRequestService({
    pool: fake.pool,
    id: () => ids[index++] ?? crypto.randomUUID(),
    clock: () => new Date(NOW),
  });
}

async function awaitingRequest(fake, requestId, ids = []) {
  const service = serviceFor(fake, ids);
  await service.createRequest({
    request: workflowRequest(),
    actorId: ACTOR,
    plan: {
      productId: '123',
      shopCode: 'CNSGCBCPLLCV',
    },
  });
  await service.submitRequest({ requestId, actorId: ACTOR });
  return service;
}

test('changes requested records reviewer requirements and blocks the original plan', async () => {
  const fake = reviewPool();
  const service = await awaitingRequest(fake, REQUEST_ONE, [
    REQUEST_ONE,
    REVIEW_ONE,
  ]);
  const result = await service.requestChanges({
    requestId: REQUEST_ONE,
    reviewerId: REVIEWER,
    comment: '请把预算调低后再提交',
    requestedChanges: {
      budget: { from: 50, to: 30 },
    },
  });

  assert.equal(result.state, 'blocked');
  assert.equal(result.errorCode, 'WORKFLOW_CHANGES_REQUESTED');
  assert.equal(result.reviewId, REVIEW_ONE);
  assert.equal(fake.currentActor(), REVIEWER);
  assert.equal(fake.requests.get(REQUEST_ONE).state, 'blocked');
  assert.equal(
    fake.requests.get(REQUEST_ONE).error_code,
    'WORKFLOW_CHANGES_REQUESTED',
  );
  assert.equal(
    new Date(fake.requests.get(REQUEST_ONE).finished_at).toISOString(),
    NOW,
  );
  const review = fake.reviews.get(REQUEST_ONE);
  assert.equal(review.decision, 'changes_requested');
  assert.equal(review.comment, '请把预算调低后再提交');
  assert.deepEqual(review.requested_changes, {
    budget: { from: 50, to: 30 },
  });
  assert.equal(review.reviewer_id, REVIEWER);
});

test('rejected approval is terminal and immutable as a new review decision', async () => {
  const fake = reviewPool();
  const service = await awaitingRequest(fake, REQUEST_TWO, [REQUEST_TWO]);
  const result = await service.rejectRequest({
    requestId: REQUEST_TWO,
    reviewerId: REVIEWER,
    comment: '计划与当前投放目标不一致',
    requestedChanges: {},
  });
  assert.equal(result.decision, 'rejected');
  assert.equal(result.errorCode, 'WORKFLOW_APPROVAL_REJECTED');
  assert.equal(fake.requests.get(REQUEST_TWO).state, 'blocked');
  assert.equal(fake.reviews.get(REQUEST_TWO).decision, 'rejected');
  await assert.rejects(
    () => service.approveAndQueue({
      requestId: REQUEST_TWO,
      approverId: REVIEWER,
    }),
    /not awaiting one-person approval/u,
  );
});

test('revision request links predecessor and fills review replacement reference', async () => {
  const fake = reviewPool();
  const ids = [REQUEST_ONE, REVIEW_ONE, REVISION_ONE];
  const service = await awaitingRequest(fake, REQUEST_ONE, ids);
  await service.requestChanges({
    requestId: REQUEST_ONE,
    reviewerId: REVIEWER,
    comment: '增加标题描述后重新审批',
    requestedChanges: {
      title: { from: '旧标题', to: '新标题' },
    },
  });
  const revision = await service.createRequest({
    request: workflowRequest({
      payload: { marker: 'v2', title: '新标题' },
      idempotencySuffix: 'v2',
    }),
    actorId: ACTOR,
    plan: {
      productId: '123',
      shopCode: 'CNSGCBCPLLCV',
      title: '新标题',
    },
    predecessorRequestId: REQUEST_ONE,
  });

  assert.equal(revision.requestId, REVISION_ONE);
  assert.equal(revision.duplicate, false);
  assert.equal(
    fake.requests.get(REVISION_ONE).predecessor_request_id,
    REQUEST_ONE,
  );
  assert.equal(
    fake.reviews.get(REQUEST_ONE).replacement_request_id,
    REVISION_ONE,
  );
  assert.equal(fake.requests.get(REQUEST_ONE).state, 'blocked');
  assert.equal(fake.requests.get(REVISION_ONE).state, 'draft');
});

test('requested changes reject credential fields before persistence', async () => {
  const fake = reviewPool();
  const service = await awaitingRequest(fake, REQUEST_ONE, [REQUEST_ONE]);
  await assert.rejects(
    () => service.requestChanges({
      requestId: REQUEST_ONE,
      reviewerId: REVIEWER,
      comment: '修改参数',
      requestedChanges: {
        access_token: 'must-not-enter-review',
      },
    }),
    /credential field forbidden/u,
  );
  assert.equal(fake.requests.get(REQUEST_ONE).state, 'awaiting_approval');
  assert.equal(fake.reviews.size, 0);
});

test('a predecessor must be blocked by requested changes', async () => {
  const fake = reviewPool();
  const service = await awaitingRequest(fake, REQUEST_ONE, [
    REQUEST_ONE,
    REVISION_ONE,
  ]);
  await assert.rejects(
    () => service.createRequest({
      request: workflowRequest({
        idempotencySuffix: 'premature-revision',
      }),
      actorId: ACTOR,
      plan: {
        productId: '123',
        shopCode: 'CNSGCBCPLLCV',
      },
      predecessorRequestId: REQUEST_ONE,
    }),
    /blocked by requested changes/u,
  );
  assert.equal(fake.requests.has(REVISION_ONE), false);
});
