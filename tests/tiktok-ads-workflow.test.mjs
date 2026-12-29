import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAdminInvocation,
  createMockTikTokAdsAdminClient,
  normalizeGmvMaxRequestId,
} from '../lib/tiktok-ads-admin-client.mjs';
import { assertReadOnlyTool } from '../lib/tiktok-ads-mcp-client.mjs';
import {
  SG_ADS_BINDING,
  createApprovalRecord,
  createCashEvidence,
  createWeeklyReport,
  createDailyReport,
  createMonitorSnapshot,
  createPlanDraft,
  deriveOfficialMonitorObservations,
  evaluateAdGuardrails,
  executeApprovedPlan,
  parseOfficialUsdToMinor,
  sha256Canonical,
  validateApproval,
  validatePlan,
  validateWeeklyReport,
  verifyCreativeBoostReadback,
  verifyMaxDeliveryReadback,
  verifyCampaignReadback,
} from '../lib/tiktok-ads-workflow.mjs';
import {
  InMemoryAdsWorkflowRepository,
  findCampaignId,
} from '../lib/tiktok-ads-workflow-store.mjs';
import { runTikTokAdsWorkflowCli } from '../scripts/tiktok-ads-workflow.mjs';

const approvedAt = '2026-12-24T00:00:00.000Z';
const now = new Date('2026-12-24T00:05:00.000Z');
const expiresAt = '2026-12-25T00:00:00.000Z';
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function createInput(overrides = {}) {
  return {
    plan_id: 'plan-test-001',
    created_at: '2026-12-23T23:50:00.000Z',
    created_by: 'workflow-test',
    operation: 'gmv_max_create',
    request_id: '8811223344556677',
    cash_cap_minor: 5000,
    planned_days: 5,
    parameters: {
      store_id: SG_ADS_BINDING.store_id,
      store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
      shopping_ads_type: 'PRODUCT',
      optimization_goal: 'VALUE',
      deep_bid_type: 'VO_MIN_ROAS',
      budget: 10,
      schedule_type: 'SCHEDULE_START_END',
      schedule_start_time: '2026-12-25 00:00:00',
      schedule_end_time: '2026-12-30 00:00:00',
      campaign_name: 'SG-USD50-WORKFLOW-TEST',
      roas_bid: 2.2,
      auto_budget: { auto_budget_enabled: false },
      promotion_days: { is_enabled: false },
      product_specific_type: 'CUSTOMIZED_PRODUCTS',
      product_video_specific_type: 'AUTO_SELECTION',
      item_group_ids: ['product-group-test'],
    },
    ...overrides,
  };
}

function createPlan(overrides = {}) {
  return createPlanDraft(createInput(overrides));
}

function createApproval(plan, overrides = {}) {
  return createApprovalRecord(plan, {
    approval_id: 'approval-test-001',
    approved_by: 'test-owner',
    approved_at: approvedAt,
    expires_at: expiresAt,
    approved_cap_minor: 5000,
    ...overrides,
  });
}

function actualReadback(plan, overrides = {}) {
  const common = {
    campaign_id: 'campaign-test-001',
    advertiser_id: plan.advertiser_id,
    store_id: plan.store_id,
    store_authorized_bc_id: plan.store_authorized_bc_id,
    campaign_name: plan.parameters.campaign_name,
    budget: plan.parameters.budget,
    roas_bid: plan.parameters.roas_bid,
    operation_status: plan.expected_operation_status,
    auto_budget: { auto_budget_enabled: false },
    promotion_days: { is_enabled: false },
    ...overrides,
  };
  return common;
}

async function persisted(plan, approval) {
  const repository = new InMemoryAdsWorkflowRepository({
    idFactory: () => 'execution-test-001',
  });
  await repository.savePlan(plan);
  await repository.saveApproval(approval);
  return repository;
}

test('create plan uses only approved SG binding and an explicit plan cap', () => {
  const plan = createPlan();
  const checked = validatePlan(plan);
  assert.equal(plan.currency, 'USD');
  assert.equal(plan.cash_cap_minor, 5000);
  assert.equal(plan.advertiser_id, '7528350747533623314');
  assert.equal(checked.invocation.toolName, 'campaign_gmv_max_create');
  assert.equal(checked.invocation.parameters.auto_budget.auto_budget_enabled, false);
});

test('each plan locks its own positive USD cash cap and approval must cover it', () => {
  const plan = createPlan({ cash_cap_minor: 8000 });
  assert.equal(plan.cash_cap_minor, 8000);
  assert.equal(
    createApproval(plan, { approved_cap_minor: 8000 }).approved_cap_minor,
    8000,
  );
  assert.equal(
    createApproval(plan, { approved_cap_minor: 9000 }).approved_cap_minor,
    9000,
  );
  assert.throws(
    () => createApproval(plan, { approved_cap_minor: 7999 }),
    /covers the plan cash cap/,
  );

  const input = createInput();
  delete input.cash_cap_minor;
  assert.throws(
    () => createPlanDraft(input),
    /cash_cap_minor must be a positive safe integer/,
  );
});

test('legacy SGD and S$50 never pass the new workflow', () => {
  const sgd = structuredClone(createPlan());
  sgd.currency = 'SGD';
  assert.throws(() => validatePlan(sgd), /must be USD|SGD/);

  assert.throws(
    () =>
      createPlan({
        parameters: {
          ...createInput().parameters,
          currency: 'S$50',
        },
      }),
    /must be USD|unsupported fields/,
  );
});

test('daily budget multiplied by planned days cannot exceed the plan cap', () => {
  assert.throws(
    () =>
      createPlan({
        planned_days: 6,
        parameters: { ...createInput().parameters, budget: 10 },
      }),
    /exceeds the plan cash cap/,
  );
});

test('automatic budget and promotion days must be explicitly disabled', () => {
  const autoBudget = createInput();
  autoBudget.parameters.auto_budget = { auto_budget_enabled: true };
  assert.throws(() => createPlan(autoBudget), /auto_budget_enabled must be false/);

  const promotion = createInput();
  promotion.parameters.promotion_days = { is_enabled: true };
  assert.throws(() => createPlan(promotion), /promotion_days.is_enabled must be false/);
});

test('wrong account, shop, store and BC are rejected', () => {
  const base = createPlan();
  for (const field of [
    'advertiser_id',
    'shop_id',
    'store_id',
    'store_authorized_bc_id',
  ]) {
    const changed = structuredClone(base);
    changed[field] = '999999';
    assert.throws(() => validatePlan(changed), new RegExp(field));
  }
});

test('approval binds exact plan hash, account and expiry', () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  assert.equal(validateApproval(plan, approval, now).valid, true);

  const changedPlan = structuredClone(plan);
  changedPlan.parameters.budget = 9;
  assert.throws(
    () => validateApproval(changedPlan, approval, now),
    /exact plan SHA-256/,
  );

  assert.throws(
    () => validateApproval(plan, approval, new Date(expiresAt)),
    /expired/,
  );

  const altered = structuredClone(approval);
  altered.approved_currency = 'SGD';
  assert.throws(
    () => validateApproval(plan, altered, now),
    /SHA-256|USD|SGD/,
  );
});

test('blocked admin client cannot execute and native or DELETE bypass is rejected', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  await assert.rejects(
    executeApprovedPlan({
      plan,
      approval,
      adminClient: Object.freeze({ mode: 'blocked' }),
      repository: new InMemoryAdsWorkflowRepository(),
      now,
    }),
    /writes are blocked/,
  );

  assert.throws(
    () =>
      buildAdminInvocation({
        ...plan,
        operation: 'smart_plus_campaign_create',
      }),
    /Unsupported GMV Max admin operation/,
  );

  const client = createMockTikTokAdsAdminClient(async () => ({}));
  await assert.rejects(
    client.execute(
      {
        operation: 'gmv_max_stop',
        toolName: 'campaign_gmv_max_status_update',
        parameters: {
          advertiser_id: plan.advertiser_id,
          campaign_id: 'campaign-test-001',
          operation_status: 'DELETE',
        },
      },
      {},
    ),
    /must send exactly DISABLE/,
  );
  await assert.rejects(
    client.execute(
      {
        operation: 'tool_execute',
        toolName: 'tool_execute',
        parameters: {},
      },
      {},
    ),
    /not allowlisted/,
  );
});

test('approved plan executes once, records response, verifies readback, and is idempotent', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  let calls = 0;
  const adminClient = createMockTikTokAdsAdminClient(async (invocation) => {
    calls += 1;
    assert.equal(invocation.toolName, 'campaign_gmv_max_create');
    return {
      code: 0,
      data: { campaign_id: 'campaign-test-001' },
    };
  });

  const first = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    readback: async () => actualReadback(plan),
    now,
  });
  assert.equal(first.state, 'verified');
  assert.equal(first.resent, false);

  const second = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    readback: async () => actualReadback(plan),
    now,
  });
  assert.equal(second.shouldDispatch, false);
  assert.equal(second.execution.state, 'verified');
  assert.equal(calls, 1);
  assert.equal(repository.executions.size, 1);
});

test('restart after dispatching claim only returns existing ledger and never resends', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const checked = validateApproval(plan, approval, now);
  const repository = await persisted(plan, approval);
  const claim = await repository.claimDispatch(
    plan,
    approval,
    checked.invocation_sha256,
    now,
  );
  assert.equal(claim.shouldDispatch, true);
  assert.equal(claim.execution.state, 'dispatching');

  let calls = 0;
  const adminClient = createMockTikTokAdsAdminClient(async () => {
    calls += 1;
    return {};
  });
  const result = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    now,
  });
  assert.equal(result.shouldDispatch, false);
  assert.equal(result.execution.state, 'dispatching');
  assert.equal(calls, 0);
});

