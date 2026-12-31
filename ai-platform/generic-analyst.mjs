import crypto from 'node:crypto';

import { requestDeepSeekJson } from '../lib/ai/deepseek-json-client.mjs';

const FORBIDDEN_KEY =
  /(?:password|passwd|token|secret|cookie|authorization|credential|api[_-]?key)/iu;
const AGENT_BY_EVENT = Object.freeze({
  'daily_brief.generated': 'daily_brief_analyst',
  'inventory.reconciliation.completed': 'inventory_analyst',
  'operations.exception.detected': 'maintenance_analyst',
  'commerce.instruction.requested': 'business_analyst',
  'workflow.result.review': 'workflow_review_analyst',
});
const PROMPT_VERSION = 'generic-business-analyst.v1';

export class GenericAnalystError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'GenericAnalystError';
    this.code = code;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function sanitizeValue(value, depth = 0) {
  if (depth > 10) {
    throw new GenericAnalystError(
      'AI_INPUT_DEPTH_EXCEEDED',
      'AI input nesting is too deep',
    );
  }
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    if (typeof value === 'string' && value.length > 8_000) {
      return `${value.slice(0, 8_000)}…`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizeValue(item, depth + 1));
  }
  if (!plainObject(value)) {
    throw new GenericAnalystError(
      'AI_INPUT_INVALID',
      'AI input must be JSON-safe',
    );
  }
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) continue;
    result[key] = sanitizeValue(child, depth + 1);
  }
  return result;
}

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
}

function checkedText(value, maximum, code, required = true) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if ((required && !normalized) || normalized.length > maximum) {
    throw new GenericAnalystError(code);
  }
  return normalized;
}

function stringArray(value, maximumItems, maximumLength) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, maximumItems)
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .map((item) => item.slice(0, maximumLength));
}

export function validateGenericAnalysis(raw) {
  if (!plainObject(raw)) {
    throw new GenericAnalystError(
      'AI_ANALYSIS_INVALID',
      'AI analysis must be an object',
    );
  }
  const actions = Array.isArray(raw.recommended_actions)
    ? raw.recommended_actions.slice(0, 30).map((item) => {
      if (!plainObject(item)) {
        throw new GenericAnalystError(
          'AI_ACTION_INVALID',
          'AI recommended action must be an object',
        );
      }
      const actionType = checkedText(
        item.action_type,
        120,
        'AI_ACTION_TYPE_INVALID',
      );
      if (!/^[a-z][a-z0-9_.-]{1,119}$/u.test(actionType)) {
        throw new GenericAnalystError('AI_ACTION_TYPE_INVALID');
      }
      const targetType = checkedText(
        item.target_type,
        80,
        'AI_ACTION_TARGET_INVALID',
      );
      if (!/^[a-z][a-z0-9_.-]{1,79}$/u.test(targetType)) {
        throw new GenericAnalystError('AI_ACTION_TARGET_INVALID');
      }
      const parameters = item.parameters ?? {};
      if (!plainObject(parameters)) {
        throw new GenericAnalystError('AI_ACTION_PARAMETERS_INVALID');
      }
      return {
        actionType,
        targetType,
        targetId: checkedText(
          item.target_id,
          200,
          'AI_ACTION_TARGET_INVALID',
        ),
        parameters: sanitizeValue(parameters),
        rationale: checkedText(
          item.rationale,
          2_000,
          'AI_ACTION_RATIONALE_INVALID',
        ),
        requiresApproval: true,
      };
    })
    : [];
  const followUp = plainObject(raw.follow_up) ? raw.follow_up : {};
  return {
    summary: checkedText(raw.summary, 4_000, 'AI_SUMMARY_INVALID'),
    keyFindings: stringArray(raw.key_findings, 20, 1_000),
    risks: stringArray(raw.risks, 20, 1_000),
    recommendedActions: actions,
    followUp: {
      reviewInDays: Number.isSafeInteger(Number(followUp.review_in_days))
        ? Math.min(90, Math.max(1, Number(followUp.review_in_days)))
        : 7,
      notes: typeof followUp.notes === 'string'
        ? followUp.notes.trim().slice(0, 2_000)
        : '',
    },
    externalWrites: 0,
  };
}

export function genericAnalystPrompt(event) {
  const domainContext = {
    'daily_brief.generated': '经营日报分析：识别变化、异常、机会，给出下一周期可执行动作。',
    'inventory.reconciliation.completed': '库存与仓库对账：区分采集缺失、真实差异和待人工裁决项。',
    'operations.exception.detected': '系统运维异常：判断根因、影响范围和最小安全修复建议。',
    'commerce.instruction.requested': '用户经营指令：把需求转成可执行但需审批的建议动作。',
    'workflow.result.review': '工作流结果复盘：判断成功、失败、未知结果和下一步处理。',
  }[event.event_type] ?? '根据事件数据生成受约束的业务判断。';
  return [
    '你是 TikTok Shop 经营与系统运维分析 Agent。',
    domainContext,
    '只使用输入中明确给出的数据，不猜测缺失事实，不编造金额、销量、库存或因果。',
    'AI 只能提出建议，不能执行外部写入；每个 action 都必须人工审批。',
    '返回严格 JSON，不要 Markdown。结构必须是：',
    '{"summary":"","key_findings":[""],"risks":[""],"recommended_actions":[{"action_type":"","target_type":"","target_id":"","parameters":{},"rationale":""}],"follow_up":{"review_in_days":7,"notes":""}}',
    'recommended_actions 可以为空。不得输出密码、令牌、密钥或凭据字段。',
  ].join(' ');
}

export async function analyzeGenericAiEvent({
  event,
  requestJson = requestDeepSeekJson,
}) {
  if (!event || typeof event !== 'object') {
    throw new GenericAnalystError(
      'AI_EVENT_INVALID',
      'AI event is required',
    );
  }
  const agentCode = AGENT_BY_EVENT[event.event_type];
  if (!agentCode) {
    throw new GenericAnalystError(
      'AI_EVENT_UNSUPPORTED',
      `No AI analyst registered for ${event.event_type}`,
    );
  }
  const input = {
    event_type: event.event_type,
    domain: event.domain,
    entity_type: event.entity_type,
    entity_id: event.entity_id,
    payload: sanitizeValue(event.payload ?? {}),
  };
  const inputSha256 = sha256(input);
  const response = await requestJson({
    systemPrompt: genericAnalystPrompt(event),
    userPayload: input,
    temperature: 0.15,
    maxTokens: 4_000,
    retries: 2,
  });
  const analysis = validateGenericAnalysis(response.document);
  const outputSha256 = sha256(analysis);
  return {
    agentCode,
    model: response.model ?? 'deepseek-chat',
    promptVersion: PROMPT_VERSION,
    inputSha256,
    outputSha256,
    analysis,
    usage: response.usage ?? null,
  };
}
