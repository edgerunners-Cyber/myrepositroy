import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { closePool, getPool } from '../lib/postgres.mjs';
import { createMockTikTokAdsAdminClient } from '../lib/tiktok-ads-admin-client.mjs';
import {
  SG_ADS_BINDING,
  createApprovalRecord,
  createCashEvidence,
  createMonitorSnapshot,
  createPlanDraft,
  deriveOfficialMonitorObservations,
  executeApprovedPlan,
} from '../lib/tiktok-ads-workflow.mjs';
import { PostgresAdsWorkflowRepository } from '../lib/tiktok-ads-workflow-store.mjs';
import { runTikTokAdsWorkflowCli } from './tiktok-ads-workflow.mjs';

const planId = 'plan-postgres-smoke-001';
const stopPlanId = 'plan-postgres-stop-smoke-001';
const boostCreatePlanId = 'plan-postgres-boost-create-smoke-001';
const boostUpdatePlanId = 'plan-postgres-boost-update-smoke-001';
const boostDeletePlanId = 'plan-postgres-boost-delete-smoke-001';
const enablePlanId = 'plan-postgres-enable-smoke-001';
const deletePlanId = 'plan-postgres-delete-smoke-001';
const maxCreatePlanId = 'plan-postgres-max-create-smoke-001';
const maxUpdatePlanId = 'plan-postgres-max-update-smoke-001';
const maxDeletePlanId = 'plan-postgres-max-delete-smoke-001';
const controlUpdatePlanId =
  'plan-postgres-control-update-smoke-001';
const workflowPlanIds = [
  planId,
  stopPlanId,
  boostCreatePlanId,
  boostUpdatePlanId,
  boostDeletePlanId,
  enablePlanId,
  deletePlanId,
  maxCreatePlanId,
  maxUpdatePlanId,
  maxDeletePlanId,
  controlUpdatePlanId,
];
const approvalId = 'approval-postgres-smoke-001';
const campaignId = 'campaign-postgres-smoke-001';
const executionId = 'execution-postgres-smoke-001';
const boostSessionId = 'boost-session-postgres-smoke-001';
const maxSessionId = 'max-delivery-session-postgres-smoke-001';
const executionIds = [
  executionId,
  'execution-postgres-boost-create-smoke-001',
  'execution-postgres-boost-update-smoke-001',
  'execution-postgres-boost-delete-smoke-001',
  'execution-postgres-enable-smoke-001',
  'execution-postgres-delete-smoke-001',
  'execution-postgres-max-create-smoke-001',
  'execution-postgres-max-update-smoke-001',
  'execution-postgres-max-delete-smoke-001',
];
let nextExecutionIdIndex = 0;
const now = new Date('2026-12-24T00:05:00.000Z');
const periodEnd = '2026-12-30';
const businessDates = Array.from(
  { length: 7 },
  (_, index) =>
    new Date(Date.UTC(2026, 11, 24 + index)).toISOString().slice(0, 10),
);

function createSmokePlan() {
  return createPlanDraft({
    plan_id: planId,
    created_at: '2026-12-23T23:50:00.000Z',
    created_by: 'postgres-smoke',
    operation: 'gmv_max_create',
    request_id: '8811223344557801',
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
      campaign_name: 'SG-USD50-POSTGRES-SMOKE',
      roas_bid: 2.2,
      auto_budget: { auto_budget_enabled: false },
      promotion_days: { is_enabled: false },
      product_specific_type: 'CUSTOMIZED_PRODUCTS',
      product_video_specific_type: 'AUTO_SELECTION',
      item_group_ids: ['product-group-postgres-smoke'],
    },
  });
}

function createSmokeApproval(plan, overrides = {}) {
  return createApprovalRecord(plan, {
    approval_id: approvalId,
    approved_by: 'postgres-smoke-owner',
    approved_at: '2026-12-24T00:00:00.000Z',
    expires_at: '2026-12-25T00:00:00.000Z',
    approved_cap_minor: 5000,
    ...overrides,
  });
}

function createSmokeBoostPlan({
  planId: workflowPlanId,
  operation,
  requestId,
  parameters,
  plannedDays,
  cashCapMinor = 5000,
}) {
  return createPlanDraft({
    plan_id: workflowPlanId,
    created_at: '2026-12-23T23:55:00.000Z',
    created_by: 'postgres-smoke',
    operation,
    request_id: requestId,
    cash_cap_minor: cashCapMinor,
    ...(plannedDays === undefined ? {} : { planned_days: plannedDays }),
    target_campaign_id: campaignId,
    parameters,
  });
}

