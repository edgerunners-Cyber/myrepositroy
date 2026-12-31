import crypto from 'node:crypto';

import {
  DEEPSEEK_MODEL,
  requestDeepSeekJson,
} from '../lib/ai/deepseek-json-client.mjs';
import { sha256Json } from '../workflow-platform/catalog.mjs';

export const AI_ADS_DECISIONS = Object.freeze([
  'observe',
  'hold',
  'increase_budget',
  'decrease_budget',
  'set_target_roas',
  'stop_campaign',
  'refresh_creative',
  'check_tracking',
]);

const CONTROLLED_DECISIONS = new Set([
  'increase_budget',
  'decrease_budget',
  'set_target_roas',
  'stop_campaign',
]);
const SAFE_PLAN_PARAMETER_KEYS = Object.freeze([
  'store_id',
  'store_authorized_bc_id',
  'shopping_ads_type',
  'optimization_goal',
  'deep_bid_type',
  'budget',
  'schedule_type',
  'schedule_start_time',
  'schedule_end_time',
  'campaign_name',
  'roas_bid',
  'expected_current_budget',
  'bid_type',
  'product_list',
  'item_id',
  'session_id',
  'spu_id',
]);
const SAFE_INSTRUCTION_KEYS = Object.freeze([
  'stopOnCashCap',
  'stopOnZeroDelivery',
  'retainBudgetDays',
  'notes',
  'reviewCadence',
  'targetMetric',
  'targetValue',
]);
const FORBIDDEN_KEY =
  /(?:password|passwd|token|secret|cookie|authorization|credential|api[_-]?key)/iu;
const MAX_HISTORY_DAYS = 30;

export const ADS_AI_SYSTEM_PROMPT = [
  '你是 TikTok Shop Product GMV Max 广告分析 Agent。',
  '你只根据用户消息中提供的官方报表、监控快照、日/周报、执行状态和审批指令分析，不得调用工具，不得执行外部动作。',
  '必须返回严格 JSON 对象，顶层字段只能是 decision、confidence、summary、evidence、reasoning、recommended_action、follow_up、risks。',
  'decision 只能是 observe、hold、increase_budget、decrease_budget、set_target_roas、stop_campaign、refresh_creative、check_tracking。',
  'confidence 必须是 0 到 1 的数字。summary 用中文说明核心判断。evidence 每项只能含 metric、value、source，并引用输入中的真实字段。',
  'reasoning 用中文列出 1 到 8 条可核查推理；risks 列出数据缺口和不确定性。',
  '报表 cost/net_cost 不是已核验现金；ROI=gross_revenue/cost，不是净利润或增量利润。现金未核验时不得声称正现金回报或保本 ROAS。',
  '目标 ROI 原则上至少保持三个完整日再调整；只有明确止损、严重异常、审批指令或数据不足时才选择停投/检查/观察。',
  '审批指令中的 stopOnCashCap、stopOnZeroDelivery、retainBudgetDays、targetMetric、targetValue、reviewCadence、notes 必须优先遵守。',
  'recommended_action 只能为 null 或 {type,requires_approval,parameters,reason}。任何受控动作 requires_approval 必须为 true。',
  'increase_budget/decrease_budget 的 parameters 只能含 budget（USD 正数）；set_target_roas 只能含 roas_bid（0 到 100）；stop_campaign 的 parameters 必须为空对象。',
  'refresh_creative、check_tracking、observe、hold 不得建议直接外写，使用 null 或 requires_approval=true 且 parameters={}。',
  'follow_up 只能含 reviewInDays（1 到 90 整数）、monitorFocus（短字符串数组，最多 10 项）、notes（最多 1000 字）。',
  '绝不允许创造输入中不存在的销售、利润、现金、折扣、素材效果或平台承诺。',
].join('\n');

export class AdsAiAnalystError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'AdsAiAnalystError';
    this.code = code;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function checkedText(value, label, maximum, { allowEmpty = false } = {}) {
  if (
    typeof value !== 'string'
    || value.length > maximum
    || (!allowEmpty && value.trim().length === 0)
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      `${label} is invalid`,
    );
  }
  return value;
}

function checkedStringArray(
  value,
  label,
  maximumItems,
  maximumLength,
  minimumItems = 0,
) {
  if (
    !Array.isArray(value)
    || value.length < minimumItems
    || value.length > maximumItems
    || value.some((item) =>
      typeof item !== 'string'
      || item.trim().length === 0
      || item.length > maximumLength)
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      `${label} is invalid`,
    );
  }
  return value.map((item) => item.trim());
}

