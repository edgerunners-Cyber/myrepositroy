import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DeepSeekClientError,
  readDeepSeekKey,
  requestDeepSeekJson,
} from '../lib/ai/deepseek-json-client.mjs';
import {
  analyzeAdsPlanWithAI,
  buildAdsAiFollowUpPlanRequest,
  buildAdsAiInput,
  validateAdsAiDecision,
} from '../workbench/ads-ai-analyst.mjs';
import { runAdsPlanAutomation } from '../scripts/run-ads-plan-automation.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-31T08:00:00.000Z');

function context() {
  return {
    businessDate: '2026-12-31',
    plan: {
      plan_id: 'plan-create-001',
      operation: 'gmv_max_create',
      currency: 'USD',
      cash_cap_minor: 5000,
      planned_days: 5,
      parameters: {
        budget: 10,
        roas_bid: 2.2,
        campaign_name: 'SG-AI-TEST',
        schedule_type: 'SCHEDULE_START_END',
        item_group_ids: ['product-group-001'],
      },
      state: 'verified',
      target_campaign_id: null,
      plan_sha256: 'a'.repeat(64),
      created_at: '2026-12-31T07:00:00.000Z',
    },
    automation: {
      review_days: 7,
      monitor_hour_sgt: 7,
      approval_note: '连续观察三天，现金触线时生成止损建议',
      instructions: {
        stopOnCashCap: true,
        stopOnZeroDelivery: true,
        notes: '不要因为单日波动立刻调预算',
      },
      created_by_member_id: MEMBER_ID,
    },
    execution: {
      execution_id: 'execution-001',
      state: 'verified',
      external_campaign_id: 'campaign-001',
      external_session_id: null,
      recorded_spend_minor: 0,
      created_at: '2026-12-31T07:05:00.000Z',
      updated_at: '2026-12-31T07:06:00.000Z',
    },
    latestMonitor: {
      business_date: '2026-12-31',
      captured_at: '2026-12-31T07:10:00.000Z',
      source_kind: 'official_mcp',
      raw_response_sha256: 'b'.repeat(64),
      metrics: {
        cost: 18.5,
        orders: 7,
        gross_revenue: 52,
        roi: 2.81,
        net_cost: 18.5,
      },
      dimensions: { campaign_id: 'campaign-001' },
      gaps: [],
    },
    latestDailyReport: {
      business_date: '2026-12-31',
      decision: 'HOLD',
      observed_cash_spend_minor: null,
      report: {
        guardrail: { decision: 'HOLD', external_action: 'none' },
        reasons: ['ROI_ABOVE_TARGET'],
        gaps: ['verified_cash_missing'],
        cash_reconciliation: { status: 'missing' },
        observed_metrics: { roi: 2.81, gross_revenue: 52, cost: 18.5 },
      },
      created_at: '2026-12-31T07:11:00.000Z',
    },
    history: [
      {
        businessDate: '2026-12-30',
        monitor: {
          business_date: '2026-12-30',
          captured_at: '2026-12-30T07:10:00.000Z',
          source_kind: 'official_mcp',
          metrics: { cost: 15, orders: 5, gross_revenue: 39, roi: 2.6 },
          dimensions: {},
          gaps: [],
        },
        dailyReport: {
          business_date: '2026-12-30',
          decision: 'HOLD',
          observed_cash_spend_minor: null,
          report: { gaps: ['verified_cash_missing'] },
          created_at: '2026-12-30T07:11:00.000Z',
        },
      },
    ],
  };
}

function decision(overrides = {}) {
  return {
    decision: 'increase_budget',
    confidence: 0.82,
    summary: 'ROI 连续高于目标，可小幅提高日预算并保持三天观察。',
    evidence: [
      { metric: 'roi', value: 2.81, source: 'latestMonitor.metrics.roi' },
      { metric: 'cost', value: 18.5, source: 'latestMonitor.metrics.cost' },
    ],
    reasoning: [
      '当前报表 ROI 高于目标 2.2。',
      '现金证据仍缺失，因此只建议小幅调整并重新审批。',
    ],
    recommended_action: {
      type: 'increase_budget',
      requires_approval: true,
      parameters: { budget: 12 },
      reason: 'ROI 达标且订单稳定，建议把日预算从 10 提到 12 USD。',
    },
    follow_up: {
      reviewInDays: 3,
      monitorFocus: ['roi', 'cost', 'orders', 'verified_cash'],
      notes: '至少保持三天完整数据后再评估。',
    },
    risks: ['已核验现金证据缺失，不能判断正现金回报。'],
    ...overrides,
  };
}

function aiOutcome(overrides = {}) {
  const analysis = decision();
  return {
    model: 'deepseek-chat',
    inputSha256: '1'.repeat(64),
    promptSha256: '2'.repeat(64),
    outputSha256: '3'.repeat(64),
    analysis,
    context: context(),
    usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 },
    externalWrites: 0,
    ...overrides,
  };
}