function createReadback(plan) {
  return {
    campaign_id: campaignId,
    advertiser_id: plan.advertiser_id,
    store_id: plan.store_id,
    store_authorized_bc_id: plan.store_authorized_bc_id,
    campaign_name: plan.parameters.campaign_name,
    budget: plan.parameters.budget,
    roas_bid: plan.parameters.roas_bid,
    operation_status: plan.expected_operation_status,
    auto_budget: { auto_budget_enabled: false },
    promotion_days: { is_enabled: false },
  };
}

function createBoostReadback(plan, overrides = {}) {
  return {
    advertiser_id: plan.advertiser_id,
    campaign_id: plan.target_campaign_id,
    session_id: plan.parameters.session_id ?? boostSessionId,
    bid_type: 'CREATIVE_NO_BID',
    item_id: plan.parameters.item_id ?? 'video-postgres-smoke-001',
    product_list:
      plan.parameters.product_list ?? [{ spu_id: 'spu-postgres-smoke-001' }],
    budget: plan.parameters.budget ?? 10,
    schedule_type: plan.parameters.schedule_type ?? 'SCHEDULE_FROM_NOW',
    ...overrides,
  };
}

function createMaxDeliveryReadback(plan, overrides = {}) {
  return {
    advertiser_id: plan.advertiser_id,
    campaign_id: plan.target_campaign_id,
    session_id: plan.parameters.session_id ?? maxSessionId,
    bid_type: 'NO_BID',
    product_list:
      plan.parameters.product_list ??
      [{ spu_id: 'spu-postgres-smoke-001' }],
    budget: plan.parameters.budget ?? 10,
    schedule_type:
      plan.parameters.schedule_type ?? 'SCHEDULE_START_END',
    schedule_start_time:
      plan.parameters.schedule_start_time ??
      '2026-12-25 00:00:00',
    schedule_end_time:
      plan.parameters.schedule_end_time ??
      '2026-12-30 00:00:00',
    ...overrides,
  };
}

function createOfficialSnapshot(businessDate) {
  const rawResponse = {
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
          },
        },
      ],
    },
  };
  const observations = deriveOfficialMonitorObservations({
    toolName: 'gmv_max_report_get',
    payload: rawResponse,
    campaignId,
    businessDate,
  });
  return createMonitorSnapshot({
    runId: `monitor-postgres-smoke-${businessDate}`,
    toolName: 'gmv_max_report_get',
    campaignId,
    businessDate,
    rawResponse,
    metrics: observations.metrics,
    dimensions: observations.dimensions,
    gaps: observations.gaps,
    sourceKind: 'test',
    capturedAt: `${businessDate}T23:50:00.000Z`,
  });
}

function createSmokeCashEvidence(businessDate, netSpendMinor) {
  return createCashEvidence({
    schema_version: 1,
    source_kind: 'tiktok_ads_billing_export',
    source_reference: `POSTGRES-SMOKE:${businessDate}`,
    source_file_sha256: crypto
      .createHash('sha256')
      .update(`postgres-smoke:${businessDate}`)
      .digest('hex'),
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    campaign_id: campaignId,
    business_date: businessDate,
    currency: 'USD',
    net_spend_minor: netSpendMinor,
    verified_by: 'postgres-smoke-owner',
    verified_at: '2026-12-31T01:00:00.000Z',
  });
}