test('timeout becomes unknown and a later invocation never auto-retries', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  let calls = 0;
  const adminClient = createMockTikTokAdsAdminClient(async () => {
    calls += 1;
    const error = new Error('transport timed out after dispatch');
    error.code = 'ETIMEDOUT';
    throw error;
  });

  const first = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    now,
  });
  assert.equal(first.state, 'unknown');
  assert.equal(first.resent, false);
  assert.equal(first.error.code, 'ETIMEDOUT');

  const second = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    now,
  });
  assert.equal(second.shouldDispatch, false);
  assert.equal(calls, 1);
});

test('timeout automatically reconciles by readback without resending', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  let calls = 0;
  let readbacks = 0;
  const adminClient = createMockTikTokAdsAdminClient(async () => {
    calls += 1;
    throw new Error('response lost after request reached official endpoint');
  });
  const result = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    readback: async ({ recovery }) => {
      readbacks += 1;
      assert.equal(recovery, true);
      return actualReadback(plan);
    },
    now,
  });
  assert.equal(result.state, 'verified');
  assert.equal(result.resent, false);
  assert.equal(result.recovered_from_uncertain_dispatch, true);
  assert.equal(calls, 1);
  assert.equal(readbacks, 1);
});

test('readback failure stays pending and readback mismatch stays unknown without resend', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  const resendNumbers = [];
  const adminClient = createMockTikTokAdsAdminClient(async (invocation) => {
    resendNumbers.push(invocation.parameters.request_id);
    return { data: { campaign_id: 'campaign-test-001' } };
  });

  const pending = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    readback: async () => {
      throw new Error('official readback unavailable');
    },
    now,
  });
  assert.equal(pending.state, 'readback_pending');
  assert.equal(pending.resent, false);

  const repeat = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    now,
  });
  assert.equal(repeat.shouldDispatch, false);
  assert.equal(repeat.execution.state, 'readback_pending');
  assert.deepEqual(resendNumbers, [plan.request_id]);
});

test('readback compares account, shop, budget, ROAS and state', () => {
  const plan = createPlan();
  for (const [field, value, pattern] of [
    ['advertiser_id', '999', /advertiser_id/],
    ['store_id', '999', /store_id/],
    ['store_authorized_bc_id', '999', /store_authorized_bc_id/],
    ['budget', 11, /budget/],
    ['roas_bid', 3, /roas_bid/],
    ['operation_status', 'STATUS_DISABLE', /operation_status/],
  ]) {
    assert.throws(
      () => verifyCampaignReadback(plan, actualReadback(plan, { [field]: value })),
      pattern,
    );
  }
  assert.equal(verifyCampaignReadback(plan, actualReadback(plan)).verified, true);
});

test('stop maps only DISABLE and requires disabled readback', () => {
  const plan = createPlan({
    plan_id: 'plan-stop-001',
    operation: 'gmv_max_stop',
    request_id: '8811223344556678',
    target_campaign_id: 'campaign-test-001',
    parameters: {},
  });
  const invocation = buildAdminInvocation(plan);
  assert.equal(invocation.toolName, 'campaign_gmv_max_status_update');
  assert.equal(invocation.parameters.operation_status, 'DISABLE');
  assert.equal(
    verifyCampaignReadback(
      plan,
      actualReadback(plan, {
        operation_status: 'STATUS_DISABLE',
      }),
    ).verified,
    true,
  );
  assert.throws(
    () =>
      verifyCampaignReadback(
        plan,
        actualReadback(plan, {
          operation_status: 'STATUS_DELIVERY_OK',
        }),
      ),
    /operation_status/,
  );
});

test('request IDs are decimal signed-64-bit strings and response IDs are recoverable', () => {
  assert.equal(normalizeGmvMaxRequestId('123456789'), '123456789');
  assert.throws(() => normalizeGmvMaxRequestId('0012'), /base-10/);
  assert.throws(() => normalizeGmvMaxRequestId('9223372036854775808'), /64-bit/);
  assert.throws(() => normalizeGmvMaxRequestId('6f2a2e0c-1200-4c37-a543-1f3b14bfb4da'), /base-10/);
  assert.equal(
    findCampaignId({
      content: [{ type: 'text', text: '{"data":{"campaign_id":"7350001"}}' }],
    }),
    '7350001',
  );
});

test('monitor snapshots are read-only and hash the original response', async () => {
  const rawResponse = { data: { list: [{ spend: '12.30' }] } };
  const snapshot = createMonitorSnapshot({
    runId: 'monitor-test-001',
    toolName: 'gmv_max_report_get',
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    rawResponse,
    metrics: { spend_minor: 1230 },
    sourceKind: 'test',
    capturedAt: now.toISOString(),
  });
  assert.equal(snapshot.raw_response_sha256, sha256Canonical(rawResponse));
  assert.equal(snapshot.currency, 'USD');
  assert.throws(
    () =>
      createMonitorSnapshot({
        ...snapshot,
        toolName: 'campaign_gmv_max_status_update',
        rawResponse,
      }),
    /read-only allowlist/,
  );
  assert.throws(
    () =>
      createMonitorSnapshot({
        runId: 'monitor-test-002',
        toolName: 'gmv_max_report_get',
        campaignId: 'campaign-test-001',
        businessDate: '2026-12-24',
        currency: 'SGD',
        rawResponse,
      }),
    /must be USD/,
  );
});

test('all official GMV Max read tools are exposed through the read-only allowlist', () => {
  const toolNames = [
    'campaign_gmv_max_info_get',
    'campaign_gmv_max_session_get',
    'campaign_gmv_max_session_list_get',
    'gmv_max_bid_recommend_get',
    'gmv_max_campaign_get',
    'gmv_max_creation_custom_anchor_video_list_get',
    'gmv_max_creation_shop_video_video_anchors',
    'gmv_max_exclusive_authorization_get',
    'gmv_max_identity_get',
    'gmv_max_occupied_custom_shop_ads_list_check',
    'gmv_max_report_get',
    'gmv_max_store_list_get',
    'gmv_max_store_shop_ad_usage_check_check',
    'gmv_max_video_get',
  ];
  for (const toolName of toolNames) {
    assert.doesNotThrow(() => assertReadOnlyTool(toolName));
  }
});

test('official GMV Max report metrics are normalized without claiming cash spend', () => {
  assert.equal(parseOfficialUsdToMinor('49.99'), 4999);
  assert.equal(parseOfficialUsdToMinor('0.00'), 0);
  assert.equal(parseOfficialUsdToMinor('50'), 5000);
  assert.equal(parseOfficialUsdToMinor('1.234'), null);
  assert.equal(parseOfficialUsdToMinor(49.99), null);

  const observations = deriveOfficialMonitorObservations({
    toolName: 'gmv_max_report_get',
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    payload: {
      code: 0,
      data: {
        list: [
          {
            dimensions: {
              campaign_id: 'campaign-test-001',
              stat_time_day: '2026-12-24 00:00:00',
            },
            metrics: {
              cost: '12.34',
              net_cost: '10.00',
              gross_revenue: '25.50',
              orders: '2',
              roi: '2.55',
            },
          },
        ],
      },
    },
  });
  assert.deepEqual(observations.metrics, {
    reported_cost_minor: 1234,
    reported_net_cost_minor: 1000,
    reported_gross_revenue_minor: 2550,
    reported_orders: 2,
    reported_roi: '2.55',
  });
  assert.deepEqual(observations.gaps, [
    'official_report_cost_is_not_cash_spend',
  ]);
  assert.equal(
    evaluateAdGuardrails(createPlan(), {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      currency: 'USD',
      metrics: observations.metrics,
      gaps: observations.gaps,
    }).decision,
    'reconcile_required',
  );
});

test('official report observations reject unbound, missing, and ambiguous rows', () => {
  const base = {
    toolName: 'gmv_max_report_get',
    businessDate: '2026-12-24',
  };
  assert.deepEqual(
    deriveOfficialMonitorObservations({
      ...base,
      campaignId: 'ACCOUNT',
      payload: { code: 0, data: { list: [] } },
    }).gaps,
    ['official_report_requires_campaign_binding'],
  );
  assert.deepEqual(
    deriveOfficialMonitorObservations({
      ...base,
      campaignId: 'campaign-other',
      payload: {
        code: 0,
        data: {
          list: [
            {
              dimensions: {
                campaign_id: 'campaign-other',
                stat_time_day: '2026-12-23 00:00:00',
              },
              metrics: { cost: '10.00', net_cost: '10.00' },
            },
          ],
        },
      },
    }).gaps,
    [
      'official_report_row_missing',
      'official_report_cost_is_not_cash_spend',
    ],
  );
  assert.deepEqual(
    deriveOfficialMonitorObservations({
      ...base,
      campaignId: 'campaign-other',
      payload: {
        code: 0,
        data: {
          list: [
            {
              dimensions: {
                campaign_id: 'campaign-other',
                stat_time_day: '2026-12-24 00:00:00',
              },
              metrics: { cost: '10.00', net_cost: '10.00' },
            },
            {
              dimensions: {
                campaign_id: 'campaign-other',
                stat_time_day: '2026-12-24 00:00:00',
              },
              metrics: { cost: '11.00', net_cost: '11.00' },
            },
          ],
        },
      },
    }).gaps,
    [
      'official_report_row_ambiguous',
      'official_report_cost_is_not_cash_spend',
    ],
  );
});

