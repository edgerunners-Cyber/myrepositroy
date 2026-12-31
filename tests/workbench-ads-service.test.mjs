import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SG_ADS_BINDING,
  createPlanDraft,
  validatePlan,
} from '../lib/tiktok-ads-workflow.mjs';
import {
  WorkbenchAdsError,
  WorkbenchAdsService,
  normalizeAdsPlanChanges,
} from '../workbench/ads-service.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER = {
  memberId: MEMBER_ID,
  active: true,
  displayName: 'Reviewer',
};
const NOW = new Date('2026-12-31T08:00:00.000Z');

function updatePlan(overrides = {}) {
  return createPlanDraft({
    plan_id: 'plan-update-001',
    created_at: '2026-12-31T07:00:00.000Z',
    created_by: 'ads-tester',
    operation: 'gmv_max_update',
    request_id: '8811223344556677',
    cash_cap_minor: 5000,
    planned_days: 0,
    target_campaign_id: 'campaign-001',
    parameters: {
      budget: 10,
      roas_bid: 2.2,
    },
    ...overrides,
  });
}

function storedRow(plan, state = 'draft') {
  return {
    ...structuredClone(plan),
    plan_sha256: validatePlan(plan).plan_sha256,
    state,
    updated_at: plan.created_at,
  };
}

class FakeRepository {
  constructor(plans = []) {
    this.plans = new Map(plans.map((plan) => [plan.plan_id, storedRow(plan)]));
    this.approvals = [];
  }

  async getStoredPlan(planId) {
    return this.plans.get(planId) ?? null;
  }

  async savePlan(plan) {
    const row = storedRow(plan, 'draft');
    this.plans.set(plan.plan_id, row);
    return row;
  }

  async saveApproval(approval) {
    this.approvals.push(structuredClone(approval));
    const plan = this.plans.get(approval.plan_id);
    if (plan) plan.state = 'approved';
    return structuredClone(approval);
  }
}

class FakeClient {
  constructor() {
    this.reviews = new Map();
    this.queries = [];
  }

