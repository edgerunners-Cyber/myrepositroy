import {
  getInternalTool,
  hashInternalToolInput,
} from './registry.mjs';

export const MANAGEMENT_TOOL_ID =
  'internal.ecommerce.management-monitor.read';
export const MANAGEMENT_OUTPUT_SCHEMA_VERSION =
  'internal-management-monitor-output.v1';

export const MANAGEMENT_THRESHOLDS = Object.freeze({
  paidGmvP0DeclinePercent: -60,
  paidGmvP1DeclinePercent: -30,
  paidOrdersP1DeclinePercent: -50,
  refundToPaidGmvWarningPercent: 20,
  settlementRateDropP1Points: 5,
});

export const MANAGEMENT_METRICS = Object.freeze([
  {
    key: 'createdOrders',
    label: '创建订单',
    unit: 'orders',
    higherIsBetter: true,
  },
  {
    key: 'paidOrders',
    label: '支付订单',
    unit: 'orders',
    higherIsBetter: true,
  },
  {
    key: 'paidGmv',
    label: '店铺支付口径 GMV',
    unit: 'money_sgd',
    higherIsBetter: true,
  },
  {
    key: 'completedProductGmv',
    label: '完成商品 GMV',
    unit: 'money_sgd',
    higherIsBetter: true,
  },
  {
    key: 'billedRevenue',
    label: '账单收入',
    unit: 'money_sgd',
    higherIsBetter: true,
  },
  {
    key: 'platformSettlement',
    label: '平台结算',
    unit: 'money_sgd',
    higherIsBetter: true,
  },
  {
    key: 'adReportedCostUsd',
    label: '广告上报成本',
    unit: 'money_usd',
    higherIsBetter: false,
  },
  {
    key: 'adAttributedGmvUsd',
    label: 'GMV Max 归因 GMV',
    unit: 'money_usd',
    higherIsBetter: true,
  },
  {
    key: 'completedRefunds',
    label: '完成退款笔数',
    unit: 'refunds',
    higherIsBetter: false,
  },
  {
    key: 'refundAmount',
    label: '完成退款金额',
    unit: 'money_sgd',
    higherIsBetter: false,
  },
  {
    key: 'lowStockSkus',
    label: '低库存 SKU',
    unit: 'skus',
    higherIsBetter: false,
  },
  {
    key: 'staleFulfillmentOrders',
    label: '履约异常订单',
    unit: 'orders',
    higherIsBetter: false,
  },
]);

const LIMITATIONS = Object.freeze([
  '平台结算贡献不是利润，采购成本、人工、仓储、真实广告净消耗、银行到账和净利润保持空值。',
  '广告上报成本不是实际现金消耗。',
  '退款按完成时间统计，不能直接当作同批次订单退款率。',
  '低库存 SKU 数量和订单行数量不能解释为商品件数。',
  '没有数据不记为 0。',
  '本工具只生成只读分析和内部待办草案，不产生任何外部写入权限。',
]);