test('campaign entity monitors normalize status, budget, and Target ROI fields', () => {
  const info = deriveOfficialMonitorObservations({
    toolName: 'campaign_gmv_max_info_get',
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    payload: {
      code: 0,
      data: {
        advertiser_id: SG_ADS_BINDING.advertiser_id,
        campaign_id: 'campaign-test-001',
        operation_status: 'STATUS_DELIVERY_OK',
        optimization_goal: 'VALUE',
        deep_bid_type: 'VO_MIN_ROAS',
        budget: '25.50',
        roas_bid: 2.5,
        auto_budget_enabled: false,
        promotion_days: { is_enabled: false },
      },
    },
  });
  assert.deepEqual(info.metrics, {
    daily_budget_minor: 2550,
    roas_bid: 2.5,
  });
  assert.equal(info.dimensions.operation_status, 'STATUS_DELIVERY_OK');
  assert.equal(info.dimensions.deep_bid_type, 'VO_MIN_ROAS');
  assert.deepEqual(info.gaps, []);

  const campaign = deriveOfficialMonitorObservations({
    toolName: 'gmv_max_campaign_get',
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    payload: {
      code: 0,
      data: {
        list: [
          {
            campaign_id: 'campaign-test-001',
            operation_status: 'STATUS_DISABLE',
          },
        ],
      },
    },
  });
  assert.equal(campaign.dimensions.operation_status, 'STATUS_DISABLE');
  assert.deepEqual(campaign.gaps, []);

  const accountCash = deriveOfficialMonitorObservations({
    toolName: 'advertiser_balance_get',
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    payload: { code: 0, data: {} },
  });
  assert.deepEqual(accountCash.metrics, {});
  assert.deepEqual(accountCash.gaps, [
    'monitor_account_cash_tool_not_bound_to_campaign',
    'official_cash_source_not_verified_for_direct_bc',
  ]);
});

test('guardrails use the plan cap and require verified cash before recommending stop', () => {
  const plan = createPlan();
  const base = {
    advertiser_id: plan.advertiser_id,
    campaign_id: 'ACCOUNT',
    currency: 'USD',
    gaps: [],
    metrics: {},
  };
  assert.equal(
    evaluateAdGuardrails(plan, base).decision,
    'reconcile_required',
  );
  assert.equal(
    evaluateAdGuardrails(plan, {
      ...base,
      metrics: { net_spend_minor: 4999 },
    }).decision,
    'continue_monitoring',
  );
  const cap = evaluateAdGuardrails(plan, {
    ...base,
    metrics: { net_spend_minor: 5000 },
  });
  assert.equal(cap.decision, 'stop_required');
  assert.equal(cap.external_action, 'prepare_gmv_max_stop_plan');
  assert.deepEqual(cap.reasons, ['cash_cap_reached']);
  assert.equal(
    evaluateAdGuardrails(plan, {
      ...base,
      metrics: { net_spend_minor: 100 },
      gaps: ['report_delay'],
    }).decision,
    'reconcile_required',
  );
  assert.deepEqual(
    evaluateAdGuardrails(plan, {
      ...base,
      metrics: { net_spend_minor: 100, cash_spend_minor: 101 },
    }).reasons,
    ['cash_spend_metric_conflict'],
  );
  assert.deepEqual(
    evaluateAdGuardrails(
      plan,
      {
        ...base,
        campaign_id: 'other-campaign',
        metrics: { net_spend_minor: 100 },
      },
      { expectedCampaignId: 'approved-campaign' },
    ).reasons,
    ['monitor_campaign_mismatch'],
  );
  assert.throws(
    () => evaluateAdGuardrails(plan, { ...base, currency: 'SGD' }),
    /must be USD/,
  );
});

test('guardrails follow a higher plan cap without a global USD 50 ceiling', () => {
  const plan = createPlan({ cash_cap_minor: 10000 });
  const snapshot = {
    advertiser_id: plan.advertiser_id,
    campaign_id: 'ACCOUNT',
    currency: 'USD',
    gaps: [],
  };
  assert.equal(
    evaluateAdGuardrails(plan, {
      ...snapshot,
      metrics: { net_spend_minor: 9999 },
    }).decision,
    'continue_monitoring',
  );
  const reached = evaluateAdGuardrails(plan, {
    ...snapshot,
    metrics: { net_spend_minor: 10000 },
  });
  assert.equal(reached.decision, 'stop_required');
  assert.deepEqual(reached.reasons, ['cash_cap_reached']);
  assert.equal(reached.cash_cap_minor, 10000);
});

function verifiedCash(overrides = {}) {
  return createCashEvidence({
    schema_version: 1,
    source_kind: 'tiktok_ads_billing_export',
    source_reference: 'SG-USD50-TEST:billing-row-001',
    source_file_sha256: 'a'.repeat(64),
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    campaign_id: 'campaign-test-001',
    business_date: '2026-12-24',
    currency: 'USD',
    net_spend_minor: 4999,
    verified_by: 'workflow-test',
    verified_at: '2026-12-25T01:00:00.000Z',
    ...overrides,
  });
}

function officialReportSnapshot(metrics = {}, context = {}) {
  const businessDate = context.businessDate ?? '2026-12-24';
  const campaignId = context.campaignId ?? 'campaign-test-001';
  const rawResponse = officialReportPayload({
    businessDate,
    campaignId,
    metrics,
  });
  const observations = deriveOfficialMonitorObservations({
    toolName: 'gmv_max_report_get',
    payload: rawResponse,
    campaignId,
    businessDate,
  });
  return createMonitorSnapshot({
    runId: `monitor-daily-${businessDate}-001`,
    toolName: 'gmv_max_report_get',
    campaignId,
    businessDate,
    rawResponse,
    metrics: observations.metrics,
    dimensions: observations.dimensions,
    gaps: observations.gaps,
    sourceKind: 'test',
    capturedAt: context.capturedAt ?? '2026-12-25T00:30:00.000Z',
  });
}

function officialReportPayload({
  businessDate = '2026-12-24',
  campaignId = 'campaign-test-001',
  metrics = {},
} = {}) {
  return {
    code: 0,
    data: {
      list: [
        {
          dimensions: {
            campaign_id: campaignId,
            stat_time_day: `${businessDate} 00:00:00`,
          },
          metrics: {
            cost: '12.34',
            net_cost: '10.00',
            gross_revenue: '25.50',
            orders: '2',
            roi: '2.55',
            ...metrics,
          },
        },
      ],
    },
  };
}

async function verifiedWorkflowRepository(
  plan = createPlan(),
  approval = createApproval(plan),
) {
  const repository = await persisted(plan, approval);
  const adminClient = createMockTikTokAdsAdminClient(async () => ({
    code: 0,
    data: {},
  }));
  await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    now,
    readback: async () => actualReadback(plan),
  });
  const execution = await repository.getExecutionByPlan(plan.plan_id);
  assert.equal(execution.state, 'verified');
  return repository;
}

async function saveSevenDailyReports({
  repository,
  plan,
  campaignId = 'campaign-test-001',
  amounts = [700, 700, 700, 700, 700, 700, 800],
  cashEnabled = true,
  officialMetrics = {},
}) {
  const dates = Array.from(
    { length: 7 },
    (_, index) =>
      new Date(Date.UTC(2026, 11, 24 + index))
        .toISOString()
        .slice(0, 10),
  );
  for (let index = 0; index < dates.length; index += 1) {
    const businessDate = dates[index];
    const report = createDailyReport({
      plan,
      campaignId,
      businessDate,
      monitorSnapshots: [
        officialReportSnapshot(officialMetrics, {
          businessDate,
          campaignId,
          capturedAt: `${businessDate}T23:50:00.000Z`,
        }),
      ],
      cashEvidence: cashEnabled
        ? [
            verifiedCash({
              source_reference: `SG-USD50-TEST:${businessDate}`,
              campaign_id: campaignId,
              business_date: businessDate,
              net_spend_minor: amounts[index],
              verified_at: '2026-12-31T01:00:00.000Z',
            }),
          ]
        : [],
    });
    await repository.saveDailyReport(report);
  }
}

test('cash evidence is normalized, source-hashed, and strictly USD scoped', () => {
  const evidence = verifiedCash();
  assert.match(evidence.evidence_id, /^cash_[0-9a-f]{32}$/);
  assert.match(evidence.evidence_sha256, /^[0-9a-f]{64}$/);
  assert.equal(evidence.currency, 'USD');
  assert.equal(evidence.net_spend_minor, 4999);
  assert.throws(
    () => verifiedCash({ currency: 'SGD' }),
    /currency must be USD/,
  );
  assert.throws(
    () => verifiedCash({ net_spend_minor: 49.99 }),
    /non-negative integer/,
  );
  assert.throws(
    () => verifiedCash({ advertiser_id: 'other-account' }),
    /approved advertising account/,
  );
  assert.throws(
    () => verifiedCash({ raw_secret: 'must-not-store' }),
    /unsupported field/,
  );
});

test('daily report keeps official cost separate and reconciles only verified cash', () => {
  const plan = createPlan();
  const snapshot = officialReportSnapshot();
  const report = createDailyReport({
    plan,
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    monitorSnapshots: [snapshot],
    cashEvidence: [verifiedCash()],
  });
  assert.equal(report.official_report.metrics.reported_cost_minor, 1234);
  assert.equal(report.official_report.metrics.reported_net_cost_minor, 1000);
  assert.equal(report.cash_reconciliation.net_spend_minor, 4999);
  assert.equal(report.metrics.net_spend_minor, 4999);
  assert.equal(report.metrics.reported_net_cost_minor, 1000);
  assert.equal(report.guardrail.decision, 'continue_monitoring');
  assert.deepEqual(report.gaps, []);

  const unreconciled = createDailyReport({
    plan,
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    monitorSnapshots: [snapshot],
    cashEvidence: [],
  });
  assert.equal(unreconciled.guardrail.decision, 'reconcile_required');
  assert.equal(unreconciled.cash_reconciliation.status, 'missing');
  assert.ok(unreconciled.gaps.includes('cash_evidence_missing'));
  assert.equal(unreconciled.metrics.net_spend_minor, undefined);
});