  async query(sql, parameters = []) {
    this.queries.push({ sql, parameters });
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM workflow_platform.member')) {
      return {
        rows: [{ active: parameters[0] === MEMBER_ID }],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT decision') && sql.includes('plan_review')) {
      const decision = this.reviews.get(parameters[0]);
      return {
        rows: decision ? [{ decision }] : [],
        rowCount: decision ? 1 : 0,
      };
    }
    if (sql.includes('INSERT INTO ad_workflow.plan_review')) {
      const [planId, planSha256, reviewer, comment, changes, replacement] =
        parameters;
      const decision = sql.includes("'rejected'")
        ? 'rejected'
        : 'changes_requested';
      this.reviews.set(planId, decision);
      this.lastReview = {
        decision,
        planId,
        planSha256,
        reviewer,
        comment,
        changes: decision === 'rejected' ? {} : JSON.parse(changes),
        replacement,
      };
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
}

class FakePool {
  constructor({
    plans = [],
    client = new FakeClient(),
  } = {}) {
    this.plans = plans;
    this.client = client;
    this.queries = [];
  }

  async query(sql, parameters = []) {
    this.queries.push({ sql, parameters });
    if (sql.includes('FROM ad_workflow.plan p')) {
      return {
        rows: this.plans.map((plan) => ({
          ...storedRow(plan),
          review_decision: null,
          review_comment: null,
          requested_changes: {},
          replacement_plan_id: null,
          reviewer_member_id: null,
          review_created_at: null,
          reviewer_name: null,
        })),
        rowCount: this.plans.length,
      };
    }
    if (sql.includes('GROUP BY state')) {
      return {
        rows: [
          { state: 'draft', plans: 2 },
          { state: 'approved', plans: 1 },
          { state: 'verified', plans: 3 },
        ],
      };
    }
    if (sql.includes('FROM ad_workflow.monitor_snapshot')) {
      return {
        rows: [{
          monitoring_run_id: 'monitor-001',
          campaign_id: 'campaign-001',
          business_date: '2026-12-30',
          source_kind: 'official_mcp',
          captured_at: '2026-12-31T07:30:00.000Z',
        }],
      };
    }
    if (sql.includes('FROM ad_workflow.daily_report')) {
      return {
        rows: [{
          report_id: 'daily-001',
          campaign_id: 'campaign-001',
          business_date: '2026-12-30',
          decision: 'HOLD',
          observed_cash_spend_minor: 123,
          created_at: '2026-12-31T07:31:00.000Z',
        }],
      };
    }
    if (sql.includes('FROM ad_workflow.weekly_report')) {
      return {
        rows: [{
          weekly_report_id: 'weekly-001',
          campaign_id: 'campaign-001',
          period_start: '2026-12-22',
          period_end: '2026-12-28',
          created_at: '2026-12-31T07:32:00.000Z',
        }],
      };
    }
    if (sql.includes('FROM ad_workflow.control_request')) {
      return {
        rows: [{
          control_request_id: 'control-001',
          action: 'hold',
          campaign_id: 'campaign-001',
          materialized_stop_plan_id: null,
          created_at: '2026-12-31T07:33:00.000Z',
        }],
      };
    }
    return { rows: [], rowCount: 0 };
  }
}

function createService({
  plans = [updatePlan()],
  repository = new FakeRepository(plans),
  client = new FakeClient(),
  pool = new FakePool({ plans, client }),
} = {}) {
  const service = new WorkbenchAdsService({
    pool,
    repository,
    transaction: async (work) => work(client),
    clock: () => NOW,
    id: (() => {
      let next = 1;
      return () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(next++).padStart(12, '0')}`;
    })(),
  });
  return { service, repository, client, pool };
}

test('Ads change normalization rejects credential fields and accepts safe parameters', () => {
  assert.deepEqual(
    normalizeAdsPlanChanges({
      cash_cap_minor: 6000,
      parameters: { budget: 12, roas_bid: 2.5 },
    }),
    {
      cash_cap_minor: 6000,
      parameters: { budget: 12, roas_bid: 2.5 },
    },
  );
  assert.throws(
    () => normalizeAdsPlanChanges({ parameters: { access_token: 'x' } }),
    (error) => error instanceof WorkbenchAdsError
      && error.code === 'WORKBENCH_ADS_PARAMETER_FIELD_FORBIDDEN',
  );
  assert.throws(
    () => normalizeAdsPlanChanges({ campaign_name: 'outside whitelist' }),
    /Unsupported Ads plan change field/u,
  );
});

test('pending Ads review DTO excludes non-whitelisted sensitive parameters', async () => {
  const plan = updatePlan();
  const row = {
    ...storedRow(plan),
    parameters: {
      ...plan.parameters,
      access_token: 'must-not-leak',
    },
    review_decision: null,
  };
  const pool = new FakePool();
  pool.query = async () => ({ rows: [row], rowCount: 1 });
  const service = new WorkbenchAdsService({
    pool,
    repository: new FakeRepository(),
  });
  const [dto] = await service.listPendingReviews();
  assert.equal(dto.planId, plan.plan_id);
  assert.equal(dto.requiresApproval, true);
  assert.equal(dto.parameters.budget, 10);
  assert.equal(Object.hasOwn(dto.parameters, 'access_token'), false);
  assert.equal(dto.externalWrites, 0);
});

test('Ads approval creates exact approval only and never executes', async () => {
  const { service, repository, client } = createService();
  const result = await service.approvePlan({
    member: MEMBER,
    planId: 'plan-update-001',
    expiresInHours: 24,
  });
  assert.equal(result.approved, true);
  assert.equal(result.executionState, 'approval_only_not_executed');
  assert.equal(result.externalWrites, 0);
  assert.equal(result.approvedBy, MEMBER_ID);
  assert.equal(repository.approvals.length, 1);
  assert.equal(repository.approvals[0].approved_cap_minor, 5000);
  assert.equal(repository.plans.get('plan-update-001').state, 'approved');
  assert.equal(client.queries.some((query) =>
    query.sql.toLowerCase().includes('execute')), false);
});

test('Ads changes create a new exact plan and preserve the original', async () => {
  const original = updatePlan();
  const { service, repository, client } = createService({
    plans: [original],
  });
  const originalSha = validatePlan(original).plan_sha256;
  const result = await service.revisePlan({
    member: MEMBER,
    planId: original.plan_id,
    comment: '降低预算并提高目标 ROAS',
    changes: {
      cash_cap_minor: 6000,
      parameters: { budget: 8, roas_bid: 2.5 },
    },
  });
  assert.equal(result.decision, 'changes_requested');
  assert.ok(result.replacementPlanId);
  assert.notEqual(result.replacementPlanId, original.plan_id);
  assert.equal(repository.plans.get(original.plan_id).plan_sha256, originalSha);
  const replacement = repository.plans.get(result.replacementPlanId);
  assert.equal(replacement.parameters.budget, 8);
  assert.equal(replacement.parameters.roas_bid, 2.5);
  assert.equal(replacement.cash_cap_minor, 6000);
  assert.equal(replacement.created_by, MEMBER_ID);
  assert.equal(client.lastReview.replacement, result.replacementPlanId);
  assert.equal(result.externalWrites, 0);
});

test('Ads changes without field edits records review only', async () => {
  const original = updatePlan();
  const { service, repository, client } = createService({
    plans: [original],
  });
  const result = await service.revisePlan({
    member: MEMBER,
    planId: original.plan_id,
    comment: '先补充投放理由与预算依据',
    changes: {},
  });
  assert.equal(result.replacementPlanId, null);
  assert.equal(repository.plans.size, 1);
  assert.equal(client.lastReview.decision, 'changes_requested');
  assert.deepEqual(client.lastReview.changes, {});
});

test('Ads rejection is recorded without mutating or deleting the draft plan', async () => {
  const original = updatePlan();
  const { service, repository, client } = createService({
    plans: [original],
  });
  const result = await service.rejectPlan({
    member: MEMBER,
    planId: original.plan_id,
    comment: '当前不建议投放',
  });
  assert.equal(result.decision, 'rejected');
  assert.equal(client.lastReview.decision, 'rejected');
  assert.equal(repository.plans.get(original.plan_id).state, 'draft');
  assert.equal(result.externalWrites, 0);
});

test('workbench prepares a Campaign create draft without approval or execution', async () => {
  const { service, repository } = createService({ plans: [] });
  const result = await service.preparePlan({
    member: MEMBER,
    featureCode: 'ads.new_campaign',
    values: {
      budget: 10,
      plannedDays: 5,
      cashCapMinor: 5000,
      roasBid: 2.2,
      campaignName: 'SG-WORKBENCH-CREATE',
      productId: 'product-group-001',
    },
  });
  assert.equal(result.state, 'draft');
  assert.equal(result.operation, 'gmv_max_create');
  assert.equal(result.requiresApproval, true);
  assert.equal(result.externalWrites, 0);
  const stored = repository.plans.get(result.planId);
  assert.ok(stored);
  assert.equal(stored.state, 'draft');
  assert.equal(stored.parameters.item_group_ids[0], 'product-group-001');
  assert.equal(stored.parameters.auto_budget.auto_budget_enabled, false);
  assert.equal(stored.parameters.promotion_days.is_enabled, false);
  assert.equal(validatePlan(stored).valid, true);
});

test('workbench prepares budget and ROAS adjustment drafts for approval', async () => {
  const { service, repository } = createService({ plans: [] });
  const result = await service.preparePlan({
    member: MEMBER,
    featureCode: 'ads.adjust_campaign',
    values: {
      action: 'campaign_update',
      campaignId: 'campaign-001',
      budget: 12,
      roasBid: 2.6,
      cashCapMinor: 6000,
    },
  });
  assert.equal(result.operation, 'gmv_max_update');
  const stored = repository.plans.get(result.planId);
  assert.equal(stored.target_campaign_id, 'campaign-001');
  assert.equal(stored.parameters.budget, 12);
  assert.equal(stored.parameters.roas_bid, 2.6);
  assert.equal(stored.state, 'draft');
});

test('Ads overview returns safe operational status counters and latest summaries', async () => {
  const { service } = createService();
  const overview = await service.overview();
  assert.equal(overview.counts.totalPlans, 6);
  assert.equal(overview.counts.draftPlans, 2);
  assert.equal(overview.latestMonitor.campaignId, 'campaign-001');
  assert.equal(overview.latestDailyReport.decision, 'HOLD');
  assert.equal(overview.latestWeeklyReport.periodEnd, '2026-12-28');
  assert.equal(overview.latestControlRequest.action, 'hold');
  assert.equal(overview.externalWrites, 0);
});
