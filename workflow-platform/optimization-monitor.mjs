const SGT_TIME_ZONE = 'Asia/Singapore';
const CHECKPOINT_DAYS = Object.freeze([7, 14, 21, 30]);
const DEFAULT_REPORTING_LAG_DAYS = 1;
const MINIMUM_COMBINED_IMPRESSIONS = 100;

function finiteNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function integerMetric(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function moneyAmount(value) {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
  ) return null;
  const amount = Number(value.amount);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function moneyCurrency(value) {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
    || typeof value.currency !== 'string'
    || !/^[A-Z]{3}$/.test(value.currency)
  ) return null;
  return value.currency;
}

export function sgtDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error('OPTIMIZATION_MONITOR_DATE_INVALID');
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SGT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${byType.year}-${byType.month}-${byType.day}`;
}

export function shiftDate(dateString, days) {
  if (
    typeof dateString !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(dateString)
    || !Number.isSafeInteger(days)
  ) {
    throw new Error('OPTIMIZATION_MONITOR_DATE_INVALID');
  }
  const timestamp = Date.parse(`${dateString}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp)) {
    throw new Error('OPTIMIZATION_MONITOR_DATE_INVALID');
  }
  return new Date(timestamp + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export function buildOptimizationCheckpointWindows(
  effectiveAt,
  now = new Date(),
  reportingLagDays = DEFAULT_REPORTING_LAG_DAYS,
) {
  if (
    !Number.isSafeInteger(reportingLagDays)
    || reportingLagDays < 0
    || reportingLagDays > 7
  ) {
    throw new Error('OPTIMIZATION_MONITOR_LAG_INVALID');
  }
  const today = sgtDate(now);
  const effectiveDate = sgtDate(effectiveAt);
  const measurementStart = shiftDate(effectiveDate, 1);
  const baseline = {
    checkpointDay: 0,
    windowStart: shiftDate(effectiveDate, -7),
    windowEnd: effectiveDate,
    dueAt: effectiveDate,
    due: today >= effectiveDate,
  };
  return [
    baseline,
    ...CHECKPOINT_DAYS.map((checkpointDay) => {
      const windowEnd = shiftDate(measurementStart, checkpointDay);
      const dueAt = shiftDate(windowEnd, reportingLagDays);
      return {
        checkpointDay,
        windowStart: measurementStart,
        windowEnd,
        dueAt,
        due: today >= dueAt,
      };
    }),
  ];
}

export function summarizeProductPerformance(productMetrics) {
  const total = productMetrics?.total_performance;
  const qualityFlags = [];
  let blocking = false;
  if (
    total === null
    || typeof total !== 'object'
    || Array.isArray(total)
  ) {
    qualityFlags.push('TOTAL_PERFORMANCE_MISSING');
    blocking = true;
  }
  const section = total && typeof total === 'object' && !Array.isArray(total)
    ? total
    : {};
  const gmvAmount = moneyAmount(section.gmv);
  const refundAmount = moneyAmount(section.refunds);
  const gpmAmount = moneyAmount(section.gpm);
  const currencies = [
    moneyCurrency(section.gmv),
    moneyCurrency(section.refunds),
    moneyCurrency(section.gpm),
  ].filter(Boolean);
  if (new Set(currencies).size > 1) {
    qualityFlags.push('CURRENCY_MISMATCH');
    blocking = true;
  }
  if (gmvAmount === null) {
    qualityFlags.push('MONEY_METRIC_MISSING');
    blocking = true;
  }
  if (refundAmount === null) {
    qualityFlags.push('REFUND_METRIC_UNAVAILABLE');
  }
  const metrics = {
    schema_version: 'optimization-product-performance.v1',
    currency: currencies[0] ?? null,
    product_impressions: integerMetric(section.product_impressions),
    unique_product_impressions:
      integerMetric(section.unique_product_impressions),
    product_clicks: integerMetric(section.product_clicks),
    unique_clicks: integerMetric(section.unique_clicks),
    add_cart_count: integerMetric(section.add_cart_count),
    add_cart_users: integerMetric(section.add_cart_users),
    orders: integerMetric(section.orders),
    sku_orders: integerMetric(section.sku_orders),
    items_sold: integerMetric(section.items_sold),
    gmv_amount: gmvAmount === null ? '0' : String(gmvAmount),
    refund_amount: refundAmount === null ? '0' : String(refundAmount),
    refund_metric_available: refundAmount !== null,
    refunded_items: integerMetric(section.refunded_items),
    refund_customers: integerMetric(section.refund_customers),
    gpm_amount: gpmAmount === null ? '0' : String(gpmAmount),
    ctr: finiteNumber(section.ctr),
    click_order_rate: finiteNumber(section.click_order_rate),
    add_cart_rate: finiteNumber(section.add_cart_rate),
  };
  return {
    metrics,
    qualityFlags,
    complete: !blocking,
  };
}

export function zeroProductPerformanceSummary(currency = 'SGD') {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error('OPTIMIZATION_MONITOR_ZERO_CURRENCY_INVALID');
  }
  return {
    metrics: {
      schema_version: 'optimization-product-performance.v1',
      currency,
      product_impressions: 0,
      unique_product_impressions: 0,
      product_clicks: 0,
      unique_clicks: 0,
      add_cart_count: 0,
      add_cart_users: 0,
      orders: 0,
      sku_orders: 0,
      items_sold: 0,
      gmv_amount: '0',
      refund_amount: '0',
      refund_metric_available: true,
      refunded_items: 0,
      refund_customers: 0,
      gpm_amount: '0',
      ctr: 0,
      click_order_rate: 0,
      add_cart_rate: 0,
    },
    qualityFlags: [],
    complete: true,
  };
}