async function workflowCounts(database) {
  const result = await database.query(
    `SELECT
       (SELECT count(*)::int FROM ad_workflow.plan
         WHERE plan_id = ANY($1::text[])) AS plans,
       (SELECT count(*)::int FROM ad_workflow.approval
         WHERE plan_id = ANY($1::text[])) AS approvals,
       (SELECT count(*)::int FROM ad_workflow.execution
         WHERE plan_id = ANY($1::text[])) AS executions,
       (SELECT count(*)::int FROM ad_workflow.monitor_snapshot
         WHERE campaign_id = $2) AS monitor_snapshots,
       (SELECT count(*)::int FROM ad_workflow.cash_evidence
         WHERE campaign_id = $2) AS cash_evidence,
       (SELECT count(*)::int FROM ad_workflow.daily_report
         WHERE campaign_id = $2) AS daily_reports,
       (SELECT count(*)::int FROM ad_workflow.weekly_report
         WHERE campaign_id = $2) AS weekly_reports,
       (SELECT count(*)::int FROM ad_workflow.control_request
         WHERE campaign_id = $2) AS control_requests,
       (SELECT count(*)::int FROM ad_workflow.control_review review
         JOIN ad_workflow.control_request request
           ON request.control_request_id = review.control_request_id
         WHERE request.campaign_id = $2) AS control_reviews,
       (SELECT count(*)::int FROM ad_workflow.audit_event
         WHERE plan_id = ANY($1::text[])) AS audit_events`,
    [workflowPlanIds, campaignId],
  );
  return result.rows[0];
}

async function runCreativeBoostSmoke(repository) {
  const createPlan = createSmokeBoostPlan({
    planId: boostCreatePlanId,
    operation: 'gmv_max_creative_boost_create',
    requestId: '8811223344557811',
    parameters: {
      bid_type: 'CREATIVE_NO_BID',
      product_list: [{ spu_id: 'spu-postgres-smoke-001' }],
      item_id: 'video-postgres-smoke-001',
      budget: 10,
      schedule_type: 'SCHEDULE_FROM_NOW',
    },
  });
  const createApproval = createSmokeApproval(createPlan, {
    approval_id: 'approval-postgres-boost-create-smoke-001',
  });
  await repository.savePlan(createPlan);
  await repository.saveApproval(createApproval);
  const createExecution = await executeApprovedPlan({
    plan: createPlan,
    approval: createApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_create');
      return { code: 0, data: { session_id: boostSessionId } };
    }),
    repository,
    readback: async () => createBoostReadback(createPlan),
    now,
  });
  assert.equal(createExecution.state, 'verified');
  assert.equal(createExecution.session_id, boostSessionId);
  assert.equal(createExecution.resent, false);

  const updatePlan = createSmokeBoostPlan({
    planId: boostUpdatePlanId,
    operation: 'gmv_max_creative_boost_update',
    requestId: '8811223344557812',
    parameters: {
      session_id: boostSessionId,
      budget: 12.5,
    },
  });
  const updateApproval = createSmokeApproval(updatePlan, {
    approval_id: 'approval-postgres-boost-update-smoke-001',
  });
  await repository.savePlan(updatePlan);
  await repository.saveApproval(updateApproval);
  const updateExecution = await executeApprovedPlan({
    plan: updatePlan,
    approval: updateApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_update');
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () => createBoostReadback(updatePlan),
    now,
  });
  assert.equal(updateExecution.state, 'verified');
  assert.equal(updateExecution.session_id, boostSessionId);
  assert.equal(updateExecution.resent, false);

  const deletePlan = createSmokeBoostPlan({
    planId: boostDeletePlanId,
    operation: 'gmv_max_creative_boost_delete',
    requestId: '8811223344557813',
    parameters: {
      session_id: boostSessionId,
    },
  });
  const deleteApproval = createSmokeApproval(deletePlan, {
    approval_id: 'approval-postgres-boost-delete-smoke-001',
  });
  await repository.savePlan(deletePlan);
  await repository.saveApproval(deleteApproval);
  const deleteExecution = await executeApprovedPlan({
    plan: deletePlan,
    approval: deleteApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_delete');
      assert.deepEqual(invocation.parameters, {
        advertiser_id: deletePlan.advertiser_id,
        session_id: boostSessionId,
      });
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () => ({
      advertiser_id: deletePlan.advertiser_id,
      campaign_id: deletePlan.target_campaign_id,
      session_id: boostSessionId,
      deleted: true,
    }),
    now,
  });
  assert.equal(deleteExecution.state, 'verified');
  assert.equal(deleteExecution.deleted, true);
  assert.equal(deleteExecution.resent, false);

  for (const workflowPlanId of [
    boostCreatePlanId,
    boostUpdatePlanId,
    boostDeletePlanId,
  ]) {
    const storedExecution = await repository.getExecutionByPlan(workflowPlanId);
    assert.equal(storedExecution.external_session_id, boostSessionId);
  }
}