test('daily report reaches its plan cap only from verified cash and prepares one draft stop', async () => {
  const plan = createPlan();
  const report = createDailyReport({
    plan,
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    monitorSnapshots: [officialReportSnapshot()],
    cashEvidence: [verifiedCash({ net_spend_minor: 5000 })],
  });
  assert.equal(report.guardrail.decision, 'stop_required');
  assert.deepEqual(report.guardrail.reasons, ['cash_cap_reached']);

  const repository = new InMemoryAdsWorkflowRepository();
  await repository.savePlan(plan);
  await repository.saveDailyReport(report);
  const draft = createPlanDraft({
    plan_id: 'plan-stop-from-report-001',
    created_at: '2026-12-25T01:10:00.000Z',
    created_by: 'daily-report-test',
    operation: 'gmv_max_stop',
    request_id: '8811223344556680',
    target_campaign_id: 'campaign-test-001',
    cash_cap_minor: plan.cash_cap_minor,
    parameters: {},
  });
  const first = await repository.createStopPlanForReport(
    report.report_id,
    draft,
  );
  assert.equal(first.created, true);
  assert.equal(first.plan.state, 'draft');
  assert.equal(first.plan.expected_operation_status, 'STATUS_DISABLE');
  const repeated = await repository.createStopPlanForReport(
    report.report_id,
    {
      ...draft,
      plan_id: 'plan-stop-from-report-002',
      request_id: '8811223344556681',
    },
  );
  assert.equal(repeated.created, false);
  assert.equal(repeated.plan.plan_id, 'plan-stop-from-report-001');
  assert.equal(repository.executions.size, 0);
});

test('conflicting cash evidence prevents spend inference and stop preparation', () => {
  const report = createDailyReport({
    plan: createPlan(),
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
    monitorSnapshots: [officialReportSnapshot()],
    cashEvidence: [
      verifiedCash({ net_spend_minor: 5000 }),
      verifiedCash({ net_spend_minor: 4900 }),
    ],
  });
  assert.equal(report.cash_reconciliation.status, 'conflict');
  assert.equal(report.guardrail.decision, 'reconcile_required');
  assert.ok(report.gaps.includes('cash_evidence_conflict'));
  assert.equal(report.metrics.net_spend_minor, undefined);
});

test('monitor-cycle performs one official report read and refreshes the daily report without external writes', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  const payload = officialReportPayload();
  payload.private_note = 'SECRET_RAW_RESPONSE';
  payload.data.list[0].metrics.private_token = 'SECRET_METRIC';
  const calls = [];
  const result = await runTikTokAdsWorkflowCli(
    [
      'monitor-cycle',
      '--plan',
      plan.plan_id,
      '--business-date',
      '2026-12-24',
    ],
    {
      repository,
      callOfficialTool: async (toolName, argumentsValue) => {
        calls.push({ toolName, argumentsValue });
        return payload;
      },
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'gmv_max_report_get');
  assert.deepEqual(calls[0].argumentsValue, {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    store_ids: [SG_ADS_BINDING.store_id],
    dimensions: ['campaign_id', 'stat_time_day'],
    metrics: [
      'cost',
      'orders',
      'cost_per_order',
      'gross_revenue',
      'roi',
      'net_cost',
    ],
    start_date: '2026-12-24',
    end_date: '2026-12-24',
    filtering: {
      gmv_max_promotion_types: ['PRODUCT'],
    },
    page: 1,
    page_size: 1000,
  });
  assert.equal(result.official_tool_call_count, 1);
  assert.equal(result.raw_response_sha256, sha256Canonical(payload));
  assert.equal(result.observed_metrics.reported_cost_minor, 1234);
  assert.equal(result.decision, 'reconcile_required');
  assert.ok(result.gaps.includes('cash_evidence_missing'));
  assert.equal(result.external_side_effect, 'read_only');
  assert.equal(result.database_side_effect, 'write');
  assert.equal(result.external_write_performed, false);
  assert.equal(result.source_kind, 'test');
  assert.equal(
    JSON.stringify(result).includes('SECRET_'),
    false,
  );
  assert.equal(repository.executions.size, 1);
  assert.equal(repository.plans.size, 1);
  const snapshots = await repository.listMonitorSnapshotsForDay({
    advertiserId: plan.advertiser_id,
    campaignId: 'campaign-test-001',
    businessDate: '2026-12-24',
  });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].raw_response_sha256, sha256Canonical(payload));
  assert.equal(repository.dailyReports.size, 1);
});

test('monitor-cycle separately reconciles requested campaign and keeps verified cash', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  const payload = officialReportPayload();
  const mismatched = await runTikTokAdsWorkflowCli(
    [
      'monitor-cycle',
      '--plan',
      plan.plan_id,
      '--business-date',
      '2026-12-24',
    ],
    {
      repository,
      callOfficialTool: async (toolName, argumentsValue) => {
        assert.equal(toolName, 'gmv_max_report_get');
        assert.equal(
          argumentsValue.advertiser_id,
          SG_ADS_BINDING.advertiser_id,
        );
        return officialReportPayload({
          campaignId: 'campaign-other',
        });
      },
    },
  );
  assert.equal(mismatched.decision, 'reconcile_required');
  assert.ok(mismatched.gaps.includes('official_report_row_missing'));
  assert.deepEqual(mismatched.observed_metrics, {});

  const verifiedRepository = await verifiedWorkflowRepository(plan);
  await verifiedRepository.saveCashEvidence(verifiedCash());
  const reconciled = await runTikTokAdsWorkflowCli(
    [
      'monitor-cycle',
      '--plan',
      plan.plan_id,
      '--business-date',
      '2026-12-24',
    ],
    {
      repository: verifiedRepository,
      callOfficialTool: async () => payload,
    },
  );
  assert.equal(reconciled.decision, 'continue_monitoring');
  assert.equal(reconciled.daily_report.cash_reconciliation.status, 'verified');
  assert.equal(reconciled.daily_report.observed_metrics.net_spend_minor, 4999);
  assert.equal(reconciled.stop_plan, null);
  assert.equal(verifiedRepository.executions.size, 1);
});

test('monitor-cycle reaches the plan cap only from cash and creates one idempotent stop draft', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await repository.saveCashEvidence(
    verifiedCash({ net_spend_minor: 5000 }),
  );
  const payload = officialReportPayload();
  const run = () =>
    runTikTokAdsWorkflowCli(
      [
        'monitor-cycle',
        '--plan',
        plan.plan_id,
        '--business-date',
        '2026-12-24',
      ],
      {
        repository,
        callOfficialTool: async () => payload,
      },
    );
  const first = await run();
  const repeated = await run();

  assert.equal(first.decision, 'stop_required');
  assert.deepEqual(first.reasons, ['cash_cap_reached']);
  assert.equal(first.external_action, 'prepare_gmv_max_stop_plan');
  assert.equal(first.external_write_performed, false);
  assert.equal(first.stop_plan.created, true);
  assert.equal(first.stop_plan.operation, 'gmv_max_stop');
  assert.equal(first.stop_plan.cash_cap_minor, plan.cash_cap_minor);
  assert.equal(first.stop_plan.planned_operation_status, 'STATUS_DISABLE');
  assert.equal(repeated.stop_plan.created, false);
  assert.equal(repeated.stop_plan.plan_id, first.stop_plan.plan_id);
  assert.equal(
    repeated.daily_report.report_id,
    first.daily_report.report_id,
  );
  assert.equal(repository.monitorSnapshots.length, 1);
  assert.equal(repository.dailyReports.size, 1);
  assert.equal(repository.plans.size, 2);
  assert.equal(repository.executions.size, 1);
});

test('monitor-cycle refuses to read before verified exact campaign binding', async () => {
  const plan = createPlan();
  const repository = await persisted(plan, createApproval(plan));
  let calls = 0;
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'monitor-cycle',
        '--plan',
        plan.plan_id,
        '--business-date',
        '2026-12-24',
      ],
      {
        repository,
        callOfficialTool: async () => {
          calls += 1;
          return officialReportPayload();
        },
      },
    ),
    /verified execution and immutable campaign binding/,
  );
  assert.equal(calls, 0);
});

test('CLI approval and prepare commands require an explicit cash cap', async () => {
  const plan = createPlan();
  const repository = new InMemoryAdsWorkflowRepository();
  await repository.savePlan(plan);
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'approve',
        '--plan',
        plan.plan_id,
        '--approved-by',
        'workflow-test',
        '--expires-at',
        expiresAt,
      ],
      { repository },
    ),
    /Missing required option: --approved-cap-minor/,
  );
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'heat',
        '--prepare',
        '--campaign-id',
        'campaign-test-001',
        '--spu-id',
        'spu-test-001',
        '--item-id',
        'video-test-001',
        '--budget',
        '10',
        '--schedule-type',
        'SCHEDULE_FROM_NOW',
        '--created-by',
        'workflow-test',
      ],
      { repository },
    ),
    /Missing required option: --cash-cap-minor/,
  );
});