function relativeChange(current, baseline) {
  if (baseline === 0) {
    if (current === 0) return 0;
    return current > 0 ? 1 : -1;
  }
  return (current - baseline) / baseline;
}

function daily(value, days) {
  return value / days;
}

function refundRate(metrics) {
  const gmv = finiteNumber(metrics.gmv_amount);
  const refund = finiteNumber(metrics.refund_amount);
  return gmv > 0 ? refund / gmv : 0;
}

export function evaluateOptimizationPerformance({
  baseline,
  current,
  currentDays,
}) {
  if (!Number.isSafeInteger(currentDays) || currentDays < 7) {
    throw new Error('OPTIMIZATION_MONITOR_CURRENT_DAYS_INVALID');
  }
  if (
    baseline?.sampleState !== 'complete'
    || current?.sampleState !== 'complete'
  ) {
    return {
      decision: 'inconclusive',
      action: 'manual_review',
      reasonCodes: ['INCOMPLETE_SAMPLE'],
      deltas: {},
    };
  }
  const base = baseline.metrics;
  const curr = current.metrics;
  if (
    !base
    || !curr
    || base.currency !== curr.currency
    || !base.currency
  ) {
    return {
      decision: 'inconclusive',
      action: 'manual_review',
      reasonCodes: ['CURRENCY_OR_METRICS_MISMATCH'],
      deltas: {},
    };
  }
  if (
    base.refund_metric_available === false
    || curr.refund_metric_available === false
  ) {
    return {
      decision: 'inconclusive',
      action: 'manual_review',
      reasonCodes: ['REFUND_GUARDRAIL_UNAVAILABLE'],
      deltas: {},
    };
  }
  const combinedImpressions = (
    finiteNumber(base.product_impressions)
    + finiteNumber(curr.product_impressions)
  );
  if (combinedImpressions < MINIMUM_COMBINED_IMPRESSIONS) {
    return {
      decision: 'inconclusive',
      action: 'manual_review',
      reasonCodes: ['INSUFFICIENT_IMPRESSIONS'],
      deltas: {
        combined_impressions: combinedImpressions,
      },
    };
  }
  const baseDailyGmv = daily(finiteNumber(base.gmv_amount), 7);
  const currDailyGmv = daily(finiteNumber(curr.gmv_amount), currentDays);
  const baseDailyOrders = daily(finiteNumber(base.orders), 7);
  const currDailyOrders = daily(finiteNumber(curr.orders), currentDays);
  const baseDailyClicks = daily(finiteNumber(base.product_clicks), 7);
  const currDailyClicks = daily(
    finiteNumber(curr.product_clicks),
    currentDays,
  );
  const baseDailyCart = daily(finiteNumber(base.add_cart_count), 7);
  const currDailyCart = daily(
    finiteNumber(curr.add_cart_count),
    currentDays,
  );
  const deltas = {
    gmv_daily: relativeChange(currDailyGmv, baseDailyGmv),
    orders_daily: relativeChange(currDailyOrders, baseDailyOrders),
    product_clicks_daily: relativeChange(
      currDailyClicks,
      baseDailyClicks,
    ),
    add_cart_daily: relativeChange(currDailyCart, baseDailyCart),
    refund_rate_points: refundRate(curr) - refundRate(base),
    combined_impressions: combinedImpressions,
  };
  if (
    deltas.gmv_daily <= -0.2
    || (
      baseDailyOrders > 0
      && deltas.orders_daily <= -0.3
    )
    || deltas.refund_rate_points >= 0.1
  ) {
    return {
      decision: 'worse',
      action: 'reoptimize',
      reasonCodes: ['MEASURED_DETERIORATION'],
      deltas,
    };
  }
  const commercialImprovement = deltas.gmv_daily >= 0.1;
  const funnelImprovement = (
    deltas.product_clicks_daily >= 0.2
    && deltas.add_cart_daily >= 0.2
    && deltas.gmv_daily >= -0.05
  );
  if (commercialImprovement || funnelImprovement) {
    return {
      decision: 'improved',
      action: 'hold',
      reasonCodes: [
        ...(commercialImprovement ? ['GMV_IMPROVED'] : []),
        ...(funnelImprovement ? ['FUNNEL_IMPROVED'] : []),
      ],
      deltas,
    };
  }
  if (
    Math.abs(deltas.gmv_daily) <= 0.1
    && Math.abs(deltas.orders_daily) <= 0.1
    && Math.abs(deltas.product_clicks_daily) <= 0.15
    && Math.abs(deltas.add_cart_daily) <= 0.15
    && deltas.refund_rate_points < 0.05
  ) {
    return {
      decision: 'no_effect',
      action: 'reoptimize',
      reasonCodes: ['NO_MEASURABLE_CHANGE'],
      deltas,
    };
  }
  return {
    decision: 'inconclusive',
    action: 'manual_review',
    reasonCodes: ['MIXED_OR_NOISY_SIGNAL'],
    deltas,
  };
}