async function runCompleteLifecycleSmoke(repository) {
  const lifecycleApproval = (plan, suffix) =>
    createSmokeApproval(plan, {
      approval_id: `approval-postgres-${suffix}-smoke-001`,
      approved_cap_minor: 10000,
    });

  const enablePlan = createPlanDraft({
    plan_id: enablePlanId,
    created_at: '2026-12-23T23:56:00.000Z',
    created_by: 'postgres-smoke',
    operation: 'gmv_max_enable',
    request_id: '8811223344557821',
    target_campaign_id: campaignId,
    cash_cap_minor: 10000,
    parameters: { expected_current_budget: 10 },
  });
  const enableApproval = lifecycleApproval(enablePlan, 'enable');
  await repository.savePlan(enablePlan);
  await repository.saveApproval(enableApproval);
  const enableExecution = await executeApprovedPlan({
    plan: enablePlan,
    approval: enableApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_status_update');
      assert.equal(invocation.parameters.operation_status, 'ENABLE');
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () => ({
      campaign_id: campaignId,
      advertiser_id: enablePlan.advertiser_id,
      store_id: enablePlan.store_id,
      store_authorized_bc_id: enablePlan.store_authorized_bc_id,
      operation_status: 'STATUS_DELIVERY_OK',
    }),
    now,
  });
  assert.equal(enableExecution.state, 'verified');

  const deletePlan = createPlanDraft({
    plan_id: deletePlanId,
    created_at: '2026-12-23T23:56:10.000Z',
    created_by: 'postgres-smoke',
    operation: 'gmv_max_delete',
    request_id: '8811223344557822',
    target_campaign_id: campaignId,
    cash_cap_minor: 10000,
    parameters: { confirmation: 'DELETE' },
  });
  const deleteApproval = lifecycleApproval(deletePlan, 'delete');
  await repository.savePlan(deletePlan);
  await repository.saveApproval(deleteApproval);
  const deleteExecution = await executeApprovedPlan({
    plan: deletePlan,
    approval: deleteApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_status_update');
      assert.equal(invocation.parameters.operation_status, 'DELETE');
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () => ({
      campaign_id: campaignId,
      advertiser_id: deletePlan.advertiser_id,
      store_id: deletePlan.store_id,
      store_authorized_bc_id: deletePlan.store_authorized_bc_id,
      operation_status: 'STATUS_DELETE',
    }),
    now,
  });
  assert.equal(deleteExecution.state, 'verified');

  const maxCreatePlan = createSmokeBoostPlan({
    planId: maxCreatePlanId,
    operation: 'gmv_max_max_delivery_create',
    requestId: '8811223344557831',
    plannedDays: 2,
    cashCapMinor: 10000,
    parameters: {
      bid_type: 'NO_BID',
      product_list: [{ spu_id: 'spu-postgres-smoke-001' }],
      budget: 10,
      schedule_type: 'SCHEDULE_START_END',
      schedule_start_time: '2026-12-25 00:00:00',
      schedule_end_time: '2026-12-30 00:00:00',
    },
  });
  const maxCreateApproval = lifecycleApproval(maxCreatePlan, 'max-create');
  await repository.savePlan(maxCreatePlan);
  await repository.saveApproval(maxCreateApproval);
  const maxCreateExecution = await executeApprovedPlan({
    plan: maxCreatePlan,
    approval: maxCreateApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_create');
      assert.equal(invocation.parameters.session.bid_type, 'NO_BID');
      return { code: 0, data: { session_id: maxSessionId } };
    }),
    repository,
    readback: async () =>
      createMaxDeliveryReadback(maxCreatePlan, {
        session_id: maxSessionId,
      }),
    now,
  });
  assert.equal(maxCreateExecution.state, 'verified');
  assert.equal(maxCreateExecution.session_id, maxSessionId);

  const maxUpdatePlan = createSmokeBoostPlan({
    planId: maxUpdatePlanId,
    operation: 'gmv_max_max_delivery_update',
    requestId: '8811223344557832',
    cashCapMinor: 10000,
    parameters: { session_id: maxSessionId, budget: 12 },
  });
  const maxUpdateApproval = lifecycleApproval(maxUpdatePlan, 'max-update');
  await repository.savePlan(maxUpdatePlan);
  await repository.saveApproval(maxUpdateApproval);
  const maxUpdateExecution = await executeApprovedPlan({
    plan: maxUpdatePlan,
    approval: maxUpdateApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_update');
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () =>
      createMaxDeliveryReadback(maxUpdatePlan, {
        session_id: maxSessionId,
        budget: 12,
      }),
    now,
  });
  assert.equal(maxUpdateExecution.state, 'verified');

  const maxDeletePlan = createSmokeBoostPlan({
    planId: maxDeletePlanId,
    operation: 'gmv_max_max_delivery_delete',
    requestId: '8811223344557833',
    cashCapMinor: 10000,
    parameters: { session_id: maxSessionId },
  });
  const maxDeleteApproval = lifecycleApproval(maxDeletePlan, 'max-delete');
  await repository.savePlan(maxDeletePlan);
  await repository.saveApproval(maxDeleteApproval);
  const maxDeleteExecution = await executeApprovedPlan({
    plan: maxDeletePlan,
    approval: maxDeleteApproval,
    adminClient: createMockTikTokAdsAdminClient(async (invocation) => {
      assert.equal(invocation.toolName, 'campaign_gmv_max_session_delete');
      return { code: 0, data: {} };
    }),
    repository,
    readback: async () => ({
      advertiser_id: maxDeletePlan.advertiser_id,
      campaign_id: maxDeletePlan.target_campaign_id,
      session_id: maxSessionId,
      deleted: true,
    }),
    now,
  });
  assert.equal(maxDeleteExecution.state, 'verified');
  assert.equal(maxDeleteExecution.deleted, true);
}