test('DeepSeek key loader reads only the hidden vault and never exposes secrets', () => {
  const calls = [];
  const key = readDeepSeekKey({
    spawnSyncImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: 'test-secret-key-123456', stderr: '' };
    },
  });
  assert.equal(key, 'test-secret-key-123456');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.VAULT_TARGET.includes('.dpapi'), true);
  assert.equal(calls[0].args.join(' ').includes(key), false);
});

test('DeepSeek client requests strict JSON and parses response safely', async () => {
  let request = null;
  const result = await requestDeepSeekJson({
    systemPrompt: 'Return JSON only.',
    userPayload: { metric: 'roi', value: 2.1 },
    keyProvider: () => 'test-secret-key-123456',
    transport: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'response-001',
            model: 'deepseek-chat',
            choices: [{
              message: { content: '{"decision":"hold"}' },
            }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          };
        },
      };
    },
  });
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer test-secret-key-123456');
  assert.deepEqual(result.document, { decision: 'hold' });
  assert.equal(result.usage.totalTokens, 14);
});

test('DeepSeek client rejects non-JSON content without retrying schema errors', async () => {
  let attempts = 0;
  await assert.rejects(
    () => requestDeepSeekJson({
      systemPrompt: 'Return JSON only.',
      userPayload: { ok: true },
      retries: 2,
      keyProvider: () => 'test-secret-key-123456',
      sleep: async () => {},
      transport: async () => {
        attempts += 1;
        return {
          ok: true,
          status: 200,
          async json() {
            return { choices: [{ message: { content: 'not json' } }] };
          },
        };
      },
    }),
    (error) =>
      error instanceof DeepSeekClientError
      && error.code === 'DEEPSEEK_JSON_INVALID',
  );
  assert.equal(attempts, 1);
});

test('AI input is grounded, whitelisted and excludes credential-like data', () => {
  const input = buildAdsAiInput(context());
  assert.equal(input.plan.planId, 'plan-create-001');
  assert.equal(input.plan.parameters.budget, 10);
  assert.equal(input.execution.campaignId, 'campaign-001');
  assert.equal(input.latestMonitor.metrics.roi, 2.81);
  assert.equal(input.latestDailyReport.cashReconciliation.status, 'missing');
  assert.equal(input.approvalInstructions.stopOnCashCap, true);
  assert.equal(JSON.stringify(input).includes('secret'), false);
});

test('AI decision validator blocks unapproved or out-of-cap actions', () => {
  const input = buildAdsAiInput(context());
  const valid = validateAdsAiDecision(decision(), { input });
  assert.equal(valid.recommended_action.requires_approval, true);
  assert.equal(valid.recommended_action.parameters.budget, 12);

  assert.throws(
    () => validateAdsAiDecision(decision({
      recommended_action: {
        ...decision().recommended_action,
        requires_approval: false,
      },
    }), { input }),
    /must require human approval/u,
  );
  assert.throws(
    () => validateAdsAiDecision(decision({
      recommended_action: {
        ...decision().recommended_action,
        parameters: { budget: 100 },
      },
    }), { input }),
    /exceeds plan cash cap/u,
  );
  assert.throws(
    () => validateAdsAiDecision(decision({
      unexpected: true,
    }), { input }),
    /missing or unexpected fields/u,
  );
});

test('AI analysis hashes input, prompt and decision and never writes externally', async () => {
  const result = await analyzeAdsPlanWithAI({
    context: context(),
    chatJson: async () => ({
      document: decision(),
      model: 'deepseek-chat',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    }),
  });
  assert.equal(result.model, 'deepseek-chat');
  assert.match(result.inputSha256, /^[0-9a-f]{64}$/u);
  assert.match(result.promptSha256, /^[0-9a-f]{64}$/u);
  assert.match(result.outputSha256, /^[0-9a-f]{64}$/u);
  assert.equal(result.analysis.decision, 'increase_budget');
  assert.equal(result.externalWrites, 0);
});

test('AI recommendations map only to draft plan requests for human approval', () => {
  const inputContext = context();
  const increase = buildAdsAiFollowUpPlanRequest(
    inputContext,
    validateAdsAiDecision(decision(), {
      input: buildAdsAiInput(inputContext),
    }),
  );
  assert.deepEqual(increase, {
    featureCode: 'ads.adjust_campaign',
    values: {
      action: 'campaign_update',
      campaignId: 'campaign-001',
      budget: 12,
      cashCapMinor: 5000,
    },
  });

  const stop = buildAdsAiFollowUpPlanRequest(
    inputContext,
    validateAdsAiDecision(decision({
      decision: 'stop_campaign',
      recommended_action: {
        type: 'stop_campaign',
        requires_approval: true,
        parameters: {},
        reason: '现金风险触发止损建议。',
      },
    }), { input: buildAdsAiInput(inputContext) }),
  );
  assert.deepEqual(stop.featureCode, 'ads.stop_campaign');
  assert.equal(stop.values.action, 'campaign_stop');
  assert.equal(stop.values.cashCapMinor, 5000);
});

