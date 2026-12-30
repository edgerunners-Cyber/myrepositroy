const DEFAULT_AWAITING_SHIPMENT_HOURS = 48;
const DEFAULT_TRACKING_STALE_HOURS = 48;
const DEFAULT_TRACKING_MISSING_HOURS = 24;
const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });

function positiveNumber(value, fallback, label) {
  const normalized = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isFinite(normalized) || normalized <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return normalized;
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function hoursBetween(earlier, later) {
  if (!earlier || !later) return null;
  return Math.max(
    0,
    Math.round(((later.getTime() - earlier.getTime()) / 3_600_000) * 10) / 10,
  );
}

function minorOrZero(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (!/^-?\d+$/.test(String(value))) {
    throw new Error('paid total minor must be an integer string');
  }
  return Number(value);
}

function textOrNull(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function observedAt(values) {
  const timestamps = values
    .map(isoOrNull)
    .filter(Boolean)
    .sort();
  return timestamps.at(-1) ?? null;
}

function makeException({
  order,
  type,
  severity,
  ageHours,
  reasons,
  action,
  observed,
}) {
  const orderId = textOrNull(order.orderId ?? order.order_id);
  if (!orderId) throw new Error('fulfillment order id missing');
  const currency = textOrNull(order.currency) ?? 'SGD';
  const paidMinor = minorOrZero(
    order.paidTotalMinor ?? order.paid_total_minor ?? order.payment_total_amount_minor,
  );
  return {
    exception_id: `${type}:${orderId}`,
    order_id: orderId,
    type,
    severity,
    status: textOrNull(order.status) ?? 'UNKNOWN',
    paid_total: {
      minor: String(paidMinor),
      amount: paidMinor / 100,
      currency,
    },
    age_hours: ageHours,
    observed_at: observed,
    reasons,
    requires_external_write: false,
    recommended_internal_action: action.title,
    action_draft: {
      type: 'internal_task',
      title: action.title,
      owner_role: action.ownerRole,
      checklist: action.checklist,
      allow_external_write: false,
    },
  };
}

/**
 * Read-only fulfillment triage. It produces internal task drafts only and
 * never asserts live order state beyond the supplied observation timestamps.
 */
export function analyzeFulfillmentExceptions({
  orders = [],
  packages = [],
  tracking = [],
  now = new Date(),
} = {}, options = {}) {
  if (!Array.isArray(orders) || !Array.isArray(packages) || !Array.isArray(tracking)) {
    throw new Error('fulfillment inputs must be arrays');
  }
  const current = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(current.getTime())) throw new Error('fulfillment now is invalid');
  const awaitingThreshold = positiveNumber(
    options.awaitingShipmentHours,
    DEFAULT_AWAITING_SHIPMENT_HOURS,
    'awaiting shipment threshold',
  );
  const staleTrackingThreshold = positiveNumber(
    options.staleTrackingHours,
    DEFAULT_TRACKING_STALE_HOURS,
    'stale tracking threshold',
  );
  const missingTrackingThreshold = positiveNumber(
    options.missingTrackingHours,
    DEFAULT_TRACKING_MISSING_HOURS,
    'missing tracking threshold',
  );

  const packagesByOrder = new Map();
  for (const item of packages) {
    const orderId = textOrNull(item.orderId ?? item.order_id);
    if (!orderId) continue;
    const list = packagesByOrder.get(orderId) ?? [];
    list.push(item);
    packagesByOrder.set(orderId, list);
  }
  const trackingByOrder = new Map();
  for (const item of tracking) {
    const orderId = textOrNull(item.orderId ?? item.order_id);
    if (!orderId) continue;
    const list = trackingByOrder.get(orderId) ?? [];
    list.push(item);
    trackingByOrder.set(orderId, list);
  }

  const exceptions = [];
  for (const order of orders) {
    const orderId = textOrNull(order.orderId ?? order.order_id);
    if (!orderId) continue;
    const status = String(order.status ?? '').toUpperCase();
    const paidAt = isoOrNull(order.paidAt ?? order.paid_at);
    const updatedAt = isoOrNull(
      order.sourceUpdatedAt ?? order.source_updated_at ?? order.updatedAt ?? order.updated_at,
    );
    const observed = observedAt([
      order.fetchedAt,
      order.fetched_at,
      order.observedAt,
      order.observed_at,
      updatedAt,
    ]);
    const orderPackages = packagesByOrder.get(orderId) ?? [];
    const orderTracking = trackingByOrder.get(orderId) ?? [];
    const hasTracking = orderTracking.some(
      (item) =>
        item.hasTrackingNumber === true
        || item.trackingNumberPresent === true
        || Boolean(textOrNull(item.trackingNumber ?? item.tracking_number)),
    );

    if (status === 'AWAITING_SHIPMENT' && paidAt) {
      const ageHours = hoursBetween(new Date(paidAt), current);
      if (ageHours !== null && ageHours > awaitingThreshold) {
        exceptions.push(makeException({
          order,
          type: 'awaiting_shipment_overdue',
          severity: ageHours > awaitingThreshold * 2 ? 'P1' : 'P2',
          ageHours,
          reasons: [
            `已支付 ${ageHours} 小时仍为待发货`,
            `阈值 ${awaitingThreshold} 小时`,
          ],
          action: {
            title: `核实待发货订单 ${orderId}`,
            ownerRole: 'fulfillment_ops',
            checklist: [
              '刷新订单与履约状态',
              '确认是否已由仓库发出或需要取消',
              '更新内部案件结论',
            ],
          },
          observed,
        }));
      }
    }

    if (status === 'IN_TRANSIT' && paidAt) {
      const ages = orderTracking
        .map((item) =>
          hoursBetween(
            new Date(
              isoOrNull(
                item.lastEventAt
                ?? item.last_event_at
                ?? item.updatedAt
                ?? item.updated_at,
              ) ?? paidAt,
            ),
            current,
          ),
        )
        .filter((value) => value !== null);
      const lastMovementAge = ages.length > 0
        ? Math.min(...ages)
        : hoursBetween(new Date(paidAt), current);
      if (lastMovementAge !== null && lastMovementAge > staleTrackingThreshold) {
        exceptions.push(makeException({
          order,
          type: 'tracking_stalled',
          severity: lastMovementAge > staleTrackingThreshold * 2 ? 'P1' : 'P2',
          ageHours: lastMovementAge,
          reasons: [`运输中 ${lastMovementAge} 小时无更晚 Tracking 记录`],
          action: {
            title: `核实运输停滞订单 ${orderId}`,
            ownerRole: 'fulfillment_ops',
            checklist: ['检查物流最新事件', '判断是否丢件或退回', '记录客服跟进意见'],
          },
          observed,
        }));
      }
      if (!hasTracking && lastMovementAge !== null && lastMovementAge > missingTrackingThreshold) {
        exceptions.push(makeException({
          order,
          type: 'tracking_missing',
          severity: 'P1',
          ageHours: lastMovementAge,
          reasons: ['运输中订单未发现可用 Tracking 号'],
          action: {
            title: `补齐订单 ${orderId} 的物流信息`,
            ownerRole: 'fulfillment_ops',
            checklist: ['核实包裹是否已交接', '向仓库确认物流单号', '更新内部履约案件'],
          },
          observed,
        }));
      }
    }

    if (status === 'CANCELLED' && (orderPackages.length > 0 || orderTracking.length > 0)) {
      exceptions.push(makeException({
        order,
        type: 'cancelled_order_has_fulfillment',
        severity: 'P1',
        ageHours: hoursBetween(new Date(paidAt ?? updatedAt ?? current.toISOString()), current),
        reasons: [
          `已取消订单仍关联 ${orderPackages.length} 个包裹和 ${orderTracking.length} 条 Tracking 记录`,
        ],
        action: {
          title: `核实取消订单 ${orderId} 的履约残留`,
          ownerRole: 'fulfillment_ops',
          checklist: ['确认仓库是否停止发货', '核实是否存在实际出库', '记录是否需要库存回补'],
        },
        observed,
      }));
    }
  }

  const deduplicated = [
    ...new Map(
      exceptions.map((item) => [item.exception_id, item]),
    ).values(),
  ].sort((left, right) =>
    SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]
    || right.paid_total.minor.length - left.paid_total.minor.length
    || right.paid_total.amount - left.paid_total.amount
    || (right.age_hours ?? 0) - (left.age_hours ?? 0)
    || left.exception_id.localeCompare(right.exception_id),
  );
  const bySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 };
  const byType = {};
  for (const item of deduplicated) {
    bySeverity[item.severity] += 1;
    byType[item.type] = (byType[item.type] ?? 0) + 1;
  }
  return {
    tool_id: 'internal.fulfillment.exception_triage',
    tool_version: 'v1',
    read_only: true,
    external_writes: 0,
    generated_at: current.toISOString(),
    summary: {
      orders_evaluated: orders.length,
      exceptions: deduplicated.length,
      by_severity: bySeverity,
      by_type: byType,
    },
    exceptions: deduplicated,
    limits: [
      '只基于输入快照给出内部处置建议，不代表实时履约状态。',
      '不得自动修改订单、包裹、物流或取消状态。',
      '输出不包含买家姓名、地址、电话、邮箱或 Tracking 原文。',
    ],
  };
}
