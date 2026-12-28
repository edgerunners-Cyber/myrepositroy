import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const startedAt = process.hrtime.bigint();
const configuredTimeoutMs = Number(
  process.env.TIKTOK_SHOP_REFUND_DIAG_QUERY_TIMEOUT_MS || 15_000,
);
if (
  !Number.isInteger(configuredTimeoutMs) ||
  configuredTimeoutMs < 1_000 ||
  configuredTimeoutMs > 60_000
) {
  throw new Error(
    'TIKTOK_SHOP_REFUND_DIAG_QUERY_TIMEOUT_MS must be an integer from 1000 to 60000',
  );
}

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function loadJsonReport(relativePath, label) {
  const absolutePath = path.resolve(projectRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`${label} missing: ${relativePath}`);
  }
  return {
    relativePath,
    absolutePath,
    sha256: sha256File(absolutePath),
    report: JSON.parse(fs.readFileSync(absolutePath, 'utf8')),
  };
}

async function timedQuery(label, query, parameters = []) {
  const client = await pool.connect();
  const started = process.hrtime.bigint();
  try {
    await client.query('BEGIN');
    await client.query(
      `SET LOCAL statement_timeout = '${configuredTimeoutMs}ms'`,
    );
    const result = await client.query(query, parameters);
    await client.query('COMMIT');
    return {
      label,
      rows: result.rows,
      elapsed_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original query error.
    }
    const elapsedMs = Number(
      (process.hrtime.bigint() - started) / 1_000_000n,
    );
    throw new Error(
      `${label} failed after ${elapsedMs}ms with statement_timeout=${configuredTimeoutMs}ms: ${error.message}`,
      { cause: error },
    );
  } finally {
    client.release();
  }
}

function sumBigInts(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

function sortedStringKeys(values) {
  return [...values].sort((left, right) => String(left).localeCompare(String(right)));
}

function aggregateRows(rows, getKey) {
  const groups = new Map();
  for (const row of rows) {
    const key = getKey(row);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        returnIds: new Set(),
        orderIds: new Set(),
        refunded_lines: 0,
        refund_product_subtotal_minor: 0n,
        refund_amount_minor: 0n,
        first_completion_at_utc: null,
        latest_completion_at_utc: null,
      };
      groups.set(key, group);
    }
    group.returnIds.add(row.return_id);
    group.orderIds.add(row.order_id);
    group.refunded_lines += 1;
    group.refund_product_subtotal_minor += BigInt(
      row.refund_product_subtotal_minor,
    );
    group.refund_amount_minor += BigInt(row.refund_amount_minor);
    if (
      group.first_completion_at_utc === null ||
      row.completion_at_utc < group.first_completion_at_utc
    ) {
      group.first_completion_at_utc = row.completion_at_utc;
    }
    if (
      group.latest_completion_at_utc === null ||
      row.completion_at_utc > group.latest_completion_at_utc
    ) {
      group.latest_completion_at_utc = row.completion_at_utc;
    }
  }
  return [...groups.values()]
    .map((group) => ({
      key: group.key,
      assigned_completed_refund_cases: group.returnIds.size,
      distinct_refunded_orders: group.orderIds.size,
      refunded_lines: group.refunded_lines,
      refund_product_subtotal_minor:
        group.refund_product_subtotal_minor.toString(),
      refund_amount_minor: group.refund_amount_minor.toString(),
      first_completion_at_utc: group.first_completion_at_utc,
      latest_completion_at_utc: group.latest_completion_at_utc,
    }))
    .sort(
      (left, right) =>
        right.refunded_lines - left.refunded_lines ||
        Number(
          BigInt(right.refund_product_subtotal_minor) -
            BigInt(left.refund_product_subtotal_minor),
        ) ||
        String(left.key).localeCompare(String(right.key)),
    );
}

function groupByKey(rows, field, label) {
  return aggregateRows(rows, (row) => row[field]).map((group) => ({
    [label]: group.key,
    assigned_completed_refund_cases:
      group.assigned_completed_refund_cases,
    distinct_refunded_orders: group.distinct_refunded_orders,
    refunded_lines: group.refunded_lines,
    refund_product_subtotal_minor: group.refund_product_subtotal_minor,
    refund_amount_minor: group.refund_amount_minor,
    first_completion_at_utc: group.first_completion_at_utc,
    latest_completion_at_utc: group.latest_completion_at_utc,
  }));
}