test('CLI write commands require an explicit plan or prepare mode', () => {
  const script = path.join(
    projectRoot,
    'scripts',
    'tiktok-ads-workflow.mjs',
  );
  const execute = spawnSync(process.execPath, [script, 'execute'], {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  assert.equal(execute.status, 1);
  assert.equal(execute.stdout, '');
  assert.match(execute.stderr, /Missing required option: --plan/);

  const stop = spawnSync(process.execPath, [script, 'stop'], {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  assert.equal(stop.status, 1);
  assert.equal(stop.stdout, '');
  assert.match(stop.stderr, /Direct stop execution requires an approved plan/);
  assert.match(stop.stderr, /--prepare/);
});

test('weekly report totals only seven verified cash days and preserves official metrics', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({ repository, plan });

  const result = await runTikTokAdsWorkflowCli(
    [
      'weekly-report',
      '--plan',
      plan.plan_id,
      '--period-end',
      '2026-12-30',
    ],
    { repository },
  );
  assert.equal(result.decision, 'stop_required');
  assert.equal(result.coverage.days_present, 7);
  assert.equal(result.cash_reconciliation.status, 'verified_complete');
  assert.equal(result.cash_reconciliation.verified_total_minor, 5000);
  assert.equal(result.official_metrics.totals.reported_cost_minor, 7 * 1234);
  assert.equal(result.official_metrics.totals.reported_net_cost_minor, 7 * 1000);
  assert.equal(result.external_side_effect, 'database_only');

  const stored = await repository.getWeeklyReport(result.weekly_report_id);
  assert.equal(validateWeeklyReport(stored.report).valid, true);
  assert.equal(repository.executions.size, 1);
});

test('weekly report requires all seven daily records before claiming a cash total', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({
    repository,
    plan,
    amounts: [700, 700, 700, 700, 700, 700, 700],
  });
  const daily = await repository.listDailyReportsForRange({
    planId: plan.plan_id,
    campaignId: 'campaign-test-001',
    startDate: '2026-12-24',
    endDate: '2026-12-30',
  });
  await repository.deleteDailyReportForTest?.(daily.at(-1).report_id);

  const dates = [
    '2026-12-24',
    '2026-12-25',
    '2026-12-26',
    '2026-12-27',
    '2026-12-28',
    '2026-12-29',
  ];
  const partial = createWeeklyReport({
    plan,
    campaignId: 'campaign-test-001',
    periodEnd: '2026-12-30',
    dailyReports: daily.slice(0, dates.length),
  });
  assert.equal(partial.guardrail.decision, 'reconcile_required');
  assert.equal(partial.coverage.days_present, 6);
  assert.deepEqual(partial.coverage.missing_dates, ['2026-12-30']);
  assert.equal(partial.cash_reconciliation.status, 'partial');
  assert.equal(partial.cash_reconciliation.verified_total_minor, null);
  assert.ok(partial.guardrail.reasons.includes('daily_report_coverage_incomplete'));
});

test('official report spend alone cannot satisfy cash cap or trigger stop', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({
    repository,
    plan,
    cashEnabled: false,
    officialMetrics: { cost: '100.00', net_cost: '100.00' },
  });
  const result = await runTikTokAdsWorkflowCli(
    [
      'weekly-report',
      '--plan',
      plan.plan_id,
      '--period-end',
      '2026-12-30',
    ],
    { repository },
  );
  assert.equal(result.official_metrics.totals.reported_cost_minor, 70_000);
  assert.equal(result.cash_reconciliation.status, 'missing');
  assert.equal(result.cash_reconciliation.verified_total_minor, null);
  assert.equal(result.decision, 'reconcile_required');
  assert.notEqual(result.decision, 'stop_required');
});

test('weekly report period and immutable content hash are strictly validated', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({ repository, plan });
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'weekly-report',
        '--plan',
        plan.plan_id,
        '--period-end',
        '2026-02-30',
      ],
      { repository },
    ),
    /not a valid calendar date/,
  );
  const daily = await repository.listDailyReportsForRange({
    planId: plan.plan_id,
    campaignId: 'campaign-test-001',
    startDate: '2026-12-24',
    endDate: '2026-12-30',
  });
  const report = createWeeklyReport({
    plan,
    campaignId: 'campaign-test-001',
    periodEnd: '2026-12-30',
    dailyReports: daily,
  });
  assert.equal(validateWeeklyReport(report).valid, true);
  const tampered = structuredClone(report);
  tampered.guardrail.decision = 'continue_monitoring';
  assert.throws(
    () => validateWeeklyReport(tampered),
    /SHA-256 does not match|guardrail/,
  );
});

test('stop control approval is non-write, materializes one DISABLE draft, and stays idempotent', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({ repository, plan });
  const weekly = await runTikTokAdsWorkflowCli(
    [
      'weekly-report',
      '--plan',
      plan.plan_id,
      '--period-end',
      '2026-12-30',
    ],
    { repository },
  );

  const request = await runTikTokAdsWorkflowCli(
    [
      'control-request',
      '--plan',
      plan.plan_id,
      '--campaign-id',
      'campaign-test-001',
      '--weekly-report',
      weekly.weekly_report_id,
      '--action',
      'prepare_stop',
      '--rationale',
      'SECRET_RATIONALE',
      '--requested-by',
      'SECRET_REQUESTER',
    ],
    { repository },
  );
  assert.equal(request.approval_is_write_authorization, false);
  assert.equal(
    request.policy_evaluation.materialization_supported_after_approval,
    true,
  );
  assert.equal(JSON.stringify(request).includes('SECRET'), false);

  const reviewArgs = [
    'control-review',
    '--request',
    request.control_request_id,
    '--decision',
    'approve',
    '--reviewed-by',
    'SECRET_REVIEWER',
    '--note',
    'SECRET_NOTE',
    '--review-id',
    'review-stop-test-001',
    '--stop-plan-id',
    'plan-stop-derived-001',
    '--stop-request-id',
    '8811223344556690',
  ];
  const approved = await runTikTokAdsWorkflowCli(reviewArgs, {
    repository,
  });
  assert.equal(approved.approval_is_write_authorization, false);
  assert.equal(approved.stop_plan.created, true);
  assert.equal(approved.stop_plan.plan_id, 'plan-stop-derived-001');
  assert.equal(approved.stop_plan.cash_cap_minor, plan.cash_cap_minor);
  assert.equal(approved.stop_plan.planned_operation_status, 'STATUS_DISABLE');
  assert.equal(approved.external_side_effect, 'none');
  assert.equal(JSON.stringify(approved).includes('SECRET'), false);

  const repeated = await runTikTokAdsWorkflowCli(
    [
      ...reviewArgs.slice(0, 8),
      'SECRET_REVIEWER_2',
      '--note',
      'SECRET_NOTE_2',
      '--review-id',
      'review-stop-test-002',
      '--stop-plan-id',
      'plan-stop-derived-002',
      '--stop-request-id',
      '8811223344556691',
    ],
    { repository },
  );
  assert.equal(repeated.idempotent_replay, true);
  assert.equal(repeated.review_id, 'review-stop-test-001');
  assert.equal(repeated.stop_plan.created, false);
  assert.equal(repeated.stop_plan.plan_id, 'plan-stop-derived-001');
  assert.equal(repository.plans.size, 2);
  assert.equal(repository.executions.size, 1);

  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'control-review',
        '--request',
        request.control_request_id,
        '--decision',
        'reject',
        '--reviewed-by',
        'another-reviewer',
        '--note',
        'cannot replace immutable review',
      ],
      { repository },
    ),
    /different decision/,
  );
});

test('approved budget controls materialize a separate update draft', async () => {
  const plan = createPlan();
  const repository = await verifiedWorkflowRepository(plan);
  await saveSevenDailyReports({ repository, plan });
  const weekly = await runTikTokAdsWorkflowCli(
    [
      'weekly-report',
      '--plan',
      plan.plan_id,
      '--period-end',
      '2026-12-30',
    ],
    { repository },
  );
  const request = await runTikTokAdsWorkflowCli(
    [
      'control-request',
      '--plan',
      plan.plan_id,
      '--campaign-id',
      'campaign-test-001',
      '--weekly-report',
      weekly.weekly_report_id,
      '--action',
      'decrease_budget',
      '--parameters',
      '{"daily_budget_minor":500}',
      '--rationale',
      'reduce spend intent',
      '--requested-by',
      'workflow-test',
    ],
    { repository },
  );
  assert.equal(
    request.policy_evaluation.materialization_supported_after_approval,
    true,
  );
  assert.deepEqual(request.policy_evaluation.policy_blockers, []);
  assert.equal(
    request.policy_evaluation.planned_official_tool,
    'campaign_gmv_max_update',
  );
  const approved = await runTikTokAdsWorkflowCli(
    [
      'control-review',
      '--request',
      request.control_request_id,
      '--decision',
      'approve',
      '--reviewed-by',
      'workflow-test',
      '--note',
      'approve intent only',
    ],
    { repository },
  );
  assert.equal(approved.stop_plan, null);
  assert.equal(approved.update_plan.created, true);
  assert.equal(approved.update_plan.operation, 'gmv_max_update');
  assert.deepEqual(approved.update_plan.parameters, {
    budget: 5,
    expected_current_budget: 10,
  });
  assert.equal(approved.update_plan.planned_operation_status, 'STATUS_DELIVERY_OK');
  assert.equal(approved.approval_is_write_authorization, false);

  const roasRequest = await runTikTokAdsWorkflowCli(
    [
      'control-request',
      '--plan',
      plan.plan_id,
      '--campaign-id',
      'campaign-test-001',
      '--weekly-report',
      weekly.weekly_report_id,
      '--action',
      'set_target_roas',
      '--parameters',
      '{"roas_bid":2.5}',
      '--rationale',
      'adjust target efficiency',
      '--requested-by',
      'workflow-test',
    ],
    { repository },
  );
  const approvedRoas = await runTikTokAdsWorkflowCli(
    [
      'control-review',
      '--request',
      roasRequest.control_request_id,
      '--decision',
      'approve',
      '--reviewed-by',
      'workflow-test',
      '--note',
      'approve exact ROAS draft',
    ],
    { repository },
  );
  assert.equal(approvedRoas.update_plan.created, true);
  assert.deepEqual(approvedRoas.update_plan.parameters, { roas_bid: 2.5 });
  assert.equal(repository.executions.size, 1);
});