const SEVERITY_ORDER = Object.freeze({ P0: 0, P1: 1, P2: 2 });

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value;
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalNumber(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number or null`);
  }
  return value;
}

function metricValue(block, key) {
  if (!Object.hasOwn(block, key)) return null;
  return optionalNumber(block[key], key);
}

function percentChange(current, previous) {
  if (current === null || previous === null || previous === 0) return null;
  return Number((((current - previous) / Math.abs(previous)) * 100).toFixed(4));
}

function comparisonStatus(current, previous) {
  if (current === null || previous === null) return 'missing';
  if (current === previous) return 'flat';
  return current > previous ? 'increase' : 'decrease';
}

function comparisonRows(current, previous) {
  return MANAGEMENT_METRICS.map((definition) => {
    const currentValue = metricValue(current, definition.key);
    const previousValue = metricValue(previous, definition.key);
    return {
      key: definition.key,
      label: definition.label,
      unit: definition.unit,
      higher_is_better: definition.higherIsBetter,
      current: currentValue,
      previous: previousValue,
      absolute_change:
        currentValue === null || previousValue === null
          ? null
          : Number((currentValue - previousValue).toFixed(4)),
      change_percent: percentChange(currentValue, previousValue),
      status: comparisonStatus(currentValue, previousValue),
    };
  });
}

function metricLookup(rows) {
  return Object.fromEntries(rows.map((row) => [row.key, row]));
}

function finding({
  code,
  severity,
  title,
  summary,
  metricKeys = [],
  evidence = {},
  recommendedAction,
}) {
  return {
    finding_id: `management:${code}`,
    code,
    severity,
    title,
    summary,
    metric_keys: metricKeys,
    evidence,
    recommended_action: {
      kind: 'internal_todo',
      external_write_allowed: false,
      execution_authority: 'none',
      ...recommendedAction,
    },
  };
}

function evaluateFindings(metrics, input) {
  const rows = metrics;
  const findings = [];
  const paidGmv = rows.paidGmv;
  const paidOrders = rows.paidOrders;
  const revenue = rows.billedRevenue;
  const settlement = rows.platformSettlement;
  const adCost = rows.adReportedCostUsd.current;
  const adGmv = rows.adAttributedGmvUsd.current;
  const refundAmount = rows.refundAmount.current;
  const currentPaidGmv = paidGmv.current;

  if (
    paidGmv.change_percent !== null
    && paidGmv.change_percent <= MANAGEMENT_THRESHOLDS.paidGmvP0DeclinePercent
  ) {
    findings.push(finding({
      code: 'paid_gmv_collapse',
      severity: 'P0',
      title: '支付口径 GMV 大幅下降',
      summary:
        `当前 7 天支付口径 GMV 为 ${paidGmv.current}，较前 7 天变化 `
        + `${paidGmv.change_percent}%。`,
      metricKeys: ['paidGmv'],
      evidence: paidGmv,
      recommendedAction: {
        priority: 'P0',
        title: '核实成交、订单覆盖与支付归因链路',
      },
    }));
  } else if (
    paidGmv.change_percent !== null
    && paidGmv.change_percent <= MANAGEMENT_THRESHOLDS.paidGmvP1DeclinePercent
  ) {
    findings.push(finding({
      code: 'paid_gmv_decline',
      severity: 'P1',
      title: '支付口径 GMV 明显下降',
      summary:
        `当前 7 天支付口径 GMV 为 ${paidGmv.current}，较前 7 天变化 `
        + `${paidGmv.change_percent}%。`,
      metricKeys: ['paidGmv'],
      evidence: paidGmv,
      recommendedAction: {
        priority: 'P1',
        title: '按订单覆盖、商品和流量拆分 GMV 降幅',
      },
    }));
  }

  if (
    paidOrders.change_percent !== null
    && paidOrders.change_percent <= MANAGEMENT_THRESHOLDS.paidOrdersP1DeclinePercent
  ) {
    findings.push(finding({
      code: 'paid_order_volume_decline',
      severity: 'P1',
      title: '支付订单量明显下降',
      summary:
        `当前 7 天支付订单 ${paidOrders.current}，较前 7 天变化 `
        + `${paidOrders.change_percent}%。`,
      metricKeys: ['paidOrders'],
      evidence: paidOrders,
      recommendedAction: {
        priority: 'P1',
        title: '检查成交来源、履约状态和数据覆盖',
      },
    }));
  }

  if (
    currentPaidGmv !== null
    && currentPaidGmv > 0
    && refundAmount !== null
    && refundAmount > 0
  ) {
    const ratio = Number(((refundAmount / currentPaidGmv) * 100).toFixed(4));
    if (ratio >= MANAGEMENT_THRESHOLDS.refundToPaidGmvWarningPercent) {
      findings.push(finding({
        code: 'refund_scale_vs_paid_gmv',
        severity: 'P1',
        title: '退款金额相对当前支付 GMV 偏高',
        summary:
          `当前 7 天完成退款金额为支付口径 GMV 的 ${ratio}%。`
          + '这是时间窗口比例，不是同批次订单退款率。',
        metricKeys: ['refundAmount', 'paidGmv'],
        evidence: { refund_amount: refundAmount, paid_gmv: currentPaidGmv, ratio_percent: ratio },
        recommendedAction: {
          priority: 'P1',
          title: '按退款完成日期对应的原订单复核高退款原因',
        },
      }));
    }
  }

  if (adCost !== null && adCost > 0 && adGmv !== null && adGmv === 0) {
    findings.push(finding({
      code: 'ad_cost_without_attribution',
      severity: 'P1',
      title: '广告上报成本持续但归因 GMV 为零',
      summary:
        `当前 7 天广告上报成本 ${adCost} USD，归因 GMV 为 0 USD。`
        + '上报成本不是实际现金消耗。',
      metricKeys: ['adReportedCostUsd', 'adAttributedGmvUsd'],
      evidence: { reported_cost_usd: adCost, attributed_gmv_usd: adGmv },
      recommendedAction: {
        priority: 'P1',
        title: '复核归因延迟、订单变化与投放状态',
      },
    }));
  }

  if (
    revenue.current !== null
    && revenue.current > 0
    && revenue.previous !== null
    && revenue.previous > 0
    && settlement.current !== null
    && settlement.previous !== null
  ) {
    const currentRate = (settlement.current / revenue.current) * 100;
    const previousRate = (settlement.previous / revenue.previous) * 100;
    const changePoints = Number((currentRate - previousRate).toFixed(4));
    if (changePoints <= -MANAGEMENT_THRESHOLDS.settlementRateDropP1Points) {
      findings.push(finding({
        code: 'settlement_contribution_rate_drop',
        severity: 'P1',
        title: '平台结算贡献率明显下降',
        summary:
          `当前 7 天平台结算贡献率 ${currentRate.toFixed(2)}%，`
          + `较前 7 天下降 ${Math.abs(changePoints).toFixed(2)} 个百分点。`
          + '平台结算贡献不是利润。',
        metricKeys: ['platformSettlement', 'billedRevenue'],
        evidence: {
          current_rate_percent: Number(currentRate.toFixed(4)),
          previous_rate_percent: Number(previousRate.toFixed(4)),
          change_points: changePoints,
        },
        recommendedAction: {
          priority: 'P1',
          title: '复核账单费用、折扣与未结算交易',
        },
      }));
    }
  }

  if (metrics.lowStockSkus.current !== null && metrics.lowStockSkus.current > 0) {
    findings.push(finding({
      code: 'inventory_low_stock',
      severity: 'P1',
      title: '存在低库存 SKU',
      summary:
        `当前识别 ${metrics.lowStockSkus.current} 个低库存 SKU。`
        + '数量来自库存摘要，不代表可确认销量件数。',
      metricKeys: ['lowStockSkus'],
      evidence: metrics.lowStockSkus,
      recommendedAction: {
        priority: 'P1',
        title: '生成库存与映射复核草案，不自动采购',
      },
    }));
  }

  if (
    metrics.staleFulfillmentOrders.current !== null
    && metrics.staleFulfillmentOrders.current > 0
  ) {
    findings.push(finding({
      code: 'fulfillment_exceptions',
      severity: 'P1',
      title: '存在履约异常订单',
      summary:
        `当前识别 ${metrics.staleFulfillmentOrders.current} 个履约异常订单。`,
      metricKeys: ['staleFulfillmentOrders'],
      evidence: metrics.staleFulfillmentOrders,
      recommendedAction: {
        priority: 'P1',
        title: '按账龄和金额排序并生成内部处理待办',
      },
    }));
  }

  const missingMetrics = Object.values(rows)
    .filter((row) => row.status === 'missing')
    .map((row) => row.key);
  const watermarks = plainObject(input.watermarks) ? input.watermarks : {};
  const missingWatermarks = Object.entries(watermarks)
    .filter(([, value]) => value === null || value === undefined || value === '')
    .map(([key]) => key);
  if (missingMetrics.length > 0 || missingWatermarks.length > 0) {
    findings.push(finding({
      code: 'management_data_incomplete',
      severity: 'P2',
      title: '经营管理输入不完整',
      summary:
        '部分经营指标或数据水位缺失，未将缺失值当作零。',
      metricKeys: missingMetrics,
      evidence: {
        missing_metrics: missingMetrics,
        missing_watermarks: missingWatermarks,
      },
      recommendedAction: {
        priority: 'P2',
        title: '先补齐数据水位和缺失指标再判断趋势',
      },
    }));
  }

  return findings.sort((left, right) => (
    SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]
    || left.code.localeCompare(right.code)
  ));
}

export function buildManagementMonitor(input) {
  if (!plainObject(input)) throw new Error('management monitor input must be an object');
  if (!validDate(input.businessDate)) {
    throw new Error('businessDate must be YYYY-MM-DD');
  }
  if (!plainObject(input.current7d) || !plainObject(input.previous7d)) {
    throw new Error('current7d and previous7d must be objects');
  }
  if (!plainObject(input.watermarks)) {
    throw new Error('watermarks must be an object');
  }
  const currency = input.currency ?? 'SGD';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error('currency must be an ISO-style three-letter code');
  }
  const rows = comparisonRows(input.current7d, input.previous7d);
  const metrics = metricLookup(rows);
  const findings = evaluateFindings(metrics, input);
  const actionDrafts = findings.map((item) => ({
    draft_id: `draft:${item.finding_id}`,
    kind: 'internal_todo',
    status: 'draft',
    source_tool_id: MANAGEMENT_TOOL_ID,
    priority: item.recommended_action.priority,
    title: item.recommended_action.title,
    external_write_allowed: false,
    execution_authority: 'none',
  }));
  const severityCounts = {
    P0: findings.filter((item) => item.severity === 'P0').length,
    P1: findings.filter((item) => item.severity === 'P1').length,
    P2: findings.filter((item) => item.severity === 'P2').length,
  };
  const tool = getInternalTool(MANAGEMENT_TOOL_ID);
  return {
    schema_version: MANAGEMENT_OUTPUT_SCHEMA_VERSION,
    tool_id: tool.toolId,
    tool_version: tool.version,
    business_date: input.businessDate,
    currency,
    input_sha256: hashInternalToolInput(input),
    read_only: true,
    external_write_allowed: false,
    comparisons: rows,
    metrics: Object.fromEntries(rows.map((row) => [row.key, row])),
    findings,
    action_drafts: actionDrafts,
    severity_counts: severityCounts,
    data_quality: {
      status: rows.some((row) => row.status === 'missing') ? 'partial' : 'complete',
      missing_metric_count: rows.filter((row) => row.status === 'missing').length,
      watermarks: input.watermarks,
      coverage_notes: Array.isArray(input.coverageNotes)
        ? input.coverageNotes.filter((value) => typeof value === 'string')
        : [],
    },
    limitations: [...LIMITATIONS],
    evidence_contract: {
      requires_data_as_of: true,
      requires_input_sha256: true,
      requires_human_review_for_internal_actions: true,
      buyer_pii_allowed: false,
    },
  };
}