function windowForAge(ageDays) {
  if (ageDays <= 30) {
    return '0_to_30_days';
  }
  if (ageDays <= 90) {
    return '31_to_90_days';
  }
  return 'over_90_days';
}

function groupOrders(orders, getKey, field, label) {
  const groups = new Map();
  for (const order of orders) {
    const key = getKey(order);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        orders: 0,
        first_paid_at_utc: null,
        latest_paid_at_utc: null,
      };
      groups.set(key, group);
    }
    group.orders += 1;
    if (order.paid_at_utc) {
      if (
        group.first_paid_at_utc === null ||
        order.paid_at_utc < group.first_paid_at_utc
      ) {
        group.first_paid_at_utc = order.paid_at_utc;
      }
      if (
        group.latest_paid_at_utc === null ||
        order.paid_at_utc > group.latest_paid_at_utc
      ) {
        group.latest_paid_at_utc = order.paid_at_utc;
      }
    }
  }
  return [...groups.values()]
    .map((group) => ({
      [label]: group.key,
      orders: group.orders,
      first_paid_at_utc: group.first_paid_at_utc,
      latest_paid_at_utc: group.latest_paid_at_utc,
    }))
    .sort(
      (left, right) =>
        right.orders - left.orders ||
        String(left[label]).localeCompare(String(right[label])),
    );
}

