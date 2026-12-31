import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TAP_PROMOTION_LINK_TOOL,
  TapAffiliateResponseVerifier,
} from '../tool-factory/tap-affiliate-adapter.mjs';
import { sha256Json } from '../workflow-platform/catalog.mjs';
import {
  FixedTapLinkExecutor,
  createFixedTapExecutors,
} from '../workflow-platform/fixed-tap-executor.mjs';

const PLAN = Object.freeze({
  shopCode: 'CNSGCBCPLLCV',
  campaignId: '7373988288167036678',
  productId: '1730064726487763199',
  region: 'SG',
  categoryAssetCipher: 'ROW_TEST_CATEGORY_ASSET',
  creatorCommissionRate: 2000,
  sourceRowId: 'rec-tap-one',
});
const LINK =
  'https://affiliate.tiktok.com/api/v1/share/AIxvOHlaJoKO';

function claim(overrides = {}) {
  return {
    requestId: '00000000-0000-4000-8000-000000000901',
    nodeCode: 'tap.link.generate',
    sourceKind: 'feishu_bitable',
    plan: PLAN,
    planSha256: sha256Json(PLAN),
    ...overrides,
  };
}

test('fixed TAP executor sends exact plan, encrypts response and stores no link in request result', async () => {
  const calls = [];
  const saveCalls = [];
  const sql = [];
  const client = {
    async query(statement) {
      sql.push(statement);
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const responseBytes = Buffer.from(JSON.stringify({
    code: 0,
    data: { product_promotion_link: LINK },
  }));
  const executor = new FixedTapLinkExecutor({
    sender: {
      async send(input) {
        calls.push(input);
        return {
          kind: 'accepted',
          errorCode: null,
          httpStatus: 200,
          apiCode: 0,
          responseBytes,
        };
      },
    },
    verifier: new TapAffiliateResponseVerifier(),
    encryptedStore: {
      async save(transaction, input) {
        assert.equal(transaction, client);
        saveCalls.push(input);
        return {
          payloadId: '9001',
          payloadSha256: 'a'.repeat(64),
        };
      },
    },
    pool: {
      async connect() {
        return client;
      },
    },
    clock: () => new Date('2026-12-31T06:10:00.000Z'),
  });
  const request = claim();
  const execution = await executor.execute(request);
  assert.equal(execution.outcome, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, TAP_PROMOTION_LINK_TOOL);
  assert.deepEqual(calls[0].plan, PLAN);
  assert.equal(JSON.stringify(execution.result).includes(LINK), false);
  assert.equal(execution.result.product_id, PLAN.productId);
  assert.equal(execution.delivery.targetRecordId, PLAN.sourceRowId);

  const verified = await executor.readback({
    request,
    execution,
  });
  assert.equal(verified.confirmed, true);
  assert.equal(sql[0], 'BEGIN');
  assert.equal(sql[1], 'COMMIT');
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].sourceDomain, 'tool_response');
  assert.equal(saveCalls[0].sourceAccountRef, `tap:${PLAN.shopCode}`);
  assert.equal(saveCalls[0].sourceRef, request.requestId);
  assert.equal(Buffer.compare(saveCalls[0].bytes, responseBytes), 0);
  assert.equal(execution.result.encrypted_result_ref, '9001');
  assert.equal(execution.result.link_result, 'encrypted');
});

test('fixed TAP executor blocks before send when encrypted output is unavailable', async () => {
  let calls = 0;
  const executor = createFixedTapExecutors({
    sender: {
      async send() {
        calls += 1;
        return { kind: 'accepted' };
      },
    },
    verifier: new TapAffiliateResponseVerifier(),
  })['tap.link.generate'];
  const result = await executor.execute(claim());
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.errorCode, 'TAP_ENCRYPTED_OUTPUT_NOT_CONFIGURED');
  assert.equal(calls, 0);
});

test('fixed TAP executor rejects tampered plans and keeps uncertain results unretried', async () => {
  let calls = 0;
  const executor = new FixedTapLinkExecutor({
    sender: {
      async send() {
        calls += 1;
        return {
          kind: 'unknown',
          errorCode: 'HTTP_503_OUTCOME_UNCERTAIN',
          responseBytes: Buffer.from('{"code":36009003}'),
        };
      },
    },
    verifier: new TapAffiliateResponseVerifier(),
    encryptedStore: { async save() { throw new Error('not used'); } },
    pool: { async connect() { throw new Error('not used'); } },
  });
  const tampered = await executor.execute(claim({
    plan: { ...PLAN, creatorCommissionRate: 9000 },
  }));
  assert.equal(tampered.outcome, 'blocked');
  assert.equal(tampered.errorCode, 'TAP_LINK_PLAN_NOT_FROZEN');
  assert.equal(calls, 0);

  const unknown = await executor.execute(claim());
  assert.equal(unknown.outcome, 'outcome_unknown');
  assert.equal(unknown.errorCode, 'HTTP_503_OUTCOME_UNCERTAIN');
  assert.equal(calls, 1);
});