function assertNoCredentialKeys(value, path = 'input') {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoCredentialKeys(item, `${path}[${index}]`));
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new AdsAiAnalystError(
        'ADS_AI_CREDENTIAL_FIELD_FORBIDDEN',
        `Credential-like field is forbidden: ${path}.${key}`,
      );
    }
    assertNoCredentialKeys(child, `${path}.${key}`);
  }
}

function safeScalar(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return value;
  }
  return null;
}

function projectParameters(parameters) {
  const result = {};
  if (!plainObject(parameters)) return result;
  for (const key of SAFE_PLAN_PARAMETER_KEYS) {
    if (!Object.hasOwn(parameters, key)) continue;
    const value = parameters[key];
    if (
      value === null
      || ['string', 'number', 'boolean'].includes(typeof value)
    ) {
      result[key] = value;
    } else if (Array.isArray(value)) {
      result[key] = structuredClone(value)
        .slice(0, 20)
        .map((item) => (
          plainObject(item) && Object.keys(item).length === 1
            ? item
            : String(item).slice(0, 200)
        ));
    } else if (plainObject(value)) {
      result[key] = structuredClone(value);
    }
  }
  return result;
}

function projectInstructions(instructions, automation) {
  const source = {
    ...(plainObject(instructions) ? instructions : {}),
    ...(automation && plainObject(automation.instructions)
      ? automation.instructions
      : {}),
  };
  const result = {};
  for (const key of SAFE_INSTRUCTION_KEYS) {
    if (Object.hasOwn(source, key)) {
      result[key] = safeScalar(source[key]) ?? structuredClone(source[key]);
    }
  }
  if (automation?.approval_note) {
    result.approvalNote = String(automation.approval_note).slice(0, 2000);
  }
  if (Number.isSafeInteger(Number(automation?.review_days))) {
    result.reviewDays = Number(automation.review_days);
  }
  if (Number.isSafeInteger(Number(automation?.monitor_hour_sgt))) {
    result.monitorHourSgt = Number(automation.monitor_hour_sgt);
  }
  return result;
}

function safeMetrics(value) {
  if (!plainObject(value)) return {};
  const result = {};
  for (const [key, metric] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key) || Object.keys(result).length >= 40) continue;
    const scalar = safeScalar(metric);
    if (scalar !== null || metric === null) result[key] = scalar;
  }
  return result;
}

function safeReport(row) {
  if (!row) return null;
  const report = plainObject(row.report) ? row.report : {};
  return {
    businessDate: row.business_date ?? null,
    decision: row.decision ?? report.decision ?? null,
    observedCashSpendMinor:
      row.observed_cash_spend_minor === null
      || row.observed_cash_spend_minor === undefined
        ? null
        : Number(row.observed_cash_spend_minor),
    guardrail: plainObject(report.guardrail) ? report.guardrail : null,
    reasons: Array.isArray(report.reasons)
      ? report.reasons.map((item) => String(item).slice(0, 300)).slice(0, 20)
      : [],
    gaps: Array.isArray(report.gaps)
      ? report.gaps.map((item) => String(item).slice(0, 200)).slice(0, 20)
      : [],
    cashReconciliation: plainObject(report.cash_reconciliation)
      ? report.cash_reconciliation
      : null,
    observedMetrics: safeMetrics(report.observed_metrics),
    createdAt: row.created_at ?? null,
  };
}

function safeMonitor(row) {
  if (!row) return null;
  return {
    businessDate: row.business_date ?? null,
    capturedAt: row.captured_at ?? null,
    sourceKind: row.source_kind ?? null,
    rawResponseSha256: row.raw_response_sha256 ?? null,
    metrics: safeMetrics(row.metrics),
    dimensions: plainObject(row.dimensions)
      ? structuredClone(row.dimensions)
      : {},
    gaps: Array.isArray(row.gaps)
      ? row.gaps.map((item) => String(item).slice(0, 200)).slice(0, 20)
      : [],
  };
}

function safePlan(plan) {
  return {
    planId: String(plan.plan_id),
    operation: String(plan.operation),
    currency: String(plan.currency).trim(),
    cashCapMinor: Number(plan.cash_cap_minor),
    plannedDays: Number(plan.planned_days),
    state: String(plan.state),
    targetCampaignId: plan.target_campaign_id ?? null,
    planSha256: String(plan.plan_sha256 ?? '').trim(),
    createdAt: plan.created_at ?? null,
    parameters: projectParameters(plan.parameters),
  };
}

