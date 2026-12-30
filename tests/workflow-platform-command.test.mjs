import assert from 'node:assert/strict';
import test from 'node:test';

import { main } from '../scripts/workflow-platform.mjs';

function sink() {
  let value = '';
  return {
    output: {
      write(chunk) {
        value += String(chunk);
      },
    },
    json() {
      return JSON.parse(value.trim());
    },
  };
}

function jsonFs(responses) {
  return {
    statSync() {
      return {
        isFile() {
          return true;
        },
        size: 200,
      };
    },
    readFileSync(file) {
      return JSON.stringify(responses[file]);
    },
  };
}

test('workflow command exposes fixed request lifecycle without execution authority', async () => {
  const calls = [];
  const service = {
    async createRequest(input) {
      calls.push(['create', input]);
      return {
        requestId: '00000000-0000-4000-8000-000000000100',
        duplicate: false,
        state: 'draft',
        approvalPolicy: 'none',
        externalWrites: 0,
      };
    },
    async submitRequest(input) {
      calls.push(['submit', input]);
      return {
        requestId: input.requestId,
        state: 'queued',
        approvalRequired: false,
        externalWrites: 0,
      };
    },
    async approveAndQueue(input) {
      calls.push(['approve', input]);
      return {
        requestId: input.requestId,
        state: 'queued',
        approvedBy: input.approverId,
        planSha256: 'a'.repeat(64),
        externalWrites: 0,
      };
    },
    async getRequest() {
      return null;
    },
    async listRequests() {
      return [{
        request_id: '00000000-0000-4000-8000-000000000100',
        workflow_code: 'internal_command',
        node_code: 'internal.daily-brief.read',
        risk_kind: 'internal',
        approval_policy: 'none',
        source_kind: 'internal_command',
        source_ref: 'command:daily',
        rule_version: 'rule-v1',
        mapping_version: 'map-v1',
        plan_sha256: null,
        state: 'succeeded',
        requested_by: '00000000-0000-4000-8000-000000000001',
        approved_by: null,
        error_code: null,
        created_at: '2026-12-30T09:00:00.000Z',
        updated_at: '2026-12-30T09:01:00.000Z',
        finished_at: '2026-12-30T09:01:00.000Z',
        payload: { access_token: 'must-not-be-printed' },
        result: { raw: 'must-not-be-printed' },
      }];
    },
  };
  let closed = 0;
  const factory = () => service;
  const close = async () => {
    closed += 1;
  };

  const listed = sink();
  assert.equal(await main(['status', '--limit=10'], {
    output: listed.output,
    serviceFactory: factory,
    close,
  }), 0);
  const listJson = listed.json();
  assert.equal(listJson.ok, true);
  assert.equal(listJson.externalWrites, 0);
  assert.doesNotMatch(JSON.stringify(listJson), /must-not-be-printed|payload|result/u);

  const files = {
    'D:\\tmp\\request.json': {
      schema_version: 'workflow-request.v1',
    },
  };
  const created = sink();
  assert.equal(await main([
    'create',
    '--request-file=D:\\tmp\\request.json',
    '--actor-id=00000000-0000-4000-8000-000000000001',
  ], {
    output: created.output,
    serviceFactory: factory,
    close,
    fsImpl: jsonFs(files),
  }), 0);
  assert.equal(created.json().state, 'draft');
  assert.deepEqual(calls[0], ['create', {
    request: files['D:\\tmp\\request.json'],
    actorId: '00000000-0000-4000-8000-000000000001',
    plan: null,
  }]);

  const submitted = sink();
  await main([
    'submit',
    '--request-id=00000000-0000-4000-8000-000000000100',
    '--actor-id=00000000-0000-4000-8000-000000000001',
  ], {
    output: submitted.output,
    serviceFactory: factory,
    close,
  });
  assert.equal(submitted.json().state, 'queued');

  const approved = sink();
  await main([
    'approve',
    '--request-id=00000000-0000-4000-8000-000000000100',
    '--approver-id=00000000-0000-4000-8000-000000000001',
  ], {
    output: approved.output,
    serviceFactory: factory,
    close,
  });
  assert.equal(approved.json().approvedBy, '00000000-0000-4000-8000-000000000001');
  assert.equal(calls.length, 3);
  assert.equal(closed, 4);

  const sku = sink();
  assert.equal(await main(['sku-status'], {
    output: sku.output,
    serviceFactory() {
      throw new Error('request service must not be created for sku-status');
    },
    skuRegistryFactory() {
      return {
        async status() {
          return {
            states: {
              observed_conflict: {
                identities: 268,
                observedOwners: 1420,
              },
            },
            globalReuseAllowed: false,
          };
        },
      };
    },
    close,
  }), 0);
  assert.equal(sku.json().states.observed_conflict.identities, 268);
  assert.equal(sku.json().globalReuseAllowed, false);
  assert.equal(closed, 5);

  const optimizationReview = sink();
  assert.equal(await main(['optimization-review-status'], {
    output: optimizationReview.output,
    serviceFactory() {
      throw new Error('request service must not be created for review status');
    },
    optimizationReviewFactory() {
      return {
        async status() {
          return {
            states: { pending: 2, published: 1 },
            externalWrites: 0,
          };
        },
      };
    },
    close,
  }), 0);
  assert.equal(optimizationReview.json().states.pending, 2);
  assert.equal(optimizationReview.json().externalWrites, 0);
  assert.equal(closed, 6);
});

test('workflow command rejects execution and unknown options', async () => {
  const fake = sink();
  let closed = 0;
  await assert.rejects(
    () => main(['execute'], {
      output: fake.output,
      serviceFactory() {
        throw new Error('service must not be created');
      },
      close: async () => {
        closed += 1;
      },
    }),
    /status\|create\|submit\|approve\|sku-status\|optimization-review-status/u,
  );
  assert.equal(closed, 0);
  await assert.rejects(
    () => main(['status', '--arbitrary-command=calc'], {
      output: fake.output,
      serviceFactory: () => ({
        async listRequests() {
          return [];
        },
      }),
      close: async () => {
        closed += 1;
      },
    }),
    /option unsupported/u,
  );
  assert.equal(closed, 1);
});
