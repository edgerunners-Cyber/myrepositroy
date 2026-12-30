const COMPLETED_REFUND_STATUS = 'RETURN_OR_REFUND_REQUEST_COMPLETE';
const PRIORITY_ORDER = Object.freeze({ P1: 1, P2: 2, P3: 3 });

function nonNegativeInteger(value, label) {
  const normalized = Number(value ?? 0);
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return normalized;
}

function integerAmount(value, label) {
  const normalized = String(value ?? '0');
  if (!/^-?\d+$/.test(normalized)) {
    throw new Error(`${label} must be an integer minor-unit string`);
  }
  const amount = BigInt(normalized);
  if (amount < 0n) {
    throw new Error(`${label} must not be negative`);
  }
  return amount;
}

function ratio(numerator, denominator) {
  const top = typeof numerator === 'bigint' ? numerator : BigInt(numerator);
  const bottom = typeof denominator === 'bigint' ? denominator : BigInt(denominator);
  if (bottom === 0n) return null;
  return Number((Number(top) / Number(bottom)).toFixed(4));
}

function normalizeSku(sku, index, thresholds) {
  if (!sku || typeof sku !== 'object' || Array.isArray(sku)) {
    throw new Error(`sku[${index}] invalid`);
  }
  const skuId = String(sku.sku_id ?? sku.skuId ?? '').trim();
  const sellerSku = String(sku.seller_sku ?? sku.sellerSku ?? skuId).trim();
  if (!skuId) throw new Error(`sku[${index}] identity missing`);
  const completedOrders = nonNegativeInteger(
    sku.completed_orders ?? sku.completedOrders ?? 0,
    `${skuId} completed orders`,
  );
  const completedLines = nonNegativeInteger(
    sku.completed_lines ?? sku.completedLines ?? 0,
    `${skuId} completed lines`,
  );
  const completedRefunds = nonNegativeInteger(
    sku.completed_refunds ?? sku.completedRefunds ?? 0,
    `${skuId} completed refunds`,
  );
  const refundAmount = integerAmount(
    sku.refund_amount_minor ?? sku.refundAmountMinor,
    `${skuId} refund amount`,
  );
  const salesSubtotal = integerAmount(
    sku.buyer_product_subtotal_minor ?? sku.buyerProductSubtotalMinor,
    `${skuId} completed sales subtotal`,
  );
  const recentRefunds = nonNegativeInteger(
    sku.recent_completed_refunds ?? sku.recentCompletedRefunds ?? 0,
    `${skuId} recent completed refunds`,
  );
  const previousRefunds = nonNegativeInteger(
    sku.previous_completed_refunds ?? sku.previousCompletedRefunds ?? 0,
    `${skuId} previous completed refunds`,
  );
  const refundRate = ratio(refundAmount, salesSubtotal);
  const countRate = ratio(completedRefunds, completedOrders);
  const sampleSufficient =
    completedOrders >= thresholds.minimumCompletedOrders
    && completedRefunds >= thresholds.minimumCompletedRefunds;
  const recentSpike =
    recentRefunds >= thresholds.minimumRecentRefunds
    && (previousRefunds === 0
      ? recentRefunds >= thresholds.minimumRecentRefunds
      : recentRefunds >= previousRefunds * thresholds.spikeMultiple);
  const workItems = [];
  if (completedRefunds > 0 && salesSubtotal === 0n) {
    workItems.push({
      work_item_id: `refund:${skuId}:refund_without_completed_sales`,
      sku_id: skuId,
      seller_sku: sellerSku,
      kind: 'refund_without_recent_completed_sales',
      priority: 'P2',
      recommended_action:
        '核对退款对应订单是否早于当前完成销售窗口，不能直接认定为本期销售损失。',
      requires_human_review: true,
      causal_claim_allowed: false,
    });
  }
  if (completedRefunds > 0 && !sampleSufficient) {
    workItems.push({
      work_item_id: `refund:${skuId}:insufficient_sample`,
      sku_id: skuId,
      seller_sku: sellerSku,
      kind: 'insufficient_sample_review',
      priority: 'P3',
      recommended_action:
        '保留人工复核，不用当前小样本判定商品质量、履约或广告问题。',
      requires_human_review: true,
      causal_claim_allowed: false,
    });
  } else if (
    completedRefunds > 0
    && (
      (refundRate !== null && refundRate >= thresholds.highAmountRefundRate)
      || (countRate !== null && countRate >= thresholds.highCountRefundRate)
    )
  ) {
    workItems.push({
      work_item_id: `refund:${skuId}:high_refund_risk`,
      sku_id: skuId,
      seller_sku: sellerSku,
      kind: 'high_refund_risk',
      priority: 'P1',
      recommended_action:
        '按订单、履约、完成退款时间和商品批次复核原因，再决定是否调整广告或商品策略。',
      requires_human_review: true,
      causal_claim_allowed: false,
    });
  } else if (completedRefunds > 0) {
    workItems.push({
      work_item_id: `refund:${skuId}:refund_review`,
      sku_id: skuId,
      seller_sku: sellerSku,
      kind: 'routine_refund_review',
      priority: 'P2',
      recommended_action:
        '保留常规退款观察，结合后续订单和完成退款变化判断趋势。',
      requires_human_review: true,
      causal_claim_allowed: false,
    });
  }
  if (recentSpike) {
    workItems.push({
      work_item_id: `refund:${skuId}:recent_spike`,
      sku_id: skuId,
      seller_sku: sellerSku,
      kind: 'recent_refund_spike',
      priority: 'P1',
      recommended_action:
        '复核最近窗口的已完成退款事件及对应订单，确认是否为集中异常。',
      requires_human_review: true,
      causal_claim_allowed: false,
    });
  }
  return {
    sku_id: skuId,
    seller_sku: sellerSku,
    metrics: {
      completed_orders: completedOrders,
      completed_order_lines: completedLines,
      completed_refunds: completedRefunds,
      completed_sales_subtotal_minor: salesSubtotal.toString(),
      refund_amount_minor: refundAmount.toString(),
      refund_to_completed_sales_ratio: refundRate,
      refund_to_completed_orders_ratio: countRate,
      recent_completed_refunds: recentRefunds,
      previous_completed_refunds: previousRefunds,
      recent_refund_spike: recentSpike,
      sample_sufficient: sampleSufficient,
    },
    work_items: workItems.sort(
      (left, right) =>
        PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
        || left.kind.localeCompare(right.kind),
    ),
  };
}