function aiAutomationPool(row) {
  const queries = [];
  const lockClient = {
    async query(sql) {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    queries,
    async connect() {
      return lockClient;
    },
    async query(sql, parameters = []) {
      queries.push({ sql, parameters });
      if (sql.includes('FROM ad_workflow.plan_automation AS automation')) {
        return { rows: [row] };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('AI automation worker runs monitor, AI analysis and creates only a draft follow-up', async () => {
  const row = {
    plan_id: 'plan-create-001',
    monitor_hour_sgt: 7,
    last_business_date: null,
    failure_count: 0,
    monitor_enabled: true,
    ai_enabled: true,
    last_ai_business_date: null,
    ai_failure_count: 0,
    next_monitor_at: null,
    next_ai_at: null,
    approval_note: '观察三天',
    instructions: { stopOnCashCap: true },
    review_days: 7,
    created_by_member_id: MEMBER_ID,
    state: 'verified',
  };
  const pool = aiAutomationPool(row);
  const calls = { monitor: 0, analyze: 0, followUp: 0 };
  const result = await runAdsPlanAutomation({
    pool,
    now: NOW,
    aiEnabled: true,
    monitorPlan: async () => {
      calls.monitor += 1;
      return { decision: 'HOLD' };
    },
    analyzePlan: async () => {
      calls.analyze += 1;
      return aiOutcome();
    },
    createFollowUpPlan: async () => {
      calls.followUp += 1;
      return {
        created: true,
        planId: 'plan-follow-up-001',
        operation: 'gmv_max_update',
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.aiAnalyzedCount, 1);
  assert.equal(result.followUpPlanCount, 1);
  assert.equal(result.externalWrites, 0);
  assert.deepEqual(calls, { monitor: 1, analyze: 1, followUp: 1 });
  assert.ok(pool.queries.some((query) =>
    query.sql.includes('INSERT INTO ad_workflow.ai_analysis')
    && query.parameters[5] === 'succeeded'));
  assert.ok(pool.queries.some((query) =>
    query.sql.includes('last_ai_business_date')));
});

test('AI failure is audited, retried later and never triggers a follow-up plan', async () => {
  const row = {
    plan_id: 'plan-create-001',
    monitor_hour_sgt: 7,
    last_business_date: '2026-12-31',
    failure_count: 0,
    monitor_enabled: true,
    ai_enabled: true,
    last_ai_business_date: null,
    ai_failure_count: 0,
    next_monitor_at: new Date('2026-12-31T08:00:00.000Z'),
    next_ai_at: new Date('2026-12-31T08:00:00.000Z'),
    created_by_member_id: MEMBER_ID,
    state: 'verified',
  };
  const pool = aiAutomationPool(row);
  const result = await runAdsPlanAutomation({
    pool,
    now: NOW,
    aiEnabled: true,
    monitorPlan: async () => {
      throw new Error('must not remonitor same day');
    },
    analyzePlan: async () => {
      const error = new Error('upstream unavailable');
      error.code = 'DEEPSEEK_HTTP_503';
      throw error;
    },
    createFollowUpPlan: async () => {
      throw new Error('must not run');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.aiFailedCount, 1);
  assert.equal(result.followUpPlanCount, 0);
  assert.equal(result.results[0].state, 'analysis_failed');
  assert.ok(pool.queries.some((query) =>
    query.sql.includes('INSERT INTO ad_workflow.ai_analysis')
    && query.parameters[5] === 'failed'));
  assert.ok(pool.queries.some((query) =>
    query.sql.includes('ai_failure_count = ai_failure_count + 1')));
});

test('same-day AI analysis is idempotent and advances the next AI schedule', async () => {
  const row = {
    plan_id: 'plan-create-001',
    monitor_hour_sgt: 7,
    last_business_date: '2026-12-31',
    failure_count: 0,
    monitor_enabled: true,
    ai_enabled: true,
    last_ai_business_date: '2026-12-31',
    ai_failure_count: 0,
    next_monitor_at: new Date('2026-12-31T08:00:00.000Z'),
    next_ai_at: new Date('2026-12-31T08:00:00.000Z'),
    state: 'verified',
  };
  const pool = aiAutomationPool(row);
  let analyzed = 0;
  const result = await runAdsPlanAutomation({
    pool,
    now: NOW,
    aiEnabled: true,
    monitorPlan: async () => {
      throw new Error('must not monitor');
    },
    analyzePlan: async () => {
      analyzed += 1;
      return aiOutcome();
    },
    createFollowUpPlan: async () => {
      throw new Error('must not create draft');
    },
  });
  assert.equal(result.ok, true);
  assert.equal(analyzed, 0);
  assert.equal(result.aiAnalyzedCount, 0);
  assert.equal(result.results[0].aiState, 'already_analyzed');
  assert.ok(pool.queries.some((query) =>
    query.sql.includes('SET next_ai_at')));
});