test('preview is database-only and reports approval, execution, and DISABLE gates', async () => {
  const plan = createPlan();
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  const approvedPreview = await runTikTokAdsWorkflowCli(
    ['preview', '--plan', plan.plan_id],
    { repository },
  );
  assert.equal(
    approvedPreview.blocked_by,
    'explicit_execution_confirmation_required',
  );
  assert.equal(approvedPreview.planned_official_tool, 'campaign_gmv_max_create');
  assert.equal(approvedPreview.executed, false);
  assert.equal(approvedPreview.external_side_effect, 'none');

  const stopDraft = createPlanDraft({
    plan_id: 'plan-stop-preview-001',
    created_at: '2026-12-24T00:10:00.000Z',
    created_by: 'workflow-test',
    operation: 'gmv_max_stop',
    request_id: '8811223344556692',
    target_campaign_id: 'campaign-test-001',
    cash_cap_minor: plan.cash_cap_minor,
    parameters: {},
  });
  await repository.savePlan(stopDraft);
  const draftPreview = await runTikTokAdsWorkflowCli(
    ['preview', '--plan', stopDraft.plan_id],
    { repository },
  );
  assert.equal(draftPreview.blocked_by, 'approval_not_recorded');
  assert.equal(
    draftPreview.planned_official_tool,
    'campaign_gmv_max_status_update',
  );
  assert.equal(draftPreview.planned_operation_status, 'DISABLE');
  assert.equal(draftPreview.executed, false);
  assert.equal(draftPreview.external_side_effect, 'none');

  const verifiedRepository = await verifiedWorkflowRepository();
  const verifiedPreview = await runTikTokAdsWorkflowCli(
    ['preview', '--plan', 'plan-test-001'],
    { repository: verifiedRepository },
  );
  assert.equal(verifiedPreview.blocked_by, 'already_verified');
  assert.equal(verifiedPreview.executed, false);
});

function creativeBoostInput(overrides = {}) {
  const operation = overrides.operation ?? 'gmv_max_creative_boost_create';
  const defaultParameters =
    operation === 'gmv_max_creative_boost_create'
      ? {
          bid_type: 'CREATIVE_NO_BID',
          product_list: [{ spu_id: 'spu-test-001' }],
          item_id: 'video-test-001',
          budget: 10,
          schedule_type: 'SCHEDULE_FROM_NOW',
        }
      : operation === 'gmv_max_creative_boost_update'
        ? {
            session_id: 'boost-session-001',
            budget: 10,
          }
        : { session_id: 'boost-session-001' };
  const parameters = {
    ...defaultParameters,
    ...(overrides.parameters ?? {}),
  };
  return {
    plan_id: 'plan-boost-test-001',
    created_at: '2026-12-23T23:55:00.000Z',
    created_by: 'workflow-test',
    operation,
    request_id: '8811223344556701',
    cash_cap_minor: 5000,
    target_campaign_id: 'campaign-test-001',
    ...overrides,
    parameters,
  };
}

function officialCampaignRecord(overrides = {}) {
  return {
    code: 0,
    data: {
      list: [
        {
          campaign_id: 'campaign-test-001',
          advertiser_id: SG_ADS_BINDING.advertiser_id,
          store_id: SG_ADS_BINDING.store_id,
          store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
          operation_status: 'STATUS_DELIVERY_OK',
          ...overrides,
        },
      ],
    },
  };
}

function officialBoostSession(overrides = {}) {
  return {
    session_id: 'boost-session-001',
    bid_type: 'CREATIVE_NO_BID',
    item_id: 'video-test-001',
    product_list: [{ spu_id: 'spu-test-001' }],
    budget: 10,
    schedule_type: 'SCHEDULE_FROM_NOW',
    status: 'ACTIVE',
    ...overrides,
  };
}

test('Creative Boost operations map to official session tools and exact payloads', () => {
  const createPlan = createPlanDraft(creativeBoostInput());
  const createInvocation = validatePlan(createPlan).invocation;
  assert.equal(createInvocation.toolName, 'campaign_gmv_max_session_create');
  assert.deepEqual(createInvocation.parameters, {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    campaign_id: 'campaign-test-001',
    store_id: SG_ADS_BINDING.store_id,
    session: {
      bid_type: 'CREATIVE_NO_BID',
      product_list: [{ spu_id: 'spu-test-001' }],
      item_id: 'video-test-001',
      budget: 10,
      schedule_type: 'SCHEDULE_FROM_NOW',
    },
  });

  const updatePlan = createPlanDraft(
    creativeBoostInput({
      plan_id: 'plan-boost-test-002',
      request_id: '8811223344556702',
      operation: 'gmv_max_creative_boost_update',
      parameters: {
        session_id: 'boost-session-001',
        budget: 12.5,
      },
    }),
  );
  const updateInvocation = validatePlan(updatePlan).invocation;
  assert.equal(updateInvocation.toolName, 'campaign_gmv_max_session_update');
  assert.deepEqual(updateInvocation.parameters.session, { budget: 12.5 });
  assert.equal(
    Object.hasOwn(updateInvocation.parameters.session, 'schedule_type'),
    false,
  );

  const deletePlan = createPlanDraft(
    creativeBoostInput({
      plan_id: 'plan-boost-test-003',
      request_id: '8811223344556703',
      operation: 'gmv_max_creative_boost_delete',
      parameters: { session_id: 'boost-session-001' },
    }),
  );
  const deleteInvocation = validatePlan(deletePlan).invocation;
  assert.equal(deleteInvocation.toolName, 'campaign_gmv_max_session_delete');
  assert.deepEqual(deleteInvocation.parameters, {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    session_id: 'boost-session-001',
  });
});

test('Creative Boost rejects wrong bid type, budgets below USD 10, and unsupported schedule fields', () => {
  assert.throws(
    () =>
      createPlanDraft(
        creativeBoostInput({
          parameters: {
            bid_type: 'NO_BID',
          },
        }),
      ),
    /CREATIVE_NO_BID/,
  );
  assert.throws(
    () =>
      createPlanDraft(
        creativeBoostInput({
          parameters: { budget: 9.99 },
        }),
      ),
    /at least 10 USD/,
  );
  assert.throws(
    () =>
      createPlanDraft(
        creativeBoostInput({
          parameters: {
            schedule_start_time: '2026-12-24 00:00:00',
          },
        }),
      ),
    /unsupported fields: schedule_start_time/,
  );
  assert.throws(
    () =>
      createPlanDraft(
        creativeBoostInput({
          operation: 'gmv_max_creative_boost_update',
          request_id: '8811223344556704',
          parameters: {
            session_id: 'boost-session-001',
            schedule_start_time: '2026-12-24 00:00:00',
          },
        }),
      ),
    /unsupported fields: schedule_start_time/,
  );
});

test('Creative Boost create executes once through official preflight, mock write, and official readback', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'heat',
      '--prepare',
      '--plan-id',
      'plan-boost-create-001',
      '--campaign-id',
      'campaign-test-001',
      '--spu-id',
      'spu-test-001',
      '--item-id',
      'video-test-001',
      '--budget',
      '10',
      '--cash-cap-minor',
      '5000',
      '--schedule-type',
      'SCHEDULE_FROM_NOW',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556711',
    ],
    { repository },
  );
  assert.equal(prepared.command, 'heat');
  assert.equal(prepared.mode, 'prepare_only');
  assert.equal(prepared.planned_official_tool, 'campaign_gmv_max_session_create');
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  await repository.saveCashEvidence(
    verifiedCash({ campaign_id: 'campaign-test-001', net_spend_minor: 1000 }),
  );

  const officialCalls = [];
  const adminCalls = [];
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName, argumentsValue) => {
        officialCalls.push({ toolName, argumentsValue });
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord();
        }
        if (toolName === 'campaign_gmv_max_session_list_get') {
          return { code: 0, data: { list: [] } };
        }
        if (toolName === 'campaign_gmv_max_session_get') {
          return {
            code: 0,
            data: { list: [officialBoostSession()] },
          };
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminCalls.push(invocation);
        return { code: 0, data: { session_id: 'boost-session-001' } };
      }),
    },
  );

  assert.equal(result.state, 'verified');
  assert.equal(result.session_id, 'boost-session-001');
  assert.equal(result.resent, false);
  assert.equal(adminCalls.length, 1);
  assert.equal(adminCalls[0].toolName, 'campaign_gmv_max_session_create');
  assert.deepEqual(
    officialCalls.map((call) => call.toolName),
    [
      'gmv_max_campaign_get',
      'campaign_gmv_max_session_list_get',
      'campaign_gmv_max_session_get',
    ],
  );
  assert.deepEqual(officialCalls[2].argumentsValue, {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    session_ids: ['boost-session-001'],
  });
  const execution = await repository.getExecutionByPlan(plan.plan_id);
  assert.equal(execution.external_session_id, 'boost-session-001');
  const readback = await runTikTokAdsWorkflowCli(
    ['readback', '--plan', plan.plan_id],
    {
      repository,
      callOfficialTool: async (toolName) => {
        if (toolName === 'campaign_gmv_max_session_get') {
          return {
            code: 0,
            data: { list: [officialBoostSession()] },
          };
        }
        throw new Error(`unexpected readback tool: ${toolName}`);
      },
    },
  );
  assert.equal(readback.state, 'verified');
  assert.equal(readback.session_id, 'boost-session-001');
});

test('Creative Boost cash gate blocks before official preflight or mock write', async () => {
  const plan = createPlanDraft(
    creativeBoostInput({
      plan_id: 'plan-boost-cash-001',
      request_id: '8811223344556721',
    }),
  );
  const repository = await persisted(plan, createApproval(plan));
  let officialCalls = 0;
  let adminCalls = 0;
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'execute',
        '--plan',
        plan.plan_id,
        '--approval',
        'approval-test-001',
        '--confirm-plan-sha256',
        validatePlan(plan).plan_sha256,
      ],
      {
        repository,
        now,
        callOfficialTool: async () => {
          officialCalls += 1;
          return {};
        },
        adminClient: createMockTikTokAdsAdminClient(async () => {
          adminCalls += 1;
          return {};
        }),
      },
    ),
    /Verified cash evidence is required/,
  );
  assert.equal(officialCalls, 0);
  assert.equal(adminCalls, 0);
});

