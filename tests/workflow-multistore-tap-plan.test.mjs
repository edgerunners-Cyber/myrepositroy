import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  runExternalWorkflow,
} from '../tool-factory/external-workflow-runtime.mjs';
import {
  excelPlanningResultToRequests,
} from '../workflow-platform/intake-adapters.mjs';

const LEGACY_TAP_ROOT = path.resolve(
  '..',
  'tiktok-shop-workflow-imports',
  'TAP佣金链接-迁移包-20261218',
  'TAP佣金链接-迁移包-20261218',
);

test('TAP planning keeps every store row independent and never guesses missing campaigns', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-multistore-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'tap-rows.json');
  fs.writeFileSync(source, JSON.stringify([
    {
      product_id: '1729384000000000001',
      shop_code: 'CNSGCBCPLLCV',
      record_id: 'rec-sg-one',
    },
    {
      product_id: '1729384000000000001',
      shop_code: 'CNSGCBJMLLT8',
      record_id: 'rec-sg-two',
    },
    {
      product_id: '1729384000000000002',
      shop_code: 'CNMYCBCPLLCT',
      record_id: 'rec-my-one',
    },
  ]));
  const runtime = await runExternalWorkflow('tap.plan', {
    sourceFile: source,
    options: {
      creator_commission_rate: 800,
    },
    workflowPackageRoot: LEGACY_TAP_ROOT,
    runtimeRoot: path.join(root, 'runs'),
  });
  const document = JSON.parse(fs.readFileSync(runtime.resultPath, 'utf8'));
  assert.equal(runtime.ok, false);
  assert.equal(document.external_writes, 0);
  assert.equal(document.summary.products, 3);
  assert.equal(document.summary.plan_candidates, 2);
  assert.equal(document.summary.blocked, 1);
  assert.deepEqual(
    document.candidates.map((candidate) => ({
      shopCode: candidate.plan.shopCode,
      region: candidate.plan.region,
      sourceRowId: candidate.plan.sourceRowId,
    })),
    [
      {
        shopCode: 'CNSGCBCPLLCV',
        region: 'SG',
        sourceRowId: 'rec-sg-one',
      },
      {
        shopCode: 'CNSGCBJMLLT8',
        region: 'SG',
        sourceRowId: 'rec-sg-two',
      },
    ],
  );
  assert.deepEqual(document.blocked, [{
    product_id: '1729384000000000002',
    record_id: 'rec-my-one',
    shop_code: 'CNMYCBCPLLCT',
    reason: 'campaign_membership_requires_exact_mapping',
  }]);

  const intake = excelPlanningResultToRequests({
    workflowCode: 'tap_link_export',
    runtimeResult: {
      runId: runtime.runId,
      inputSha256: runtime.inputSha256,
    },
    resultDocument: document,
    ruleVersion: runtime.ruleVersion,
  });
  assert.equal(intake.requests.length, 2);
  assert.deepEqual(
    intake.requests.map(({ request, plan }) => ({
      shopCode: request.shop_code,
      planShopCode: plan.shopCode,
    })),
    [
      { shopCode: 'CNSGCBCPLLCV', planShopCode: 'CNSGCBCPLLCV' },
      { shopCode: 'CNSGCBJMLLT8', planShopCode: 'CNSGCBJMLLT8' },
    ],
  );
  assert.equal(intake.blocked.length, 1);
  assert.equal(
    intake.blocked[0].reason,
    'campaign_membership_requires_exact_mapping',
  );
});