async function runSmoke() {
  const pool = getPool();
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const repository = new PostgresAdsWorkflowRepository({
      idFactory: () => {
        const nextExecutionId = executionIds[nextExecutionIdIndex];
        nextExecutionIdIndex += 1;
        if (!nextExecutionId) {
          throw new Error('PostgreSQL smoke execution ID sequence exhausted');
        }
        return nextExecutionId;
      },
      database: client,
      transaction: async (work) => work(client),
    });

    const plan = createSmokePlan();
    const approval = createSmokeApproval(plan);
    await repository.savePlan(plan);
    await repository.saveApproval(approval);

    const execution = await executeApprovedPlan({
      plan,
      approval,
      adminClient: createMockTikTokAdsAdminClient(async () => ({
        code: 0,
        data: { campaign_id: campaignId },
      })),
      repository,
      readback: async () => createReadback(plan),
      now,
    });
    assert.equal(execution.state, 'verified');
    assert.equal(execution.resent, false);

    const amounts = [700, 700, 700, 700, 700, 700, 800];
    for (let index = 0; index < businessDates.length; index += 1) {
      const businessDate = businessDates[index];
      const recordedSnapshot = await repository.recordMonitorSnapshot(
        createOfficialSnapshot(businessDate),
      );
      assert.equal(recordedSnapshot.tool_name, 'gmv_max_report_get');
      await repository.saveCashEvidence(
        createSmokeCashEvidence(businessDate, amounts[index]),
      );
      const monitorRows = await repository.listMonitorSnapshotsForDay({
        advertiserId: plan.advertiser_id,
        campaignId,
        businessDate,
      });
      assert.equal(
        monitorRows.length,
        1,
        JSON.stringify({ businessDate, monitorRows }),
      );
      const daily = await runTikTokAdsWorkflowCli(
        [
          'daily-report',
          '--plan',
          planId,
          '--business-date',
          businessDate,
          '--created-by',
          'postgres-smoke',
        ],
        { repository },
      );
      assert.equal(
        daily.decision,
        'continue_monitoring',
        JSON.stringify({
          business_date: daily.business_date,
          gaps: daily.gaps,
          guardrail: daily.guardrail,
          cash_reconciliation: daily.cash_reconciliation,
          monitorRows,
        }),
      );
      if (index === 0) {
        await runCreativeBoostSmoke(repository);
      }
    }
    await runCompleteLifecycleSmoke(repository);

    const weekly = await runTikTokAdsWorkflowCli(
      [
        'weekly-report',
        '--plan',
        planId,
        '--period-end',
        periodEnd,
      ],
      { repository },
    );
    assert.equal(weekly.decision, 'stop_required');
    assert.equal(weekly.cash_reconciliation.status, 'verified_complete');
    assert.equal(weekly.cash_reconciliation.verified_total_minor, 5000);

    const request = await runTikTokAdsWorkflowCli(
      [
        'control-request',
        '--plan',
        planId,
        '--campaign-id',
        campaignId,
        '--weekly-report',
        weekly.weekly_report_id,
        '--action',
        'prepare_stop',
        '--rationale',
        'PostgreSQL rollback smoke verification',
        '--requested-by',
        'postgres-smoke',
      ],
      { repository },
    );
    assert.equal(request.approval_is_write_authorization, false);

    const review = await runTikTokAdsWorkflowCli(
      [
        'control-review',
        '--request',
        request.control_request_id,
        '--decision',
        'approve',
        '--reviewed-by',
        'postgres-smoke-owner',
        '--note',
        'Database rollback smoke only',
        '--review-id',
        'review-postgres-smoke-001',
        '--stop-plan-id',
        stopPlanId,
        '--stop-request-id',
        '8811223344557802',
      ],
      { repository },
    );
    assert.equal(review.stop_plan.created, true);
    assert.equal(review.stop_plan.planned_operation_status, 'STATUS_DISABLE');

    const updateRequest = await runTikTokAdsWorkflowCli(
      [
        'control-request',
        '--plan',
        planId,
        '--campaign-id',
        campaignId,
        '--weekly-report',
        weekly.weekly_report_id,
        '--action',
        'decrease_budget',
        '--parameters',
        '{"daily_budget_minor":700}',
        '--rationale',
        'PostgreSQL rollback update materialization smoke',
        '--requested-by',
        'postgres-smoke',
      ],
      { repository },
    );
    const updateReview = await runTikTokAdsWorkflowCli(
      [
        'control-review',
        '--request',
        updateRequest.control_request_id,
        '--decision',
        'approve',
        '--reviewed-by',
        'postgres-smoke-owner',
        '--note',
        'Database rollback update draft only',
        '--review-id',
        'review-postgres-update-smoke-001',
        '--update-plan-id',
        controlUpdatePlanId,
        '--update-request-id',
        '8811223344557803',
      ],
      { repository },
    );
    assert.equal(updateReview.update_plan.created, true);
    assert.equal(updateReview.update_plan.operation, 'gmv_max_update');
    assert.deepEqual(updateReview.update_plan.parameters, {
      budget: 7,
      expected_current_budget: 10,
    });

    const counts = await workflowCounts(client);
    assert.deepEqual(
      {
        plans: counts.plans,
        approvals: counts.approvals,
        executions: counts.executions,
        monitor_snapshots: counts.monitor_snapshots,
        cash_evidence: counts.cash_evidence,
        daily_reports: counts.daily_reports,
        weekly_reports: counts.weekly_reports,
        control_requests: counts.control_requests,
        control_reviews: counts.control_reviews,
      },
      {
        plans: 11,
        approvals: 9,
        executions: 9,
        monitor_snapshots: 7,
        cash_evidence: 7,
        daily_reports: 7,
        weekly_reports: 1,
        control_requests: 2,
        control_reviews: 2,
      },
    );
    assert.ok(counts.audit_events >= 5);

    await client.query('ROLLBACK');
    transactionOpen = false;
    const leftovers = await workflowCounts(pool);
    assert.deepEqual(leftovers, {
      plans: 0,
      approvals: 0,
      executions: 0,
      monitor_snapshots: 0,
      cash_evidence: 0,
      daily_reports: 0,
      weekly_reports: 0,
      control_requests: 0,
      control_reviews: 0,
      audit_events: 0,
    });

    return {
      ok: true,
      transaction: 'rolled_back',
      persisted_rows_after_rollback: 0,
      exercised: {
        plan_and_approval: true,
        idempotent_verified_execution: true,
        official_read_only_monitor: true,
        verified_cash_reconciliation: true,
        daily_and_weekly_reports: true,
        non_write_control_review: true,
        disable_plan_draft: true,
        creative_boost_create_update_delete: true,
        campaign_enable_delete: true,
        max_delivery_create_update_delete: true,
        approved_control_update_materialization: true,
      },
      in_transaction_counts: counts,
      external_side_effect: 'none',
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'PostgreSQL workflow smoke failed and rollback also failed',
        );
      }
    }
    throw error;
  } finally {
    client.release();
    await closePool();
  }
}

const result = await runSmoke();
process.stdout.write(`${JSON.stringify(result)}\n`);