test('Creative Boost preflight blocks a same-product Max Delivery session before dispatch', async () => {
  const plan = createPlanDraft(
    creativeBoostInput({
      plan_id: 'plan-boost-preflight-001',
      request_id: '8811223344556722',
    }),
  );
  const approval = createApproval(plan);
  const repository = await persisted(plan, approval);
  await repository.saveCashEvidence(
    verifiedCash({ campaign_id: 'campaign-test-001', net_spend_minor: 1000 }),
  );
  let adminCalls = 0;
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'execute',
        '--plan',
        plan.plan_id,
        '--approval',
        approval.approval_id,
        '--confirm-plan-sha256',
        validatePlan(plan).plan_sha256,
      ],
      {
        repository,
        now,
        callOfficialTool: async (toolName) => {
          if (toolName === 'gmv_max_campaign_get') {
            return officialCampaignRecord();
          }
          if (toolName === 'campaign_gmv_max_session_list_get') {
            return {
              code: 0,
              data: {
                list: [
                  officialBoostSession({
                    session_id: 'max-delivery-session-001',
                    bid_type: 'NO_BID',
                    item_id: 'other-video',
                  }),
                ],
              },
            };
          }
          throw new Error(`unexpected read tool: ${toolName}`);
        },
        adminClient: createMockTikTokAdsAdminClient(async () => {
          adminCalls += 1;
          return {};
        }),
      },
    ),
    /active Max Delivery session for the same product/,
  );
  assert.equal(adminCalls, 0);
});

test('Creative Boost update changes only the session budget and verifies persisted value', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'heat-update',
      '--prepare',
      '--plan-id',
      'plan-boost-update-001',
      '--campaign-id',
      'campaign-test-001',
      '--session-id',
      'boost-session-001',
      '--budget',
      '12.5',
      '--cash-cap-minor',
      '5000',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556731',
    ],
    { repository },
  );
  assert.equal(prepared.planned_official_tool, 'campaign_gmv_max_session_update');
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  await repository.saveCashEvidence(
    verifiedCash({ campaign_id: 'campaign-test-001', net_spend_minor: 1000 }),
  );
  let adminInvocation;
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName) => {
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord();
        }
        if (toolName === 'campaign_gmv_max_session_list_get') {
          return {
            code: 0,
            data: { list: [officialBoostSession({ budget: 12.5 })] },
          };
        }
        if (toolName === 'campaign_gmv_max_session_get') {
          return {
            code: 0,
            data: { list: [officialBoostSession({ budget: 12.5 })] },
          };
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminInvocation = invocation;
        return { code: 0, data: {} };
      }),
    },
  );

  assert.equal(result.state, 'verified');
  assert.deepEqual(adminInvocation, {
    operation: 'gmv_max_creative_boost_update',
    toolName: 'campaign_gmv_max_session_update',
    parameters: {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      store_id: SG_ADS_BINDING.store_id,
      session_id: 'boost-session-001',
      session: { budget: 12.5 },
    },
  });
});

test('Creative Boost stop deletes only by session ID and confirms ended official readback', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'heat-stop',
      '--prepare',
      '--plan-id',
      'plan-boost-stop-001',
      '--campaign-id',
      'campaign-test-001',
      '--session-id',
      'boost-session-001',
      '--cash-cap-minor',
      '5000',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556741',
    ],
    { repository },
  );
  assert.equal(
    prepared.planned_official_tool,
    'campaign_gmv_max_session_delete',
  );
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  let adminInvocation;
  let sessionGetArguments;
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName, argumentsValue) => {
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord();
        }
        if (toolName === 'campaign_gmv_max_session_list_get') {
          return {
            code: 0,
            data: { list: [officialBoostSession()] },
          };
        }
        if (toolName === 'campaign_gmv_max_session_get') {
          sessionGetArguments = argumentsValue;
          return {
            code: 0,
            data: {
              list: [
                officialBoostSession({
                  status: 'ENDED',
                }),
              ],
            },
          };
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminInvocation = invocation;
        return { code: 0, data: {} };
      }),
    },
  );

  assert.equal(result.state, 'verified');
  assert.equal(result.deleted, true);
  assert.deepEqual(adminInvocation, {
    operation: 'gmv_max_creative_boost_delete',
    toolName: 'campaign_gmv_max_session_delete',
    parameters: {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      session_id: 'boost-session-001',
    },
  });
  assert.deepEqual(sessionGetArguments, {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    session_ids: ['boost-session-001'],
  });
  const execution = await repository.getExecutionByPlan(plan.plan_id);
  assert.equal(execution.external_session_id, 'boost-session-001');
});

test('Creative Boost readback rejects mismatched bid type and budget', () => {
  const plan = createPlanDraft(creativeBoostInput());
  assert.throws(
    () =>
      verifyCreativeBoostReadback(plan, {
        ...officialBoostSession({ bid_type: 'NO_BID' }),
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
      }),
    /bid_type mismatch/,
  );
  assert.throws(
    () =>
      verifyCreativeBoostReadback(plan, {
        ...officialBoostSession({ budget: 11 }),
        advertiser_id: plan.advertiser_id,
        campaign_id: plan.target_campaign_id,
      }),
    /budget mismatch/,
  );
});

test('Campaign enable and permanent delete use exact approved payloads', () => {
  const base = {
    created_at: '2026-12-23T23:55:00.000Z',
    created_by: 'boundary-test',
    cash_cap_minor: 5000,
    target_campaign_id: 'campaign-test-001',
  };
  const enable = createPlanDraft({
    ...base,
    plan_id: 'plan-enable-test-001',
    request_id: '8811223344556801',
    operation: 'gmv_max_enable',
    parameters: { expected_current_budget: 25 },
  });
  assert.deepEqual(validatePlan(enable).invocation, {
    operation: 'gmv_max_enable',
    toolName: 'campaign_gmv_max_status_update',
    parameters: {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      operation_status: 'ENABLE',
    },
  });
  assert.throws(
    () =>
      createPlanDraft({
        ...base,
        plan_id: 'plan-enable-invalid-test',
        request_id: '8811223344556802',
        operation: 'gmv_max_enable',
        parameters: {},
      }),
    /expected_current_budget/,
  );

  const remove = createPlanDraft({
    ...base,
    plan_id: 'plan-delete-test-001',
    request_id: '8811223344556803',
    operation: 'gmv_max_delete',
    parameters: { confirmation: 'DELETE' },
  });
  assert.deepEqual(validatePlan(remove).invocation, {
    operation: 'gmv_max_delete',
    toolName: 'campaign_gmv_max_status_update',
    parameters: {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      operation_status: 'DELETE',
    },
  });
  assert.throws(
    () =>
      createPlanDraft({
        ...base,
        plan_id: 'plan-delete-invalid-test',
        request_id: '8811223344556804',
        operation: 'gmv_max_delete',
        parameters: {},
      }),
    /confirmation=DELETE/,
  );
});

function maxDeliveryInput(overrides = {}) {
  const operation =
    overrides.operation ?? 'gmv_max_max_delivery_create';
  const parameters =
    operation === 'gmv_max_max_delivery_create'
      ? {
          bid_type: 'NO_BID',
          product_list: [{ spu_id: 'spu-test-001' }],
          budget: 20,
          schedule_type: 'SCHEDULE_START_END',
          schedule_start_time: '2026-12-25 00:00:00',
          schedule_end_time: '2026-12-30 00:00:00',
        }
      : operation === 'gmv_max_max_delivery_update'
        ? { session_id: 'max-delivery-session-001', budget: 25 }
        : { session_id: 'max-delivery-session-001' };
  return {
    plan_id: 'plan-max-delivery-test-001',
    created_at: '2026-12-23T23:55:00.000Z',
    created_by: 'workflow-test',
    operation,
    request_id: '8811223344556901',
    cash_cap_minor: 5000,
    target_campaign_id: 'campaign-test-001',
    ...(operation === 'gmv_max_max_delivery_create'
      ? { planned_days: 2 }
      : {}),
    ...overrides,
    parameters: {
      ...parameters,
      ...(overrides.parameters ?? {}),
    },
  };
}

test('Max Delivery maps exact create, update, and delete session contracts', () => {
  const createPlan = createPlanDraft(maxDeliveryInput());
  assert.deepEqual(validatePlan(createPlan).invocation, {
    operation: 'gmv_max_max_delivery_create',
    toolName: 'campaign_gmv_max_session_create',
    parameters: {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      store_id: SG_ADS_BINDING.store_id,
      session: {
        bid_type: 'NO_BID',
        product_list: [{ spu_id: 'spu-test-001' }],
        budget: 20,
        schedule_type: 'SCHEDULE_START_END',
        schedule_start_time: '2026-12-25 00:00:00',
        schedule_end_time: '2026-12-30 00:00:00',
      },
    },
  });
  assert.throws(
    () =>
      createPlanDraft(
        maxDeliveryInput({
          parameters: { schedule_type: undefined },
        }),
      ),
    /SCHEDULE_START_END/,
  );
  assert.throws(
    () =>
      createPlanDraft(
        maxDeliveryInput({
          parameters: { bid_type: 'CREATIVE_NO_BID' },
        }),
      ),
    /must be NO_BID/,
  );
  assert.throws(
    () =>
      createPlanDraft(
        maxDeliveryInput({
          planned_days: 3,
          cash_cap_minor: 5000,
        }),
      ),
    /exceeds the plan cash cap/,
  );

  assert.deepEqual(
    validatePlan(
      createPlanDraft(
        maxDeliveryInput({
          plan_id: 'plan-max-update-test-001',
          operation: 'gmv_max_max_delivery_update',
        }),
      ),
    ).invocation.parameters,
    {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      store_id: SG_ADS_BINDING.store_id,
      session_id: 'max-delivery-session-001',
      session: { budget: 25 },
    },
  );
  assert.deepEqual(
    validatePlan(
      createPlanDraft(
        maxDeliveryInput({
          plan_id: 'plan-max-delete-test-001',
          operation: 'gmv_max_max_delivery_delete',
        }),
      ),
    ).invocation.parameters,
    {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      session_id: 'max-delivery-session-001',
    },
  );
});