function safeExecution(execution) {
  if (!execution) return null;
  return {
    executionId: execution.execution_id ?? null,
    state: execution.state ?? null,
    campaignId: execution.external_campaign_id ?? null,
    externalSessionId: execution.external_session_id ?? null,
    recordedSpendMinor: Number(execution.recorded_spend_minor ?? 0),
    createdAt: execution.created_at ?? null,
    updatedAt: execution.updated_at ?? null,
  };
}

export function buildAdsAiInput(context) {
  if (!plainObject(context) || !plainObject(context.plan)) {
    throw new AdsAiAnalystError(
      'ADS_AI_CONTEXT_INVALID',
      'Ads AI context requires plan data',
    );
  }
  const input = {
    schemaVersion: 'ads-ai-analysis-input.v1',
    businessDate: context.businessDate ?? null,
    plan: safePlan(context.plan),
    execution: safeExecution(context.execution),
    approvalInstructions: projectInstructions(
      context.instructions,
      context.automation,
    ),
    latestMonitor: safeMonitor(context.latestMonitor),
    latestDailyReport: safeReport(context.latestDailyReport),
    history: Array.isArray(context.history)
      ? context.history.slice(0, MAX_HISTORY_DAYS).map((item) => ({
        businessDate: item.businessDate ?? null,
        monitor: safeMonitor(item.monitor),
        dailyReport: safeReport(item.dailyReport),
      }))
      : [],
    constraints: [
      'report_cost_is_not_verified_cash',
      'roi_is_gross_revenue_over_cost_not_profit',
      'profit_and_contribution_fields_are_unavailable',
      'target_roi_should_hold_at_least_three_complete_days_unless_stop_or_anomaly',
      'all_controlled_actions_require_new_human_approval',
      'never_execute_external_write',
    ],
  };
  assertNoCredentialKeys(input);
  return input;
}

function validateEvidence(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'evidence is invalid',
    );
  }
  return value.map((item) => {
    if (
      !plainObject(item)
      || Object.keys(item).sort().join(',') !== 'metric,source,value'
    ) {
      throw new AdsAiAnalystError(
        'ADS_AI_SCHEMA_INVALID',
        'evidence item is invalid',
      );
    }
    return {
      metric: checkedText(item.metric, 'evidence.metric', 200),
      value: safeScalar(item.value),
      source: checkedText(item.source, 'evidence.source', 300),
    };
  });
}

function validateRecommendedAction(value, decision, input) {
  if (value === null) {
    if (CONTROLLED_DECISIONS.has(decision)) {
      throw new AdsAiAnalystError(
        'ADS_AI_SCHEMA_INVALID',
        'controlled decision requires recommended_action',
      );
    }
    return null;
  }
  if (
    !plainObject(value)
    || Object.keys(value).sort().join(',') !== 'parameters,reason,requires_approval,type'
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'recommended_action is invalid',
    );
  }
  const type = checkedText(value.type, 'recommended_action.type', 80);
  if (!AI_ADS_DECISIONS.includes(type)) {
    throw new AdsAiAnalystError(
      'ADS_AI_ACTION_INVALID',
      'recommended_action.type is not allowed',
    );
  }
  if (value.requires_approval !== true) {
    throw new AdsAiAnalystError(
      'ADS_AI_APPROVAL_REQUIRED',
      'recommended_action must require human approval',
    );
  }
  if (!plainObject(value.parameters)) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'recommended_action.parameters is invalid',
    );
  }
  const keys = Object.keys(value.parameters).sort();
  const parameters = {};
  if (type === 'increase_budget' || type === 'decrease_budget') {
    if (keys.join(',') !== 'budget') {
      throw new AdsAiAnalystError(
        'ADS_AI_SCHEMA_INVALID',
        'budget action parameters are invalid',
      );
    }
    const budget = value.parameters.budget;
    if (
      typeof budget !== 'number'
      || !Number.isFinite(budget)
      || budget <= 0
      || budget > 1_000_000
      || Math.round(budget * 100) > input.plan.cashCapMinor
    ) {
      throw new AdsAiAnalystError(
        'ADS_AI_ACTION_INVALID',
        'recommended budget is invalid or exceeds plan cash cap',
      );
    }
    parameters.budget = budget;
  } else if (type === 'set_target_roas') {
    if (keys.join(',') !== 'roas_bid') {
      throw new AdsAiAnalystError(
        'ADS_AI_SCHEMA_INVALID',
        'ROAS action parameters are invalid',
      );
    }
    const roasBid = value.parameters.roas_bid;
    if (
      typeof roasBid !== 'number'
      || !Number.isFinite(roasBid)
      || roasBid <= 0
      || roasBid > 100
    ) {
      throw new AdsAiAnalystError(
        'ADS_AI_ACTION_INVALID',
        'recommended target ROAS is invalid',
      );
    }
    parameters.roas_bid = roasBid;
  } else {
    if (keys.length !== 0) {
      throw new AdsAiAnalystError(
        'ADS_AI_SCHEMA_INVALID',
        `${type} must not contain action parameters`,
      );
    }
  }
  if (
    CONTROLLED_DECISIONS.has(decision)
    && type !== decision
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'recommended_action.type must match decision',
    );
  }
  if (
    CONTROLLED_DECISIONS.has(decision)
    && !input.execution?.campaignId
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_CAMPAIGN_BINDING_MISSING',
      'controlled action requires verified campaign binding',
    );
  }
  return {
    type,
    requires_approval: true,
    parameters,
    reason: checkedText(value.reason, 'recommended_action.reason', 1000),
  };
}

