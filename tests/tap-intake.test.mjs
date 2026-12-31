import assert from 'node:assert/strict';
import test from 'node:test';

import {
  prepareTapIntakeRequests,
} from '../workflow-platform/tap-intake.mjs';

const RUN = {
  workflowCode: 'tap_link_export',
  runId: '00000000-0000-4000-8000-000000000333',
  inputSha256: 'a'.repeat(64),
  resultSha256: 'b'.repeat(64),
  ruleVersion: 'legacy-tap-links-20261218',
  ok: false,
};

function document() {
  return {
    schema_version: 'external-workflow-result.v1',
    command: 'tap.plan',
    workflow_code: 'tap_link_export',
    external_writes: 0,
    execution_authority: 'none',
    candidates: [
      {
        state: 'factory_plan_candidate',
        plan: {
          shopCode: 'CNSGCBCPLLCV',
          region: 'SG',
          campaignId: '7373988288167036678',
          productId: '1730064726487763199',
          categoryAssetCipher: 'ROW_TEST_ASSET',
          creatorCommissionRate: 2000,
          sourceRowId: 'rec-one',
        },
      },
      {
        state: 'factory_plan_candidate',
        plan: {
          shopCode: 'CNMYUNKNOWN01',
          region: 'MY',
          campaignId: '7373988288167036678',
          productId: '1730064726487763200',
          categoryAssetCipher: 'ROW_TEST_ASSET',
          creatorCommissionRate: 2000,
          sourceRowId: 'rec-two',
        },
      },
    ],
    blocked: [],
  };
}

test('TAP intake filters candidates to authorized stores and preserves exact single-product plans', () => {
  const prepared = prepareTapIntakeRequests({
    workflowRun: RUN,
    resultDocument: document(),
    authorizedShopCodes: new Set(['CNSGCBCPLLCV']),
  });
  assert.equal(prepared.requestCount, 1);
  assert.equal(prepared.blockedCount, 1);
  assert.equal(prepared.requests[0].request.shop_code, 'CNSGCBCPLLCV');
  assert.equal(
    prepared.requests[0].plan.productId,
    '1730064726487763199',
  );
  assert.equal(prepared.blocked[0].reason, 'shop_not_authorized');
  assert.equal(prepared.externalWrites, 0);
  assert.equal(prepared.executionAuthority, 'none');
});

test('TAP intake rejects a plan from another workflow', () => {
  assert.throws(
    () => prepareTapIntakeRequests({
      workflowRun: { ...RUN, workflowCode: 'auto_listing' },
      resultDocument: document(),
      authorizedShopCodes: new Set(['CNSGCBCPLLCV']),
    }),
    /runtime result invalid/u,
  );
});