export function optimizationEvaluationPolicy() {
  return {
    timezone: SGT_TIME_ZONE,
    reportingLagDays: DEFAULT_REPORTING_LAG_DAYS,
    baselineDays: 7,
    checkpointDays: [...CHECKPOINT_DAYS],
    minimumCombinedImpressions: MINIMUM_COMBINED_IMPRESSIONS,
    improved: {
      gmvDailyUplift: 0.1,
      funnelClicksUplift: 0.2,
      funnelAddCartUplift: 0.2,
    },
    worse: {
      gmvDailyDecline: -0.2,
      ordersDailyDecline: -0.3,
      refundRatePointIncrease: 0.1,
    },
    noEffect: {
      gmvDailyAbsoluteChange: 0.1,
      ordersDailyAbsoluteChange: 0.1,
      clicksDailyAbsoluteChange: 0.15,
      addCartDailyAbsoluteChange: 0.15,
    },
  };
}

export function shouldEvaluateOptimizationCheckpoint(
  priorDecisions,
  checkpointDay,
) {
  if (!Array.isArray(priorDecisions)) {
    throw new Error('OPTIMIZATION_MONITOR_DECISIONS_INVALID');
  }
  if (!CHECKPOINT_DAYS.includes(checkpointDay)) {
    throw new Error('OPTIMIZATION_MONITOR_CHECKPOINT_INVALID');
  }
  const improved = priorDecisions.some(
    (decision) => decision?.decision === 'improved',
  );
  return !(improved && checkpointDay < 30);
}