export function validateAdsAiDecision(raw, { input } = {}) {
  if (!plainObject(raw)) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'DeepSeek decision must be a JSON object',
    );
  }
  const requiredKeys = [
    'confidence',
    'decision',
    'evidence',
    'follow_up',
    'reasoning',
    'recommended_action',
    'risks',
    'summary',
  ];
  if (Object.keys(raw).sort().join(',') !== requiredKeys.join(',')) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'DeepSeek decision has missing or unexpected fields',
    );
  }
  if (!AI_ADS_DECISIONS.includes(raw.decision)) {
    throw new AdsAiAnalystError(
      'ADS_AI_DECISION_INVALID',
      'DeepSeek decision is not allowed',
    );
  }
  if (
    typeof raw.confidence !== 'number'
    || !Number.isFinite(raw.confidence)
    || raw.confidence < 0
    || raw.confidence > 1
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'confidence must be between 0 and 1',
    );
  }
  if (!plainObject(raw.follow_up)) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'follow_up must be an object',
    );
  }
  if (
    Object.keys(raw.follow_up).sort().join(',')
    !== 'monitorFocus,notes,reviewInDays'
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'follow_up fields are invalid',
    );
  }
  const reviewInDays = raw.follow_up.reviewInDays;
  if (
    !Number.isSafeInteger(reviewInDays)
    || reviewInDays < 1
    || reviewInDays > 90
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_SCHEMA_INVALID',
      'follow_up.reviewInDays must be 1-90',
    );
  }
  const analysis = {
    decision: raw.decision,
    confidence: raw.confidence,
    summary: checkedText(raw.summary, 'summary', 2000),
    evidence: validateEvidence(raw.evidence),
    reasoning: checkedStringArray(raw.reasoning, 'reasoning', 8, 1000, 1),
    recommended_action: validateRecommendedAction(
      raw.recommended_action,
      raw.decision,
      input,
    ),
    follow_up: {
      reviewInDays,
      monitorFocus: checkedStringArray(
        raw.follow_up.monitorFocus,
        'follow_up.monitorFocus',
        10,
        200,
        1,
      ),
      notes: checkedText(
        raw.follow_up.notes,
        'follow_up.notes',
        1000,
        { allowEmpty: true },
      ),
    },
    risks: checkedStringArray(raw.risks, 'risks', 10, 500, 1),
  };
  if (
    CONTROLLED_DECISIONS.has(analysis.decision)
    && analysis.recommended_action === null
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_ACTION_REQUIRED',
      'controlled decision requires a recommended action',
    );
  }
  return analysis;
}

