import crypto from 'node:crypto';

import { requestDeepSeekJson } from '../lib/ai/deepseek-json-client.mjs';

const PROMPT_VERSION = 'multistore-daily-brief-ai.v1';
const FORBIDDEN_KEY =
  /(?:password|passwd|token|secret|cookie|authorization|credential|api[_-]?key|shop_cipher)/iu;

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex');
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeInput(value, depth = 0) {
  if (depth > 8) throw new Error('Daily brief AI input depth exceeded');
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return typeof value === 'string' ? value.slice(0, 4_000) : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => safeInput(item, depth + 1));
  }
  if (!plainObject(value)) throw new Error('Daily brief AI input invalid');
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) continue;
    result[key] = safeInput(child, depth + 1);
  }
  return result;
}

function stringList(value, limit, maxLength) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, limit)
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .map((item) => item.slice(0, maxLength));
}

function cleanSentence(value, maximum = 2_000) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/。；/gu, '；')
    .replace(/。。+/gu, '。')
    .trim()
    .replace(/[。；;]+$/u, '')
    .slice(0, maximum);
}

function majorAmount(minor) {
  const value = Number(minor);
  if (!Number.isFinite(value)) return '0.00';
  return (value / 100).toFixed(2);
}

export function buildDailyBriefAiInput({ businessDate, stores }) {
  const compactStores = (Array.isArray(stores) ? stores : []).map((store) => ({
    shop_code: store.shopCode,
    shop_name: store.shopName,
    region: store.region,
    currency: store.currency,
    data_status: store.dataStatus,
    current_7d: {
      created_orders: store.current?.createdOrders ?? 0,
      paid_orders: store.current?.paidOrders ?? 0,
      completed_orders: store.current?.completedOrders ?? 0,
      paid_gmv_amount: majorAmount(store.current?.paidTotalMinor),
    },
    previous_7d: {
      created_orders: store.previous?.createdOrders ?? 0,
      paid_orders: store.previous?.paidOrders ?? 0,
      completed_orders: store.previous?.completedOrders ?? 0,
      paid_gmv_amount: majorAmount(store.previous?.paidTotalMinor),
    },
    active_products: store.activeProducts ?? 0,
    total_products: store.totalProducts ?? 0,
    finance_rows_all_time: store.financeRows ?? 0,
    refund_rows_all_time: store.refundRows ?? 0,
    alerts: stringList(store.alerts, 20, 500),
  }));
  const paidCurrent = compactStores.filter(
    (store) => store.current_7d.paid_orders > 0,
  );
  const paidPrevious = compactStores.filter(
    (store) => store.previous_7d.paid_orders > 0,
  );
  const zeroCurrent = compactStores.filter(
    (store) => store.current_7d.paid_orders === 0,
  );
  const declining = compactStores.filter(
    (store) =>
      Number(store.previous_7d.paid_gmv_amount) > 0
      && Number(store.current_7d.paid_gmv_amount)
        < Number(store.previous_7d.paid_gmv_amount),
  );
  const growing = compactStores.filter(
    (store) =>
      Number(store.previous_7d.paid_gmv_amount) > 0
      && Number(store.current_7d.paid_gmv_amount)
        > Number(store.previous_7d.paid_gmv_amount),
  );
  const newSales = compactStores.filter(
    (store) =>
      Number(store.previous_7d.paid_gmv_amount) === 0
      && Number(store.current_7d.paid_gmv_amount) > 0,
  );
  return safeInput({
    business_date: businessDate,
    stores: compactStores,
    derived_facts: {
      store_count: compactStores.length,
      store_count_with_paid_orders_current: paidCurrent.length,
      store_codes_with_paid_orders_current: paidCurrent.map((store) => store.shop_code),
      store_count_with_paid_orders_previous: paidPrevious.length,
      store_count_zero_paid_current: zeroCurrent.length,
      store_codes_zero_paid_current: zeroCurrent.map((store) => store.shop_code),
      store_codes_declining_paid_gmv: declining.map((store) => store.shop_code),
      store_codes_growing_paid_gmv: growing.map((store) => store.shop_code),
      store_codes_new_paid_sales: newSales.map((store) => store.shop_code),
      active_products_total: compactStores.reduce(
        (sum, store) => sum + store.active_products,
        0,
      ),
      products_total: compactStores.reduce(
        (sum, store) => sum + store.total_products,
        0,
      ),
      currency_warning: 'GMV must never be summed across stores.',
    },
  });
}