test('Campaign lifecycle and Max Delivery readbacks bind exact observed state', () => {
  const base = {
    created_at: '2026-12-23T23:55:00.000Z',
    created_by: 'boundary-test',
    cash_cap_minor: 5000,
    target_campaign_id: 'campaign-test-001',
  };
  const enable = createPlanDraft({
    ...base,
    plan_id: 'plan-enable-readback-test',
    request_id: '8811223344556811',
    operation: 'gmv_max_enable',
    parameters: { expected_current_budget: 25 },
  });
  assert.equal(
    verifyCampaignReadback(enable, {
      campaign_id: 'campaign-test-001',
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      store_id: SG_ADS_BINDING.store_id,
      store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
      operation_status: 'STATUS_DELIVERY_OK',
    }).verified,
    true,
  );
  const remove = createPlanDraft({
    ...base,
    plan_id: 'plan-delete-readback-test',
    request_id: '8811223344556812',
    operation: 'gmv_max_delete',
    parameters: { confirmation: 'DELETE' },
  });
  assert.equal(
    verifyCampaignReadback(remove, {
      campaign_id: 'campaign-test-001',
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      store_id: SG_ADS_BINDING.store_id,
      store_authorized_bc_id: SG_ADS_BINDING.store_authorized_bc_id,
      operation_status: 'STATUS_DELETE',
    }).verified,
    true,
  );

  const maxCreate = createPlanDraft(maxDeliveryInput());
  assert.equal(
    verifyMaxDeliveryReadback(maxCreate, {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      campaign_id: 'campaign-test-001',
      session: {
        session_id: 'max-delivery-session-001',
        bid_type: 'NO_BID',
        product_list: [{ spu_id: 'spu-test-001' }],
        budget: 20,
        schedule_type: 'SCHEDULE_START_END',
        schedule_start_time: '2026-12-25 00:00:00',
        schedule_end_time: '2026-12-30 00:00:00',
      },
    }).verified,
    true,
  );
  assert.throws(
    () =>
      verifyMaxDeliveryReadback(maxCreate, {
        advertiser_id: SG_ADS_BINDING.advertiser_id,
        campaign_id: 'campaign-test-001',
        session: {
          session_id: 'max-delivery-session-001',
          bid_type: 'CREATIVE_NO_BID',
          product_list: [{ spu_id: 'spu-test-001' }],
          budget: 20,
          schedule_type: 'SCHEDULE_START_END',
          schedule_start_time: '2026-12-25 00:00:00',
          schedule_end_time: '2026-12-30 00:00:00',
        },
      }),
    /bid_type mismatch/,
  );
});

function officialCampaignInfoResponse(overrides = {}) {
  return {
    code: 0,
    data: {
      campaign_id: 'campaign-test-001',
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      store_id: SG_ADS_BINDING.store_id,
      shopping_ads_type: 'PRODUCT',
      operation_status: 'STATUS_DELIVERY_OK',
      optimization_goal: 'VALUE',
      deep_bid_type: 'VO_MIN_ROAS',
      roas_bid: 2.2,
      budget: 25,
      auto_budget: { auto_budget_enabled: false },
      auto_budget_enabled: false,
      promotion_days: { is_enabled: false },
      schedule_end_time: '2026-12-30 00:00:00',
      ...overrides,
    },
  };
}

function officialMaxDeliverySession(overrides = {}) {
  return {
    session_id: 'max-delivery-session-001',
    bid_type: 'NO_BID',
    product_list: [{ spu_id: 'spu-test-001' }],
    budget: 20,
    schedule_type: 'SCHEDULE_START_END',
    schedule_start_time: '2026-12-25 00:00:00',
    schedule_end_time: '2026-12-30 00:00:00',
    status: 'ACTIVE',
    ...overrides,
  };
}

test('Campaign enable executes once after disabled-state preflight and exact readback', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'enable',
      '--prepare',
      '--plan-id',
      'plan-enable-execute-001',
      '--campaign-id',
      'campaign-test-001',
      '--expected-current-budget',
      '25',
      '--cash-cap-minor',
      '5000',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556821',
    ],
    { repository },
  );
  assert.equal(prepared.planned_operation_status, 'ENABLE');
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  await repository.saveCashEvidence(
    verifiedCash({ campaign_id: 'campaign-test-001', net_spend_minor: 1000 }),
  );
  const officialCalls = [];
  const adminCalls = [];
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName, argumentsValue) => {
        officialCalls.push(toolName);
        if (toolName === 'campaign_gmv_max_info_get') {
          return officialCampaignInfoResponse({
            operation_status: 'STATUS_DISABLE',
          });
        }
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord({
            operation_status: 'STATUS_DELIVERY_OK',
          });
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminCalls.push(invocation);
        return { code: 0, data: {} };
      }),
    },
  );
  assert.equal(result.state, 'verified');
  assert.equal(result.operation_status, 'STATUS_DELIVERY_OK');
  assert.deepEqual(officialCalls, [
    'campaign_gmv_max_info_get',
    'gmv_max_campaign_get',
  ]);
  assert.equal(adminCalls.length, 1);
  assert.equal(adminCalls[0].parameters.operation_status, 'ENABLE');
  const readback = await runTikTokAdsWorkflowCli(
    ['readback', '--plan', plan.plan_id],
    {
      repository,
      callOfficialTool: async (toolName) => {
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord({
            operation_status: 'STATUS_DELIVERY_OK',
          });
        }
        throw new Error(`unexpected readback tool: ${toolName}`);
      },
    },
  );
  assert.equal(readback.state, 'verified');
  assert.equal(readback.operation_status, 'STATUS_DELIVERY_OK');
});

test('Campaign permanent delete requires stopped-state preflight and confirmation', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  await assert.rejects(
    runTikTokAdsWorkflowCli(
      [
        'delete',
        '--prepare',
        '--campaign-id',
        'campaign-test-001',
        '--cash-cap-minor',
        '5000',
        '--created-by',
        'workflow-test',
      ],
      { repository },
    ),
    /confirm-irreversible/,
  );
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'delete',
      '--prepare',
      '--plan-id',
      'plan-delete-execute-001',
      '--campaign-id',
      'campaign-test-001',
      '--confirm-irreversible',
      'DELETE',
      '--cash-cap-minor',
      '5000',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556831',
    ],
    { repository },
  );
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  const adminCalls = [];
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName) => {
        if (toolName === 'campaign_gmv_max_info_get') {
          return officialCampaignInfoResponse({
            operation_status: 'STATUS_DISABLE',
          });
        }
        if (toolName === 'gmv_max_campaign_get') {
          return officialCampaignRecord({
            operation_status: 'STATUS_DELETE',
          });
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminCalls.push(invocation);
        return { code: 0, data: {} };
      }),
    },
  );
  assert.equal(result.state, 'verified');
  assert.equal(result.operation_status, 'STATUS_DELETE');
  assert.equal(adminCalls.length, 1);
  assert.equal(adminCalls[0].parameters.operation_status, 'DELETE');
});

test('Max Delivery create executes once after Target ROI preflight and exact session readback', async () => {
  const repository = new InMemoryAdsWorkflowRepository();
  const prepared = await runTikTokAdsWorkflowCli(
    [
      'max-delivery',
      '--prepare',
      '--plan-id',
      'plan-max-execute-001',
      '--campaign-id',
      'campaign-test-001',
      '--spu-id',
      'spu-test-001',
      '--budget',
      '20',
      '--cash-cap-minor',
      '5000',
      '--planned-days',
      '2',
      '--schedule-type',
      'SCHEDULE_START_END',
      '--schedule-start-time',
      '2026-12-25 00:00:00',
      '--schedule-end-time',
      '2026-12-30 00:00:00',
      '--created-by',
      'workflow-test',
      '--request-id',
      '8811223344556841',
    ],
    { repository },
  );
  assert.equal(
    prepared.planned_official_tool,
    'campaign_gmv_max_session_create',
  );
  const plan = await repository.getPlan(prepared.plan_id);
  const approval = createApproval(plan);
  await repository.saveApproval(approval);
  await repository.saveCashEvidence(
    verifiedCash({ campaign_id: 'campaign-test-001', net_spend_minor: 1000 }),
  );
  const officialCalls = [];
  const adminCalls = [];
  const result = await runTikTokAdsWorkflowCli(
    [
      'execute',
      '--plan',
      plan.plan_id,
      '--approval',
      approval.approval_id,
      '--confirm-plan-sha256',
      validatePlan(plan).plan_sha256,
    ],
    {
      repository,
      now,
      callOfficialTool: async (toolName) => {
        officialCalls.push(toolName);
        if (toolName === 'campaign_gmv_max_info_get') {
          return officialCampaignInfoResponse();
        }
        if (toolName === 'campaign_gmv_max_session_list_get') {
          return { code: 0, data: { list: [] } };
        }
        if (toolName === 'campaign_gmv_max_session_get') {
          return {
            code: 0,
            data: { list: [officialMaxDeliverySession()] },
          };
        }
        throw new Error(`unexpected read tool: ${toolName}`);
      },
      adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
        adminCalls.push(invocation);
        return {
          code: 0,
          data: { session_id: 'max-delivery-session-001' },
        };
      }),
    },
  );
  assert.equal(result.state, 'verified');
  assert.equal(result.session_id, 'max-delivery-session-001');
  assert.deepEqual(officialCalls, [
    'campaign_gmv_max_info_get',
    'campaign_gmv_max_session_list_get',
    'campaign_gmv_max_session_get',
  ]);
  assert.equal(adminCalls.length, 1);
  assert.equal(adminCalls[0].toolName, 'campaign_gmv_max_session_create');
});