export async function loadAdsAiContext(pool, {
  planId,
  businessDate,
}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new AdsAiAnalystError(
      'ADS_AI_POOL_REQUIRED',
      'Ads AI analysis requires PostgreSQL pool',
    );
  }
  if (
    typeof planId !== 'string'
    || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(planId)
  ) {
    throw new AdsAiAnalystError('ADS_AI_PLAN_ID_INVALID', 'planId invalid');
  }
  if (
    typeof businessDate !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/u.test(businessDate)
  ) {
    throw new AdsAiAnalystError(
      'ADS_AI_BUSINESS_DATE_INVALID',
      'businessDate invalid',
    );
  }
  const [planResult, automationResult, executionResult, monitorResult, reportResult] =
    await Promise.all([
      pool.query(
        `SELECT plan_id, operation, currency, cash_cap_minor, planned_days,
                parameters, state, target_campaign_id, plan_sha256, created_at
           FROM ad_workflow.plan
          WHERE plan_id = $1`,
        [planId],
      ),
      pool.query(
        `SELECT review_days, monitor_hour_sgt, approval_note, instructions,
                created_by_member_id::text
           FROM ad_workflow.plan_automation
          WHERE plan_id = $1`,
        [planId],
      ),
      pool.query(
        `SELECT execution_id, state, external_campaign_id,
                external_session_id, recorded_spend_minor,
                created_at, updated_at
           FROM ad_workflow.execution
          WHERE plan_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [planId],
      ),
      pool.query(
        `SELECT to_char(business_date, 'YYYY-MM-DD') AS business_date,
                metrics, dimensions, gaps, source_kind, captured_at,
                raw_response_sha256
           FROM ad_workflow.monitor_snapshot
          WHERE plan_id = $1
            AND business_date <= $2::date
          ORDER BY business_date DESC, captured_at DESC
          LIMIT 30`,
        [planId, businessDate],
      ),
      pool.query(
        `SELECT to_char(business_date, 'YYYY-MM-DD') AS business_date,
                decision, observed_cash_spend_minor, report, created_at
           FROM ad_workflow.daily_report
          WHERE plan_id = $1
            AND business_date <= $2::date
          ORDER BY business_date DESC, created_at DESC
          LIMIT 30`,
        [planId, businessDate],
      ),
    ]);
  const plan = planResult.rows?.[0] ?? null;
  if (!plan) {
    throw new AdsAiAnalystError(
      'ADS_AI_PLAN_NOT_FOUND',
      'Ads plan not found for AI analysis',
    );
  }
  const automation = automationResult.rows?.[0] ?? null;
  const monitors = monitorResult.rows ?? [];
  const reports = reportResult.rows ?? [];
  const monitorByDate = new Map();
  for (const row of monitors) {
    if (!monitorByDate.has(row.business_date)) {
      monitorByDate.set(row.business_date, row);
    }
  }
  const reportByDate = new Map();
  for (const row of reports) {
    if (!reportByDate.has(row.business_date)) {
      reportByDate.set(row.business_date, row);
    }
  }
  const dates = [...new Set([
    ...monitorByDate.keys(),
    ...reportByDate.keys(),
  ])].sort().slice(-MAX_HISTORY_DAYS);
  return {
    businessDate,
    plan,
    automation,
    execution: executionResult.rows?.[0] ?? null,
    latestMonitor: monitors[0] ?? null,
    latestDailyReport: reports[0] ?? null,
    history: dates.map((date) => ({
      businessDate: date,
      monitor: monitorByDate.get(date) ?? null,
      dailyReport: reportByDate.get(date) ?? null,
    })),
  };
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export async function analyzeAdsPlanWithAI({
  context,
  chatJson = requestDeepSeekJson,
  keyProvider = undefined,
  transport = undefined,
}) {
  const input = buildAdsAiInput(context);
  const result = await chatJson({
    systemPrompt: ADS_AI_SYSTEM_PROMPT,
    userPayload: input,
    model: DEEPSEEK_MODEL,
    temperature: 0.2,
    maxTokens: 4_500,
    ...(keyProvider ? { keyProvider } : {}),
    ...(transport ? { transport } : {}),
  });
  const analysis = validateAdsAiDecision(result.document, { input });
  return {
    model: result.model ?? DEEPSEEK_MODEL,
    inputSha256: sha256Json(input),
    promptSha256: sha256Text(ADS_AI_SYSTEM_PROMPT),
    outputSha256: sha256Json(analysis),
    analysis,
    usage: result.usage ?? null,
    externalWrites: 0,
  };
}

export function buildAdsAiFollowUpPlanRequest(context, analysis) {
  const action = analysis?.recommended_action;
  if (!action) return null;
  const campaignId = context?.execution?.external_campaign_id
    ?? context?.execution?.campaign_id
    ?? null;
  const cashCapMinor = Number(context?.plan?.cash_cap_minor);
  if (!campaignId || !Number.isSafeInteger(cashCapMinor) || cashCapMinor <= 0) {
    return null;
  }
  if (action.type === 'increase_budget' || action.type === 'decrease_budget') {
    return {
      featureCode: 'ads.adjust_campaign',
      values: {
        action: 'campaign_update',
        campaignId,
        budget: action.parameters.budget,
        cashCapMinor,
      },
    };
  }
  if (action.type === 'set_target_roas') {
    return {
      featureCode: 'ads.adjust_campaign',
      values: {
        action: 'campaign_update',
        campaignId,
        roasBid: action.parameters.roas_bid,
        cashCapMinor,
      },
    };
  }
  if (action.type === 'stop_campaign') {
    return {
      featureCode: 'ads.stop_campaign',
      values: {
        action: 'campaign_stop',
        campaignId,
        cashCapMinor,
      },
    };
  }
  return null;
}
