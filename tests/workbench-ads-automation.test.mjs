import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SG_ADS_BINDING,
  createPlanDraft,
  validatePlan,
} from '../lib/tiktok-ads-workflow.mjs';
import { WorkbenchAdsService } from '../workbench/ads-service.mjs';
import { runAdsPlanAutomation } from '../scripts/run-ads-plan-automation.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER = {
  memberId: MEMBER_ID,
  active: true,
  displayName: 'Owner',
};
const NOW = new Date('2026-12-31T08:00:00.000Z');

function createCampaignPlan(overrides = {}) {
  return createPlanDraft({
    plan_id: 'plan-create-001',
    created_at: '2026-12-31T07:00:00.000Z',
    created_by: MEMBER_ID,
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
      schedule_start_time: '2026-12-31 09:00:00',
      schedule_end_time: '2027-01-05 09:00:00',
      campaign_name: 'SG-AUTOMATION-TEST',
      roas_bid: 2.2,
      auto_budget: { auto_budget_enabled: false },
      promotion_days: { is_enabled: false },
      product_specific_type: 'CUSTOMIZED_PRODUCTS',
      product_video_specific_type: 'AUTO_SELECTION',
      item_group_ids: ['product-group-001'],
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
    const row = storedRow(plan);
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
      return { rows: [{ active: parameters[0] === MEMBER_ID }], rowCount: 1 };
    }
    if (sql.includes('SELECT decision') && sql.includes('plan_review')) {
      const decision = this.reviews.get(parameters[0]);
      return {
        rows: decision ? [{ decision }] : [],
        rowCount: decision ? 1 : 0,
      };
    }
    if (sql.includes('INSERT INTO ad_workflow.plan_review')) {
      this.reviews.set(parameters[0], 'changes_requested');
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
}

class FakePool {
  constructor(client) {
    this.client = client;
    this.queries = [];
  }

  async connect() {
    return this.client;
  }

  async query(sql, parameters = []) {
    this.queries.push({ sql, parameters });
    if (sql.includes('INSERT INTO ad_workflow.plan_automation')) {
      return {
        rows: [{ plan_id: parameters[0] }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 1 };
  }
}

function createService({
  plan = createCampaignPlan(),
  executePlan,
  monitorPlan,
} = {}) {
  const client = new FakeClient();
  const repository = new FakeRepository(plan ? [plan] : []);
  const pool = new FakePool(client);
  const executionCalls = [];
  const monitorCalls = [];
  let nextId = 1;
  const service = new WorkbenchAdsService({
    pool,
    repository,
    transaction: async (work) => work(client),
    clock: () => NOW,
    id: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(nextId++).padStart(12, '0')}`,
    executePlan: async (input) => {
      executionCalls.push(input);
      if (executePlan) return executePlan(input);
      return {
        state: 'verified',
        execution_id: 'execution-001',
        campaign_id: 'campaign-001',
      };
    },
    monitorPlan: async (input) => {
      monitorCalls.push(input);
      if (monitorPlan) return monitorPlan(input);
      return { command: 'monitor-cycle', decision: 'HOLD' };
    },
  });
  return {
    service,
    repository,
    pool,
    executionCalls,
    monitorCalls,
  };
}

test('approve and deploy executes the exact plan once then monitors immediately', async () => {
  const plan = createCampaignPlan();
  const fixture = createService({ plan });
  const result = await fixture.service.approveAndDeployPlan({
    member: MEMBER,
    planId: plan.plan_id,
    approvalNote: '同意，先观察七天',
    instructions: {
      monitorEnabled: true,
      monitorHourSgt: 7,
      reviewDays: 7,
      notes: '每天检查现金和 ROI',
      stopOnCashCap: true,
    },
  });
  assert.equal(result.approved, true);
  assert.equal(result.targetPlanId, plan.plan_id);
  assert.equal(result.revised, false);
  assert.equal(result.execution.state, 'verified');
  assert.equal(result.execution.retryAllowed, false);
  assert.equal(result.externalWrites, 1);
  assert.equal(result.monitor.state, 'succeeded');
  assert.equal(result.monitor.businessDate, '2026-12-31');
  assert.equal(fixture.executionCalls.length, 1);
  assert.equal(fixture.executionCalls[0].planId, plan.plan_id);
  assert.equal(fixture.monitorCalls.length, 1);
  assert.equal(fixture.monitorCalls[0].instructions.stopOnCashCap, true);
  assert.equal(fixture.repository.plans.get(plan.plan_id).state, 'approved');
  assert.ok(fixture.pool.queries.some((query) =>
    query.sql.includes('INSERT INTO ad_workflow.plan_automation')));
  const monitorWrite = fixture.pool.queries.find((query) =>
    query.sql.includes('UPDATE ad_workflow.plan_automation'));
  assert.ok(monitorWrite);
  assert.equal(monitorWrite.parameters[1], '2026-12-31');
  assert.equal(monitorWrite.parameters[3], null);
  assert.match(monitorWrite.sql, /WHEN \$4::text IS NULL THEN 0/u);
});

test('approval-time changes create a replacement and deploy that exact replacement', async () => {
  const original = createCampaignPlan();
  const fixture = createService({ plan: original });
  const result = await fixture.service.approveAndDeployPlan({
    member: MEMBER,
    planId: original.plan_id,
    approvalNote: '预算降到 8，ROAS 提到 2.5',
    changes: {
      cash_cap_minor: 5000,
      parameters: { budget: 8, roas_bid: 2.5 },
    },
    instructions: { monitorEnabled: true, reviewDays: 7 },
  });
  assert.equal(result.revised, true);
  assert.equal(result.originalPlanId, original.plan_id);
  assert.notEqual(result.targetPlanId, original.plan_id);
  assert.equal(result.execution.state, 'verified');
  assert.equal(fixture.executionCalls[0].planId, result.targetPlanId);
  const replacement = fixture.repository.plans.get(result.targetPlanId);
  assert.equal(replacement.parameters.budget, 8);
  assert.equal(replacement.parameters.roas_bid, 2.5);
  assert.equal(replacement.state, 'approved');
  assert.equal(fixture.repository.plans.get(original.plan_id).state, 'draft');
});

test('unknown execution outcome never retries and never starts monitoring', async () => {
  const plan = createCampaignPlan();
  const fixture = createService({
    plan,
    executePlan: async () => ({
      state: 'unknown',
      execution_id: 'execution-unknown',
      resent: false,
      error: { code: 'TRANSPORT_TIMEOUT' },
    }),
  });
  const result = await fixture.service.approveAndDeployPlan({
    member: MEMBER,
    planId: plan.plan_id,
    instructions: { monitorEnabled: true },
  });
  assert.equal(result.execution.state, 'unknown');
  assert.equal(result.execution.retryAllowed, false);
  assert.equal(result.externalWriteAttempted, true);
  assert.equal(result.monitor.state, 'skipped');
  assert.equal(fixture.monitorCalls.length, 0);
});

test('monitor failure does not undo or retry the verified ad execution', async () => {
  const plan = createCampaignPlan();
  const fixture = createService({
    plan,
    monitorPlan: async () => {
      const error = new Error('report readback timeout');
      error.code = 'OFFICIAL_REPORT_TIMEOUT';
      throw error;
    },
  });
  const result = await fixture.service.approveAndDeployPlan({
    member: MEMBER,
    planId: plan.plan_id,
    instructions: { monitorEnabled: true },
  });
  assert.equal(result.execution.state, 'verified');
  assert.equal(result.monitor.state, 'failed');
  assert.equal(result.monitor.errorCode, 'OFFICIAL_REPORT_TIMEOUT');
  assert.equal(result.externalWrites, 1);
  assert.equal(fixture.executionCalls.length, 1);
  assert.ok(fixture.pool.queries.some((query) =>
    query.sql.includes('UPDATE ad_workflow.plan_automation')
    && query.parameters[3] === 'OFFICIAL_REPORT_TIMEOUT'));
  const monitorWrite = fixture.pool.queries.find((query) =>
    query.sql.includes('UPDATE ad_workflow.plan_automation'));
  assert.match(monitorWrite.sql, /ELSE failure_count \+ 1/u);
});

function automationPool(rows) {
  const updates = [];
  return {
    updates,
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('pg_try_advisory_lock')) {
            return { rows: [{ locked: true }] };
          }
          if (sql.includes('pg_advisory_unlock')) {
            return { rows: [{ 'pg_advisory_unlock': true }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
    async query(sql, parameters = []) {
      if (sql.includes('FROM ad_workflow.plan_automation')) {
        return { rows };
      }
      if (sql.includes('UPDATE ad_workflow.plan_automation')) {
        updates.push({ sql, parameters });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('automation worker monitors due verified plans once per business date', async () => {
  const calls = [];
  const pool = automationPool([{
    plan_id: 'plan-create-001',
    monitor_hour_sgt: 7,
    last_business_date: null,
    failure_count: 0,
    state: 'verified',
  }]);
  const result = await runAdsPlanAutomation({
    pool,
    now: NOW,
    monitorPlan: async (input) => {
      calls.push(input);
      return { decision: 'HOLD' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.succeededCount, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].businessDate, '2026-12-31');
  assert.equal(result.externalWrites, 0);
  assert.ok(pool.updates.some((update) =>
    update.parameters[1] === '2026-12-31'));
});

test('automation worker skips duplicate same-day monitoring and advances schedule', async () => {
  const calls = [];
  const pool = automationPool([{
    plan_id: 'plan-create-001',
    monitor_hour_sgt: 7,
    last_business_date: '2026-12-31',
    failure_count: 0,
    state: 'verified',
  }]);
  const result = await runAdsPlanAutomation({
    pool,
    now: NOW,
    monitorPlan: async (input) => {
      calls.push(input);
      return { decision: 'HOLD' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.succeededCount, 0);
  assert.equal(calls.length, 0);
  assert.equal(result.results[0].state, 'already_monitored');
  assert.ok(pool.updates.some((update) =>
    update.sql.includes('next_monitor_at')));
});