export function diagnoseSkuRefunds({
  skus = [],
  refundStatus = COMPLETED_REFUND_STATUS,
  minimumCompletedOrders = 20,
  minimumCompletedRefunds = 5,
  highAmountRefundRate = 0.2,
  highCountRefundRate = 0.2,
  minimumRecentRefunds = 3,
  spikeMultiple = 2,
} = {}) {
  if (!Array.isArray(skus)) throw new Error('skus must be an array');
  if (refundStatus !== COMPLETED_REFUND_STATUS) {
    throw new Error('refund diagnosis accepts completed refunds only');
  }
  const thresholds = {
    minimumCompletedOrders: nonNegativeInteger(
      minimumCompletedOrders,
      'minimum completed orders',
    ),
    minimumCompletedRefunds: nonNegativeInteger(
      minimumCompletedRefunds,
      'minimum completed refunds',
    ),
    highAmountRefundRate: Number(highAmountRefundRate),
    highCountRefundRate: Number(highCountRefundRate),
    minimumRecentRefunds: nonNegativeInteger(
      minimumRecentRefunds,
      'minimum recent refunds',
    ),
    spikeMultiple: Number(spikeMultiple),
  };
  if (
    !Number.isFinite(thresholds.highAmountRefundRate)
    || !Number.isFinite(thresholds.highCountRefundRate)
    || !Number.isFinite(thresholds.spikeMultiple)
    || thresholds.spikeMultiple < 1
  ) {
    throw new Error('refund diagnosis thresholds invalid');
  }

  const normalized = skus
    .map((sku, index) => normalizeSku(sku, index, thresholds))
    .sort((left, right) => left.sku_id.localeCompare(right.sku_id));
  const identities = new Set();
  for (const sku of normalized) {
    if (identities.has(sku.sku_id)) {
      throw new Error(`duplicate refund diagnosis SKU: ${sku.sku_id}`);
    }
    identities.add(sku.sku_id);
  }
  const allItems = normalized.flatMap((sku) => sku.work_items);
  return {
    scope: 'sku_refund_diagnosis',
    refund_status_scope: COMPLETED_REFUND_STATUS,
    skus: normalized,
    summary: {
      sku_count: normalized.length,
      skus_with_completed_refunds: normalized.filter(
        (sku) => sku.metrics.completed_refunds > 0,
      ).length,
      insufficient_sample_skus: normalized.filter(
        (sku) => !sku.metrics.sample_sufficient,
      ).length,
      p1_work_items: allItems.filter((item) => item.priority === 'P1').length,
      p2_work_items: allItems.filter((item) => item.priority === 'P2').length,
      p3_work_items: allItems.filter((item) => item.priority === 'P3').length,
      work_item_count: allItems.length,
    },
    action_cards: allItems.map((item) => ({
      card_id: `card:${item.work_item_id}`,
      priority: item.priority,
      title: item.kind,
      sku_id: item.sku_id,
      seller_sku: item.seller_sku,
      action: item.recommended_action,
      status: 'open',
      decision: 'pending_human_review',
      external_execution_allowed: false,
    })),
    guardrails: {
      completed_after_sales_only: true,
      order_lines_are_not_units: true,
      causal_claim_allowed: false,
      automatic_refund_action_allowed: false,
      automatic_ad_change_allowed: false,
      missing_data_is_not_zero: true,
      external_write_authorized: false,
    },
  };
}