try {
  const sourceRisk = loadJsonReport(
    'reports/SG-p1a-completed-refund-risk.json',
    'completed refund risk report',
  );
  if (sourceRisk.report.report_version !== 'p1a-completed-refund-risk-v1') {
    throw new Error(
      `unexpected source report version: ${sourceRisk.report.report_version}`,
    );
  }

  const amountCandidates =
    sourceRisk.report.candidate_rankings
      .by_completed_refund_product_subtotal;
  const intensityCandidates =
    sourceRisk.report.candidate_rankings
      .by_refund_product_value_intensity;
  if (
    !Array.isArray(amountCandidates) ||
    !Array.isArray(intensityCandidates)
  ) {
    throw new Error('source report candidate rankings missing');
  }

  const candidateMap = new Map();
  for (const [ranking, rows] of [
    ['completed_refund_product_subtotal_top5', amountCandidates],
    ['refund_product_value_intensity_top5', intensityCandidates],
  ]) {
    for (const row of rows) {
      const current = candidateMap.get(row.sku_id) || {
        sku_id: row.sku_id,
        seller_sku: row.seller_sku,
        sku_name: row.sku_name,
        product_name: row.product_name,
        selection_memberships: [],
        p1a_risk_metrics: {
          completed_refund_cases:
            row.completed_refund_metrics.completed_refund_cases,
          refunded_orders:
            row.completed_refund_metrics.refunded_orders,
          refunded_lines:
            row.completed_refund_metrics.refunded_lines,
          matched_completed_sales_lines:
            row.completed_refund_metrics
              .matched_completed_sales_lines,
          unmatched_refund_lines:
            row.completed_refund_metrics.unmatched_refund_lines,
          refund_product_subtotal_minor:
            row.completed_refund_metrics
              .refund_product_subtotal_minor,
          refund_amount_minor:
            row.completed_refund_metrics.refund_amount_minor,
        },
      };
      current.selection_memberships.push({
        ranking,
        candidate_rank: row.candidate_rank,
      });
      candidateMap.set(row.sku_id, current);
    }
  }
  const candidates = [...candidateMap.values()].map((candidate) => ({
    ...candidate,
    selection_memberships: candidate.selection_memberships.sort(
      (left, right) =>
        left.ranking.localeCompare(right.ranking),
    ),
  }));

  const shopResult = await timedQuery(
    'selected_sg_shop',
    `
      SELECT shop_id, region, shop_name
      FROM meta.authorized_shop
      WHERE selected AND authorized AND region = 'SG'
    `,
  );
  const [shop] = shopResult.rows;
  if (!shop) {
    throw new Error('no selected authorized SG shop');
  }
  if (sourceRisk.report.shop?.shop_id !== shop.shop_id) {
    throw new Error('source completed refund report belongs to another shop');
  }

  const refundResult = await timedQuery(
    'candidate_completed_refund_reason_and_time_rows',
    `
      SELECT rli.sku_id,
             rli.return_id,
             r.order_id,
             r.return_type,
             COALESCE(rs.return_reason, 'UNKNOWN') AS return_reason,
             COALESCE(rs.return_reason_text, '') AS return_reason_text,
             rli.refund_subtotal_minor::text
               AS refund_product_subtotal_minor,
             rli.refund_amount_minor::text AS refund_amount_minor,
             to_char(
               r.source_created_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS return_created_at_utc,
             to_char(
               r.source_updated_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS completion_at_utc
      FROM mart.refund_line_item_latest AS rli
      JOIN mart.completed_refund_latest AS r
        ON r.shop_id = rli.shop_id
       AND r.return_id = rli.return_id
      JOIN core.return_snapshot AS rs
        ON rs.shop_id = r.shop_id
       AND rs.return_id = r.return_id
       AND rs.record_hash = r.record_hash
      WHERE rli.shop_id = $1
        AND rli.sku_id = ANY($2::text[])
      ORDER BY rli.sku_id, r.return_id, rli.order_line_item_id
    `,
    [shop.shop_id, candidates.map((candidate) => candidate.sku_id)],
  );

  const orderIds = sortedStringKeys(
    new Set(refundResult.rows.map((row) => row.order_id)),
  );
  const orderResult = await timedQuery(
    'refunded_order_structure',
    `
      WITH current_order_lines AS (
        SELECT l.order_id, count(*)::int AS current_order_line_count
        FROM mart.order_line_latest AS l
        WHERE l.shop_id = $1
          AND l.order_id = ANY($2::text[])
        GROUP BY l.order_id
      )
      SELECT o.order_id,
             o.status AS order_status,
             o.is_sample_order,
             o.is_replacement_order,
             o.paid_at IS NOT NULL AS had_paid_at,
             o.line_item_count AS declared_order_line_count,
             COALESCE(l.current_order_line_count, 0)::int
               AS current_order_line_count,
             to_char(
               o.paid_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS paid_at_utc,
             to_char(
               o.paid_at AT TIME ZONE 'UTC',
               'YYYY-MM'
             ) AS paid_month_utc,
             to_char(
               o.source_created_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS source_created_at_utc
      FROM mart.order_latest AS o
      LEFT JOIN current_order_lines AS l
        ON l.order_id = o.order_id
      WHERE o.shop_id = $1
        AND o.order_id = ANY($2::text[])
      ORDER BY o.order_id
    `,
    [shop.shop_id, orderIds],
  );
  const ordersById = new Map(
    orderResult.rows.map((order) => [order.order_id, order]),
  );

  const completionWindowAnchor = sourceRisk.report.data_as_of?.orders;
  if (!completionWindowAnchor || Number.isNaN(Date.parse(completionWindowAnchor))) {
    throw new Error('source report order data cutoff missing or invalid');
  }
  const anchorMs = Date.parse(completionWindowAnchor);
  for (const row of refundResult.rows) {
    const ageDays = Math.floor(
      (anchorMs - Date.parse(row.completion_at_utc)) / 86_400_000,
    );
    if (ageDays < 0) {
      throw new Error('candidate completion is newer than source order cutoff');
    }
    row.completion_age_days_at_source_cutoff = ageDays;
    row.completion_window_at_source_cutoff = windowForAge(ageDays);
    row.completion_month_utc = row.completion_at_utc.slice(0, 7);
  }

  const assertions = [];
  function assertEqual(name, actual, expected) {
    assertions.push({
      name,
      actual: String(actual),
      expected: String(expected),
      passed: String(actual) === String(expected),
    });
  }

  assertEqual('source_amount_candidate_count', amountCandidates.length, 5);
  assertEqual(
    'source_intensity_candidate_count',
    intensityCandidates.length,
    5,
  );
  assertEqual('candidate_union_count', candidates.length, 7);
  assertEqual(
    'amount_ranking_unique_sku_count',
    new Set(amountCandidates.map((row) => row.sku_id)).size,
    5,
  );
  assertEqual(
    'intensity_ranking_unique_sku_count',
    new Set(intensityCandidates.map((row) => row.sku_id)).size,
    5,
  );
  assertEqual('refunded_order_query_count', orderResult.rows.length, orderIds.length);

  const candidateReports = candidates.map((candidate) => {
    const rows = refundResult.rows.filter(
      (row) => row.sku_id === candidate.sku_id,
    );
    const aggregate = aggregateRows(rows, () => candidate.sku_id);
    const overall = aggregate[0] || {
      assigned_completed_refund_cases: 0,
      distinct_refunded_orders: 0,
      refunded_lines: 0,
      refund_product_subtotal_minor: '0',
      refund_amount_minor: '0',
      first_completion_at_utc: null,
      latest_completion_at_utc: null,
    };
    const candidateOrderIds = sortedStringKeys(
      new Set(rows.map((row) => row.order_id)),
    );
    const candidateOrders = candidateOrderIds
      .map((orderId) => ordersById.get(orderId))
      .filter(Boolean);
    const byReturnType = groupByKey(rows, 'return_type', 'return_type');
    const byReason = groupByKey(
      rows,
      'return_reason',
      'return_reason',
    );
    const byReasonText = groupByKey(
      rows,
      'return_reason_text',
      'return_reason_text',
    );
    const byCompletionMonth = groupByKey(
      rows,
      'completion_month_utc',
      'completion_month_utc',
    );
    const byCompletionWindow = groupByKey(
      rows,
      'completion_window_at_source_cutoff',
      'completion_window_at_source_cutoff',
    );
    const orderStatusAndSample = groupOrders(
      candidateOrders,
      (order) =>
        [
          order.order_status,
          order.is_sample_order ? 'sample' : 'non_sample',
          order.is_replacement_order ? 'replacement' : 'not_replacement',
          order.had_paid_at ? 'had_paid_at' : 'no_paid_at',
        ].join('|'),
      'order_group_key',
      'order_group',
    ).map((group) => {
      const keyParts = group.order_group.split('|');
      return {
        orders: group.orders,
        first_paid_at_utc: group.first_paid_at_utc,
        latest_paid_at_utc: group.latest_paid_at_utc,
        key_parts: {
          order_status: keyParts[0],
          sample_status: keyParts[1],
          replacement_status: keyParts[2],
          paid_at_presence: keyParts[3],
        },
      };
    });
    const orderLineCounts = groupOrders(
      candidateOrders,
      (order) => String(order.current_order_line_count),
      'current_order_line_count',
      'current_order_line_count',
    );
    const orderLineStructure = groupOrders(
      candidateOrders,
      (order) => {
        if (order.current_order_line_count === 1) {
          return 'single_line';
        }
        if (order.current_order_line_count > 1) {
          return 'multi_line';
        }
        return 'no_current_order_lines';
      },
      'structure',
      'order_line_structure',
    );
    const paidMonths = groupOrders(
      candidateOrders,
      (order) => order.paid_month_utc || 'NO_PAID_AT',
      'paid_month_utc',
      'paid_month_utc',
    );
    const declaredVsCurrentMismatch =
      candidateOrders.filter(
        (order) =>
          order.declared_order_line_count !==
          order.current_order_line_count,
      ).length;
    const sourceExpectedTotal = candidate.p1a_risk_metrics;

    assertEqual(
      `${candidate.seller_sku}:assigned_completed_refund_cases_bridge`,
      overall.assigned_completed_refund_cases,
      sourceExpectedTotal.completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:refunded_orders_bridge`,
      overall.distinct_refunded_orders,
      sourceExpectedTotal.refunded_orders,
    );
    assertEqual(
      `${candidate.seller_sku}:refunded_lines_bridge`,
      overall.refunded_lines,
      sourceExpectedTotal.refunded_lines,
    );
    assertEqual(
      `${candidate.seller_sku}:refund_product_subtotal_bridge`,
      overall.refund_product_subtotal_minor,
      sourceExpectedTotal.refund_product_subtotal_minor,
    );
    assertEqual(
      `${candidate.seller_sku}:refund_amount_bridge`,
      overall.refund_amount_minor,
      sourceExpectedTotal.refund_amount_minor,
    );
    assertEqual(
      `${candidate.seller_sku}:source_unmatched_refund_lines`,
      sourceExpectedTotal.unmatched_refund_lines,
      0,
    );
    assertEqual(
      `${candidate.seller_sku}:refund_row_order_coverage`,
      rows.filter((row) => ordersById.has(row.order_id)).length,
      rows.length,
    );
    assertEqual(
      `${candidate.seller_sku}:all_refund_orders_resolved`,
      candidateOrders.length,
      overall.distinct_refunded_orders,
    );
    assertEqual(
      `${candidate.seller_sku}:return_type_case_partition`,
      byReturnType.reduce(
        (sum, group) => sum + group.assigned_completed_refund_cases,
        0,
      ),
      overall.assigned_completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:reason_case_partition`,
      byReason.reduce(
        (sum, group) => sum + group.assigned_completed_refund_cases,
        0,
      ),
      overall.assigned_completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:reason_text_case_partition`,
      byReasonText.reduce(
        (sum, group) => sum + group.assigned_completed_refund_cases,
        0,
      ),
      overall.assigned_completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:completion_month_case_partition`,
      byCompletionMonth.reduce(
        (sum, group) => sum + group.assigned_completed_refund_cases,
        0,
      ),
      overall.assigned_completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:completion_window_case_partition`,
      byCompletionWindow.reduce(
        (sum, group) => sum + group.assigned_completed_refund_cases,
        0,
      ),
      overall.assigned_completed_refund_cases,
    );
    assertEqual(
      `${candidate.seller_sku}:completion_window_line_partition`,
      byCompletionWindow.reduce(
        (sum, group) => sum + group.refunded_lines,
        0,
      ),
      overall.refunded_lines,
    );
    assertEqual(
      `${candidate.seller_sku}:order_group_partition`,
      orderStatusAndSample.reduce((sum, group) => sum + group.orders, 0),
      overall.distinct_refunded_orders,
    );
    assertEqual(
      `${candidate.seller_sku}:payment_month_partition`,
      paidMonths.reduce((sum, group) => sum + group.orders, 0),
      overall.distinct_refunded_orders,
    );
    assertEqual(
      `${candidate.seller_sku}:order_line_structure_partition`,
      orderLineStructure.reduce((sum, group) => sum + group.orders, 0),
      overall.distinct_refunded_orders,
    );

    return {
      sku_id: candidate.sku_id,
      seller_sku: candidate.seller_sku,
      sku_name: candidate.sku_name,
      product_name: candidate.product_name,
      selection_memberships: candidate.selection_memberships,
      refund_facts: {
        assigned_completed_refund_cases:
          overall.assigned_completed_refund_cases,
        distinct_refunded_orders: overall.distinct_refunded_orders,
        refunded_lines: overall.refunded_lines,
        refund_product_subtotal_minor:
          overall.refund_product_subtotal_minor,
        refund_amount_minor: overall.refund_amount_minor,
        first_return_created_at_utc:
          rows.map((row) => row.return_created_at_utc).sort()[0] || null,
        first_completion_at_utc: overall.first_completion_at_utc,
        latest_completion_at_utc: overall.latest_completion_at_utc,
      },
      by_return_type: byReturnType,
      by_raw_return_reason: byReason,
      by_raw_return_reason_text: byReasonText,
      by_completion_month_utc: byCompletionMonth,
      by_completion_window_at_source_cutoff: byCompletionWindow,
      order_structure: {
        order_status_sample_and_paid_at: orderStatusAndSample,
        current_order_line_count_distribution: orderLineCounts,
        current_order_line_structure: orderLineStructure,
        paid_month_distribution: paidMonths,
        declared_vs_current_order_line_count_mismatch_orders:
          declaredVsCurrentMismatch,
      },
    };
  });

  const allReturnIds = new Set(
    refundResult.rows.map((row) => row.return_id),
  );
  const assignedCandidateCases = candidateReports.reduce(
    (sum, candidate) =>
      sum + candidate.refund_facts.assigned_completed_refund_cases,
    0,
  );
  assertEqual(
    'assigned_cases_at_least_unique_cases',
    assignedCandidateCases >= allReturnIds.size,
    true,
  );

  const queryTimings = [
    shopResult,
    refundResult,
    orderResult,
  ].map((result) => ({
    label: result.label,
    elapsed_ms: result.elapsed_ms,
  }));
  const totalElapsedMs = Number(
    (process.hrtime.bigint() - startedAt) / 1_000_000n,
  );
  const report = {
    report_version: 'p1a-completed-refund-diagnostics-v1',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    data_as_of: sourceRisk.report.data_as_of,
    scope: {
      source_report:
        'EV-SG-P1A-COMPLETED-REFUNDS-001',
      source_report_path: sourceRisk.relativePath,
      source_report_sha256: sourceRisk.sha256,
      candidate_union_count: candidates.length,
      candidate_rule:
        'union of top five completed refund product subtotal and top five historical refund product value intensity SKUs',
      queried_sku_count: candidates.length,
      full_shop_rescan: false,
      raw_payload_read: false,
      candidate_key: 'sku_id; seller_sku is not a unique key',
    },
    definitions: {
      completed_refund:
        "return_status = 'RETURN_OR_REFUND_REQUEST_COMPLETE'",
      assigned_completed_refund_cases:
        'distinct return_id within one sku_id candidate; one cross-SKU return can be assigned to multiple candidates',
      refunded_lines:
        'completed after-sales refund line rows; not product quantity',
      refund_product_subtotal_minor:
        'sum of after-sales line refund_subtotal_minor',
      refund_amount_minor:
        'sum of after-sales line refund_amount_minor',
      completion_time:
        'after-sales source_updated_at at the completed return snapshot',
      completion_window_at_source_cutoff: {
        anchor_utc: completionWindowAnchor,
        source: 'source report data_as_of.orders',
        buckets: [
          '0_to_30_days',
          '31_to_90_days',
          'over_90_days',
        ],
      },
      order_structure_time:
        'latest platform order snapshot joined to the completed refund order',
    },
    cross_candidate_identity: {
      unique_completed_return_ids: allReturnIds.size,
      assigned_candidate_case_count: assignedCandidateCases,
      duplicate_assignment_excess:
        assignedCandidateCases - allReturnIds.size,
    },
    candidates: candidateReports,
    interpretation_limits: [
      'only current TikTok platform data is used',
      'diagnosis is descriptive; reason, timing, and order structure do not prove causality',
      'historical refund product value intensity is not a same-cohort refund probability',
      'a refund line row is not a product quantity because the current platform projection has no quantity field',
      'cross-SKU completed returns can appear under several candidate SKU IDs and must not be added as unique return cases',
      'payment-cancellation proxy candidates and completed after-sales refunds remain separate populations',
      'financial statement refund deductions, platform settlement, and completed after-sales refunds are different facts',
      'no buyer PII, raw return payload, or order/return identifier is written to the report',
    ],
    cost_evidence: {
      cogs_status: null,
      labor_cost_status: null,
      warehousing_cost_status: null,
      advertising_net_spend_status: null,
      bank_receipt_status: null,
      net_profit: null,
    },
    performance: {
      statement_timeout_ms: configuredTimeoutMs,
      total_elapsed_ms: totalElapsedMs,
      queries: queryTimings,
    },
    validation: {
      all_assertions_passed: assertions.every(
        (assertion) => assertion.passed,
      ),
      assertion_count: assertions.length,
      assertions,
    },
  };

  const serialized = JSON.stringify(report, null, 2);
  const outputArgument = process.argv.find((argument) =>
    argument.startsWith('--output='),
  );
  if (outputArgument) {
    const requestedPath = path.resolve(
      projectRoot,
      outputArgument.slice('--output='.length),
    );
    const relativePath = path.relative(projectRoot, requestedPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('report output must stay inside project root');
    }
    fs.mkdirSync(path.dirname(requestedPath), { recursive: true });
    fs.writeFileSync(requestedPath, `${serialized}\n`, 'utf8');
  }
  const failedAssertions = assertions.filter(
    (assertion) => !assertion.passed,
  );
  if (failedAssertions.length > 0) {
    throw new Error(
      `completed refund diagnostics assertions failed: ${failedAssertions
        .map(
          (assertion) =>
            `${assertion.name} actual=${assertion.actual} expected=${assertion.expected}`,
        )
        .join('; ')}`,
    );
  }
  if (!process.argv.includes('--quiet')) {
    console.log(serialized);
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        report_version: report.report_version,
        candidates: candidates.length,
        assertions: assertions.length,
        total_elapsed_ms: totalElapsedMs,
        query_timings: queryTimings,
      }),
    );
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