const SYSTEM_PROMPT = [
  '你是 TikTok Shop 多店经营分析 Agent。',
  '只根据输入的所有店铺指标进行比较，不跨币种相加 GMV。',
  '不得把缺少广告、WMS、采购成本、人工、仓储或银行到账解释为零或利润。',
  '如果本输入没有提供广告或 WMS 数据，只能说“本日报未纳入/当前口径不可用”，不得断言店铺实际没有广告账户、库存或 WMS 映射。',
  '不得编造流量、转化率、竞品、活动、价格原因。',
  'paid_gmv_amount 已经是主币种金额（不是分）；不得再次乘除 100。所有金额必须同时标明对应币种。',
  'current_7d 与 previous_7d 才是 7 天窗口；finance_rows_all_time 和 refund_rows_all_time 是全历史累计快照，绝不能与 7 天订单数比较或据此断言重复、异常。',
  '不得计算或输出跨店支付 GMV 合计，即使币种相同；只能逐店引用金额。商品数量可以跨店汇总。',
  'derived_facts 是系统计算的权威计数；任何“有订单店铺数/零成交店铺数/增减店铺名单”必须与它完全一致，不得改写。',
  '找出全店层面的关键变化、集中度、零成交、商品活跃率和数据风险。',
  '不要断言平台降权、关店、审核失败或广告因果；只能写成需要核查的假设。',
  'cross_store_findings 最多 8 条，priority_actions 最多 8 条，risks 最多 6 条；不要逐店复述所有明细。',
  '输出中文严格 JSON，不要 Markdown：',
  '{"executive_summary":"","cross_store_findings":[""],"priority_actions":[{"shop_code":"","action":"","reason":"","requires_approval":true}],"risks":[""],"follow_up":{"review_in_days":7,"notes":""}}',
].join(' ');

export function validateDailyBriefAiAnalysis(raw) {
  if (!plainObject(raw)) {
    throw new Error('Daily brief AI analysis must be an object');
  }
  const summary = cleanSentence(raw.executive_summary, 6_000);
  if (!summary || summary.length > 6_000) {
    throw new Error('Daily brief AI executive summary invalid');
  }
  const actions = Array.isArray(raw.priority_actions)
    ? raw.priority_actions.slice(0, 20).map((item) => {
      if (!plainObject(item)) {
        throw new Error('Daily brief AI action invalid');
      }
      return {
        shopCode: String(item.shop_code ?? '').trim().slice(0, 64),
        action: cleanSentence(item.action, 1_000),
        reason: cleanSentence(item.reason, 1_000),
        requiresApproval: true,
      };
    }).filter((item) => item.action && item.reason)
    : [];
  return {
    available: true,
    promptVersion: PROMPT_VERSION,
    executiveSummary: summary,
    crossStoreFindings: stringList(raw.cross_store_findings, 8, 1_500)
      .map((item) => cleanSentence(item, 1_500)),
    priorityActions: actions,
    risks: stringList(raw.risks, 6, 1_000)
      .map((item) => cleanSentence(item, 1_000)),
    followUp: {
      reviewInDays: Number.isSafeInteger(Number(raw.follow_up?.review_in_days))
        ? Math.min(90, Math.max(1, Number(raw.follow_up.review_in_days)))
        : 7,
      notes: String(raw.follow_up?.notes ?? '').trim().slice(0, 2_000),
    },
    externalWrites: 0,
  };
}

export async function analyzeMultiStoreDailyBriefWithAI({
  businessDate,
  stores,
  requestJson = requestDeepSeekJson,
}) {
  const input = buildDailyBriefAiInput({ businessDate, stores });
  const response = await requestJson({
    systemPrompt: SYSTEM_PROMPT,
    userPayload: input,
    temperature: 0.15,
    maxTokens: 5_000,
    retries: 2,
  });
  const analysis = validateDailyBriefAiAnalysis(response.document);
  return {
    ...analysis,
    model: response.model ?? 'deepseek-chat',
    inputSha256: sha256(input),
    outputSha256: sha256(analysis),
    usage: response.usage ?? null,
  };
}
