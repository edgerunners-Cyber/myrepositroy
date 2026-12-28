import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const pool = getPool();
const startedAt = process.hrtime.bigint();
const configuredTimeoutMs = Number(
  process.env.TIKTOK_SHOP_REFUND_SCREEN_QUERY_TIMEOUT_MS || 15_000,
);
if (
  !Number.isInteger(configuredTimeoutMs) ||
  configuredTimeoutMs < 1_000 ||
  configuredTimeoutMs > 60_000
) {
  throw new Error(
    'TIKTOK_SHOP_REFUND_SCREEN_QUERY_TIMEOUT_MS must be an integer from 1000 to 60000',
  );
}

const screenPolicy = {
  window_days: 90,
  bucket_upper_bounds_days: {
    '0_to_30_days': 30,
    '31_to_90_days': 90,
  },
  minimum_assigned_completed_refund_cases: 3,
  minimum_distinct_refunded_orders: 3,
  requires_same_window_sales_denominator_before_ratio: true,
};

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

function aggregateRows(rows, getDimensions) {
  const groups = new Map();
  for (const row of rows) {
    const dimensions = getDimensions(row);
    const key = JSON.stringify(dimensions);
    let group = groups.get(key);
    if (!group) {
      group = {
        dimensions,
        returnIds: new Set(),
        orderIds: new Set(),
        refundedLines: 0,
        refundProductSubtotalMinor: 0n,
        refundAmountMinor: 0n,
        firstCompletionAtUtc: null,
        latestCompletionAtUtc: null,
      };
      groups.set(key, group);
    }
    group.returnIds.add(row.return_id);
    group.orderIds.add(row.order_id);
    group.refundedLines += 1;
    group.refundProductSubtotalMinor += BigInt(
      row.refund_product_subtotal_minor,
    );
    group.refundAmountMinor += BigInt(row.refund_amount_minor);
    if (
      group.firstCompletionAtUtc === null ||
      row.completion_at_utc < group.firstCompletionAtUtc
    ) {
      group.firstCompletionAtUtc = row.completion_at_utc;
    }
    if (
      group.latestCompletionAtUtc === null ||
      row.completion_at_utc > group.latestCompletionAtUtc
    ) {
      group.latestCompletionAtUtc = row.completion_at_utc;
    }
  }
  return [...groups.values()]
    .map((group) => ({
      ...group.dimensions,
      assigned_completed_refund_cases: group.returnIds.size,
      distinct_refunded_orders: group.orderIds.size,
      refunded_lines: group.refundedLines,
      refund_product_subtotal_minor:
        group.refundProductSubtotalMinor.toString(),
      refund_amount_minor: group.refundAmountMinor.toString(),
      first_completion_at_utc: group.firstCompletionAtUtc,
      latest_completion_at_utc: group.latestCompletionAtUtc,
    }))
    .sort((left, right) => {
      const windows = [
        '0_to_30_days',
        '31_to_90_days',
      ];
      const leftWindow = windows.indexOf(
        left.completion_window_at_source_cutoff,
      );
      const rightWindow = windows.indexOf(
        right.completion_window_at_source_cutoff,
      );
      return (
        (leftWindow < 0 ? 99 : leftWindow) -
          (rightWindow < 0 ? 99 : rightWindow) ||
        String(left.sku_id || '').localeCompare(String(right.sku_id || '')) ||
        String(left.return_type || '').localeCompare(
          String(right.return_type || ''),
        ) ||
        String(left.return_reason || '').localeCompare(
          String(right.return_reason || ''),
        )
      );
    });
}

function summarizeHeaders(rows) {
  return {
    unique_completed_refund_cases: new Set(
      rows.map((row) => row.return_id),
    ).size,
    refunded_orders: new Set(rows.map((row) => row.order_id)).size,
    refund_product_subtotal_minor: sumBigInts(
      rows.map((row) => row.refund_product_subtotal_minor),
    ).toString(),
    refund_amount_minor: sumBigInts(
      rows.map((row) => row.refund_amount_minor),
    ).toString(),
    first_completion_at_utc:
      rows.map((row) => row.completion_at_utc).sort()[0] || null,
    latest_completion_at_utc:
      rows.map((row) => row.completion_at_utc).sort().at(-1) || null,
  };
}

function summarizeLineGroups(rows) {
  return {
    assigned_completed_refund_cases: rows.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    refunded_lines: rows.reduce(
      (sum, row) => sum + row.refunded_lines,
      0,
    ),
    refund_product_subtotal_minor: sumBigInts(
      rows.map((row) => row.refund_product_subtotal_minor),
    ).toString(),
    refund_amount_minor: sumBigInts(
      rows.map((row) => row.refund_amount_minor),
    ).toString(),
  };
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
  const sourceAnchor = sourceRisk.report.data_as_of?.orders;
  if (!sourceAnchor || Number.isNaN(Date.parse(sourceAnchor))) {
    throw new Error('source report order data cutoff missing or invalid');
  }
  const sourceSummary = sourceRisk.report.completed_after_sales_summary;
  if (!sourceSummary) {
    throw new Error('source report completed after-sales summary missing');
  }
  const anchorDate = new Date(sourceAnchor);
  const lowerBoundDate = new Date(
    anchorDate.getTime() - screenPolicy.window_days * 86_400_000,
  );
  const lowerBoundUtc = lowerBoundDate.toISOString();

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

  const headerResult = await timedQuery(
    'completed_refund_header_time_partition',
    `
      SELECT r.return_id,
             r.order_id,
             r.return_type,
             r.refund_subtotal_minor::text
               AS refund_product_subtotal_minor,
             r.refund_amount_minor::text AS refund_amount_minor,
             to_char(
               r.source_updated_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS completion_at_utc,
             CASE
               WHEN r.source_updated_at > $2::timestamptz
                 THEN 'after_cutoff'
               WHEN r.source_updated_at >=
                 $2::timestamptz - interval '30 days'
                 THEN '0_to_30_days'
               WHEN r.source_updated_at >=
                 $2::timestamptz - interval '90 days'
                 THEN '31_to_90_days'
               ELSE 'over_90_days'
             END AS completion_window_at_source_cutoff
      FROM mart.completed_refund_latest AS r
      WHERE r.shop_id = $1
      ORDER BY r.source_updated_at, r.return_id
    `,
    [shop.shop_id, sourceAnchor],
  );

  const lineAggregateResult = await timedQuery(
    'completed_refund_line_time_partition',
    `
      SELECT r.return_type,
             CASE
               WHEN r.source_updated_at > $2::timestamptz
                 THEN 'after_cutoff'
               WHEN r.source_updated_at >=
                 $2::timestamptz - interval '30 days'
                 THEN '0_to_30_days'
               WHEN r.source_updated_at >=
                 $2::timestamptz - interval '90 days'
                 THEN '31_to_90_days'
               ELSE 'over_90_days'
             END AS completion_window_at_source_cutoff,
             count(*)::int AS refunded_lines,
             coalesce(sum(rli.refund_subtotal_minor), 0)::text
               AS refund_product_subtotal_minor,
             coalesce(sum(rli.refund_amount_minor), 0)::text
               AS refund_amount_minor
      FROM mart.refund_line_item_latest AS rli
      JOIN mart.completed_refund_latest AS r
        ON r.shop_id = rli.shop_id
       AND r.return_id = rli.return_id
      WHERE rli.shop_id = $1
      GROUP BY r.return_type,
               completion_window_at_source_cutoff
      ORDER BY r.return_type,
               completion_window_at_source_cutoff
    `,
    [shop.shop_id, sourceAnchor],
  );

  const allocationResult = await timedQuery(
    'completed_refund_sku_allocation_total',
    `
      SELECT coalesce(sum(allocation.case_count), 0)::int
               AS sku_completed_refund_case_allocations
      FROM (
        SELECT rli.sku_id,
               count(DISTINCT r.return_id)::int AS case_count
        FROM mart.refund_line_item_latest AS rli
        JOIN mart.completed_refund_latest AS r
          ON r.shop_id = rli.shop_id
         AND r.return_id = rli.return_id
        WHERE rli.shop_id = $1
        GROUP BY rli.sku_id
      ) AS allocation
    `,
    [shop.shop_id],
  );

  const recentLineResult = await timedQuery(
    'recent_completed_refund_line_details',
    `
      SELECT rli.sku_id,
             rli.seller_sku,
             rli.sku_name,
             rli.product_name,
             rli.return_id,
             r.order_id,
             r.return_type,
             COALESCE(rs.return_reason, 'UNKNOWN') AS return_reason,
             COALESCE(rs.return_reason_text, '') AS return_reason_text,
             rli.refund_subtotal_minor::text
               AS refund_product_subtotal_minor,
             rli.refund_amount_minor::text AS refund_amount_minor,
             to_char(
               r.source_updated_at AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS"Z"'
             ) AS completion_at_utc,
             CASE
               WHEN r.source_updated_at >=
                 $3::timestamptz - interval '30 days'
                 THEN '0_to_30_days'
               ELSE '31_to_90_days'
             END AS completion_window_at_source_cutoff
      FROM mart.refund_line_item_latest AS rli
      JOIN mart.completed_refund_latest AS r
        ON r.shop_id = rli.shop_id
       AND r.return_id = rli.return_id
      LEFT JOIN core.return_snapshot AS rs
        ON rs.shop_id = r.shop_id
       AND rs.return_id = r.return_id
       AND rs.record_hash = r.record_hash
      WHERE rli.shop_id = $1
        AND r.source_updated_at >= $2::timestamptz
        AND r.source_updated_at <= $3::timestamptz
      ORDER BY r.source_updated_at, rli.sku_id, rli.return_id,
               rli.order_line_item_id
    `,
    [shop.shop_id, lowerBoundUtc, sourceAnchor],
  );

  const assertions = [];
  function assertEqual(name, actual, expected) {
    assertions.push({
      name,
      actual: String(actual),
      expected: String(expected),
      passed: String(actual) === String(expected),
    });
  }

  const windowOrder = [
    '0_to_30_days',
    '31_to_90_days',
    'over_90_days',
    'after_cutoff',
  ];
  const headerGroups = aggregateRows(headerResult.rows, (row) => ({
    completion_window_at_source_cutoff:
      row.completion_window_at_source_cutoff,
    return_type: row.return_type,
  }));
  const headerAll = summarizeHeaders(headerResult.rows);
  const headerByWindow = aggregateRows(headerResult.rows, (row) => ({
    completion_window_at_source_cutoff:
      row.completion_window_at_source_cutoff,
  }));
  const headerByType = aggregateRows(headerResult.rows, (row) => ({
    return_type: row.return_type,
  }));

  const lineGroups = lineAggregateResult.rows;
  const lineAll = summarizeLineGroups(lineGroups);
  const lineByWindow = lineGroups.reduce((groups, row) => {
    let group = groups.get(row.completion_window_at_source_cutoff);
    if (!group) {
      group = {
        return_type: null,
        completion_window_at_source_cutoff:
          row.completion_window_at_source_cutoff,
        refunded_lines: 0,
        refund_product_subtotal_minor: 0n,
        refund_amount_minor: 0n,
      };
      groups.set(row.completion_window_at_source_cutoff, group);
    }
    group.refunded_lines += row.refunded_lines;
    group.refund_product_subtotal_minor += BigInt(
      row.refund_product_subtotal_minor,
    );
    group.refund_amount_minor += BigInt(row.refund_amount_minor);
    return groups;
  }, new Map());

  assertEqual(
    'source_completed_refund_cases_bridge',
    headerAll.unique_completed_refund_cases,
    sourceSummary.unique_completed_refund_cases,
  );
  assertEqual(
    'source_refunded_lines_bridge',
    lineAll.refunded_lines,
    sourceSummary.refunded_lines,
  );
  assertEqual(
    'source_refund_product_subtotal_bridge',
    lineAll.refund_product_subtotal_minor,
    sourceSummary.refund_product_subtotal_minor,
  );
  assertEqual(
    'source_refund_amount_bridge',
    lineAll.refund_amount_minor,
    sourceSummary.refund_amount_minor,
  );
  assertEqual(
    'source_sku_case_allocations_bridge',
    allocationResult.rows[0].sku_completed_refund_case_allocations,
    sourceSummary.sku_completed_refund_case_allocations,
  );
  assertEqual(
    'header_window_case_partition',
    headerByWindow.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    headerAll.unique_completed_refund_cases,
  );
  assertEqual(
    'line_window_line_partition',
    [...lineByWindow.values()].reduce(
      (sum, row) => sum + row.refunded_lines,
      0,
    ),
    lineAll.refunded_lines,
  );
  assertEqual(
    'header_after_cutoff_count',
    headerByWindow.find(
      (row) => row.completion_window_at_source_cutoff === 'after_cutoff',
    )?.assigned_completed_refund_cases || 0,
    0,
  );
  assertEqual(
    'line_after_cutoff_count',
    lineByWindow.get('after_cutoff')?.refunded_lines || 0,
    0,
  );

  const sourceTypes = sourceSummary.by_return_type;
  for (const expected of sourceTypes) {
    const header = headerByType.find(
      (row) => row.return_type === expected.return_type,
    );
    const expectedLineRows = lineGroups.filter(
      (row) => row.return_type === expected.return_type,
    );
    const lines = summarizeLineGroups(expectedLineRows);
    assertEqual(
      `${expected.return_type}:source_case_bridge`,
      header?.assigned_completed_refund_cases || 0,
      expected.completed_refund_cases,
    );
    assertEqual(
      `${expected.return_type}:source_line_bridge`,
      lines.refunded_lines,
      expected.refunded_lines,
    );
    assertEqual(
      `${expected.return_type}:source_product_subtotal_bridge`,
      lines.refund_product_subtotal_minor,
      expected.refund_product_subtotal_minor,
    );
    assertEqual(
      `${expected.return_type}:source_refund_amount_bridge`,
      lines.refund_amount_minor,
      expected.refund_amount_minor,
    );
  }

  for (const header of headerGroups) {
    const line = lineGroups.find(
      (row) =>
        row.return_type === header.return_type &&
        row.completion_window_at_source_cutoff ===
          header.completion_window_at_source_cutoff,
    );
    assertEqual(
      `${header.return_type}:${header.completion_window_at_source_cutoff}:header_line_amount_bridge`,
      line?.refund_amount_minor || '0',
      header.refund_amount_minor,
    );
    assertEqual(
      `${header.return_type}:${header.completion_window_at_source_cutoff}:header_line_product_subtotal_bridge`,
      line?.refund_product_subtotal_minor || '0',
      header.refund_product_subtotal_minor,
    );
  }

  const recentHeaders = headerResult.rows.filter((row) =>
    ['0_to_30_days', '31_to_90_days'].includes(
      row.completion_window_at_source_cutoff,
    ),
  );
  const recentHeaderIds = new Set(
    recentHeaders.map((row) => row.return_id),
  );
  const recentLineReturnIds = new Set(
    recentLineResult.rows.map((row) => row.return_id),
  );
  const recentHeadersById = new Map(
    recentHeaders.map((row) => [row.return_id, row]),
  );
  const recentLines = recentLineResult.rows;
  const recentHeadersSummary = summarizeHeaders(recentHeaders);
  const recentLinesSummary = aggregateRows(recentLines, () => ({}))[0] || {
    assigned_completed_refund_cases: 0,
    distinct_refunded_orders: 0,
    refunded_lines: 0,
    refund_product_subtotal_minor: '0',
    refund_amount_minor: '0',
    first_completion_at_utc: null,
    latest_completion_at_utc: null,
  };

  assertEqual(
    'recent_header_equals_recent_line_return_ids',
    [...recentHeaderIds].sort().join(','),
    [...recentLineReturnIds].sort().join(','),
  );
  assertEqual(
    'recent_line_header_order_coverage',
    recentLines.filter((row) => recentHeadersById.has(row.return_id)).length,
    recentLines.length,
  );
  assertEqual(
    'recent_line_header_order_identity',
    recentLines.filter(
      (row) =>
        recentHeadersById.get(row.return_id)?.order_id === row.order_id,
    ).length,
    recentLines.length,
  );
  assertEqual(
    'recent_header_product_subtotal_line_bridge',
    recentHeadersSummary.refund_product_subtotal_minor,
    recentLinesSummary.refund_product_subtotal_minor,
  );
  assertEqual(
    'recent_header_refund_amount_line_bridge',
    recentHeadersSummary.refund_amount_minor,
    recentLinesSummary.refund_amount_minor,
  );

  const recentWindowRows = lineGroups.filter((row) =>
    ['0_to_30_days', '31_to_90_days'].includes(
      row.completion_window_at_source_cutoff,
    ),
  );
  const recentWindowLineSummary = summarizeLineGroups(recentWindowRows);
  assertEqual(
    'recent_window_lines_detail_partition',
    recentWindowLineSummary.refunded_lines,
    recentLines.length,
  );
  assertEqual(
    'recent_window_product_subtotal_detail_bridge',
    recentWindowLineSummary.refund_product_subtotal_minor,
    recentLinesSummary.refund_product_subtotal_minor,
  );
  assertEqual(
    'recent_window_refund_amount_detail_bridge',
    recentWindowLineSummary.refund_amount_minor,
    recentLinesSummary.refund_amount_minor,
  );

  const byWindow = aggregateRows(recentLines, (row) => ({
    completion_window_at_source_cutoff:
      row.completion_window_at_source_cutoff,
  }));
  const byType = aggregateRows(recentLines, (row) => ({
    return_type: row.return_type,
  }));
  const byReason = aggregateRows(recentLines, (row) => ({
    return_reason: row.return_reason,
    return_reason_text: row.return_reason_text,
  }));
  const byTypeAndWindow = aggregateRows(recentLines, (row) => ({
    completion_window_at_source_cutoff:
      row.completion_window_at_source_cutoff,
    return_type: row.return_type,
  }));

  const skuIds = [
    ...new Set(recentLines.map((row) => row.sku_id)),
  ].sort();
  const skuReports = skuIds
    .map((skuId) => {
      const rows = recentLines.filter((row) => row.sku_id === skuId);
      const overall = aggregateRows(rows, () => ({}))[0];
      const qualifies =
        overall.assigned_completed_refund_cases >=
          screenPolicy.minimum_assigned_completed_refund_cases &&
        overall.distinct_refunded_orders >=
          screenPolicy.minimum_distinct_refunded_orders;
      return {
        sku_id: skuId,
        seller_sku: rows.map((row) => row.seller_sku).find(Boolean) || null,
        sku_name: rows.map((row) => row.sku_name).find(Boolean) || null,
        product_name:
          rows.map((row) => row.product_name).find(Boolean) || null,
        screen_result: qualifies
          ? 'meets_refund_sample_screen'
          : 'below_refund_sample_screen',
        requires_same_window_sales_denominator_before_ratio: true,
        refund_facts: {
          assigned_completed_refund_cases:
            overall.assigned_completed_refund_cases,
          distinct_refunded_orders: overall.distinct_refunded_orders,
          refunded_lines: overall.refunded_lines,
          refund_product_subtotal_minor:
            overall.refund_product_subtotal_minor,
          refund_amount_minor: overall.refund_amount_minor,
          first_completion_at_utc: overall.first_completion_at_utc,
          latest_completion_at_utc: overall.latest_completion_at_utc,
        },
        by_completion_window: aggregateRows(rows, (row) => ({
          completion_window_at_source_cutoff:
            row.completion_window_at_source_cutoff,
        })),
        by_return_type: aggregateRows(rows, (row) => ({
          return_type: row.return_type,
        })),
        by_raw_return_reason: aggregateRows(rows, (row) => ({
          return_reason: row.return_reason,
          return_reason_text: row.return_reason_text,
        })),
        by_return_type_and_window: aggregateRows(rows, (row) => ({
          completion_window_at_source_cutoff:
            row.completion_window_at_source_cutoff,
          return_type: row.return_type,
        })),
      };
    })
    .sort(
      (left, right) =>
        right.refund_facts.assigned_completed_refund_cases -
          left.refund_facts.assigned_completed_refund_cases ||
        Number(
          BigInt(
            right.refund_facts.refund_product_subtotal_minor,
          ) -
            BigInt(
              left.refund_facts.refund_product_subtotal_minor,
            ),
        ) ||
        left.sku_id.localeCompare(right.sku_id),
    );
  const screenedCandidates = skuReports.filter(
    (row) => row.screen_result === 'meets_refund_sample_screen',
  );
  const allocatedCases = skuReports.reduce(
    (sum, row) =>
      sum + row.refund_facts.assigned_completed_refund_cases,
    0,
  );
  const recentWindowHeaderFacts = recentHeadersSummary;
  assertEqual(
    'recent_window_assigned_cases_at_least_unique_cases',
    allocatedCases >= recentWindowHeaderFacts.unique_completed_refund_cases,
    true,
  );
  assertEqual(
    'recent_sku_case_allocation_bridge',
    allocatedCases,
    recentLinesSummary.assigned_completed_refund_cases,
  );
  assertEqual(
    'recent_sku_line_bridge',
    skuReports.reduce(
      (sum, row) => sum + row.refund_facts.refunded_lines,
      0,
    ),
    recentLines.length,
  );
  assertEqual(
    'recent_window_case_partition',
    byWindow.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    recentLinesSummary.assigned_completed_refund_cases,
  );
  assertEqual(
    'recent_type_case_partition',
    byType.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    recentLinesSummary.assigned_completed_refund_cases,
  );
  assertEqual(
    'recent_reason_case_partition',
    byReason.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    recentLinesSummary.assigned_completed_refund_cases,
  );
  assertEqual(
    'recent_type_window_case_partition',
    byTypeAndWindow.reduce(
      (sum, row) => sum + row.assigned_completed_refund_cases,
      0,
    ),
    recentLinesSummary.assigned_completed_refund_cases,
  );
  for (const sku of skuReports) {
    assertEqual(
      `${sku.seller_sku || sku.sku_id}:window_line_partition`,
      sku.by_completion_window.reduce(
        (sum, row) => sum + row.refunded_lines,
        0,
      ),
      sku.refund_facts.refunded_lines,
    );
    assertEqual(
      `${sku.seller_sku || sku.sku_id}:type_line_partition`,
      sku.by_return_type.reduce(
        (sum, row) => sum + row.refunded_lines,
        0,
      ),
      sku.refund_facts.refunded_lines,
    );
    assertEqual(
      `${sku.seller_sku || sku.sku_id}:reason_line_partition`,
      sku.by_raw_return_reason.reduce(
        (sum, row) => sum + row.refunded_lines,
        0,
      ),
      sku.refund_facts.refunded_lines,
    );
  }

  const queryTimings = [
    shopResult,
    headerResult,
    lineAggregateResult,
    allocationResult,
    recentLineResult,
  ].map((result) => ({
    label: result.label,
    elapsed_ms: result.elapsed_ms,
  }));
  const totalElapsedMs = Number(
    (process.hrtime.bigint() - startedAt) / 1_000_000n,
  );
  const decision =
    screenedCandidates.length > 0
      ? {
          status: 'candidates_available_for_minimal_action_validation',
          reason:
            'at least one recent SKU meets the refund-only sample screen',
          candidate_sku_ids: screenedCandidates.map((row) => row.sku_id),
        }
      : {
          status: 'insufficient_recent_sample_stop_current_intervention',
          reason:
            'no recent SKU meets at least 3 assigned completed refunds and 3 distinct refunded orders',
          candidate_sku_ids: [],
        };

  const report = {
    report_version: 'p1a-recent-completed-refund-screen-v1',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: shop.shop_id,
      shop_name: shop.shop_name,
      region: shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    data_as_of: {
      orders: sourceAnchor,
    },
    source_evidence: {
      evidence_id: 'EV-SG-P1A-COMPLETED-REFUNDS-001',
      report_path: sourceRisk.relativePath,
      report_sha256: sourceRisk.sha256,
    },
    scope: {
      platform_data_only: true,
      queried_sources: [
        'mart.completed_refund_latest',
        'mart.refund_line_item_latest',
        'core.return_snapshot for recent raw return reason only',
      ],
      cancelled_order_scan: false,
      finance_transaction_scan: false,
      raw_payload_read: false,
      full_shop_rescan: false,
      recent_window: {
        lower_bound_inclusive: true,
        upper_bound_inclusive: true,
        lower_bound_utc: lowerBoundUtc,
        upper_bound_utc: sourceAnchor,
        days: screenPolicy.window_days,
        age_rule:
          'age <= 30 days is 0_to_30_days; age > 30 and <= 90 days is 31_to_90_days',
      },
    },
    definitions: {
      unique_completed_refund_cases:
        'distinct return_id in mart.completed_refund_latest at the source-backed completion snapshot',
      assigned_completed_refund_cases:
        'distinct return_id assigned to one sku_id; one cross-SKU return can count under multiple SKU IDs',
      refunded_lines:
        'completed after-sales refund line rows; not product quantity',
      refund_product_subtotal_minor:
        'sum of after-sales line refund_subtotal_minor; product value only',
      refund_amount_minor:
        'sum of after-sales line refund_amount_minor; can include shipping or tax',
      completion_time:
        'completed after-sales source_updated_at; not order paid time',
      screen_policy:
        'refund-only sample screen; meeting it permits later validation, not a refund rate or causal conclusion',
      ratios:
        'not calculated because the same-window completed-sales denominator was intentionally not scanned',
    },
    screen_policy: screenPolicy,
    all_time_bridge: {
      observed_headers: headerAll,
      observed_lines: lineAll,
      observed_sku_case_allocations:
        allocationResult.rows[0].sku_completed_refund_case_allocations,
      source_expected: {
        unique_completed_refund_cases:
          sourceSummary.unique_completed_refund_cases,
        refunded_lines: sourceSummary.refunded_lines,
        refund_product_subtotal_minor:
          sourceSummary.refund_product_subtotal_minor,
        refund_amount_minor: sourceSummary.refund_amount_minor,
        sku_completed_refund_case_allocations:
          sourceSummary.sku_completed_refund_case_allocations,
      },
      by_window: windowOrder.map((window) => {
        const headers = headerByWindow.find(
          (row) => row.completion_window_at_source_cutoff === window,
        );
        const lines = lineByWindow.get(window);
        return {
          completion_window_at_source_cutoff: window,
          unique_completed_refund_cases:
            headers?.assigned_completed_refund_cases || 0,
          refunded_orders:
            headers?.distinct_refunded_orders || 0,
          refunded_lines: lines?.refunded_lines || 0,
          refund_product_subtotal_minor:
            headers?.refund_product_subtotal_minor || '0',
          refund_amount_minor:
            headers?.refund_amount_minor || '0',
        };
      }),
      by_return_type_and_window: headerGroups.map((header) => ({
        return_type: header.return_type,
        completion_window_at_source_cutoff:
          header.completion_window_at_source_cutoff,
        unique_completed_refund_cases:
          header.assigned_completed_refund_cases,
        distinct_refunded_orders: header.distinct_refunded_orders,
        refunded_lines:
          lineGroups.find(
            (row) =>
              row.return_type === header.return_type &&
              row.completion_window_at_source_cutoff ===
                header.completion_window_at_source_cutoff,
          )?.refunded_lines || 0,
        refund_product_subtotal_minor:
          header.refund_product_subtotal_minor,
        refund_amount_minor: header.refund_amount_minor,
      })),
    },
    recent_90_day_screen: {
      summary: {
        unique_completed_refund_cases:
          recentWindowHeaderFacts.unique_completed_refund_cases,
        distinct_refunded_orders:
          recentWindowHeaderFacts.refunded_orders,
        refunded_lines: recentLines.length,
        sku_completed_refund_case_allocations: allocatedCases,
        multi_sku_allocation_overcount:
          allocatedCases -
          recentWindowHeaderFacts.unique_completed_refund_cases,
        refund_product_subtotal_minor:
          recentWindowHeaderFacts.refund_product_subtotal_minor,
        refund_amount_minor:
          recentWindowHeaderFacts.refund_amount_minor,
        first_completion_at_utc:
          recentWindowHeaderFacts.first_completion_at_utc,
        latest_completion_at_utc:
          recentWindowHeaderFacts.latest_completion_at_utc,
      },
      by_completion_window: byWindow,
      by_return_type: byType,
      by_raw_return_reason: byReason,
      by_return_type_and_window: byTypeAndWindow,
      sku_count:
        skuReports.length,
      screened_candidate_count:
        screenedCandidates.length,
      skus: skuReports,
    },
    operational_decision: decision,
    interpretation_limits: [
      'uses current TikTok platform data only',
      'recent means completion time before the order data cutoff, not order payment time',
      'unique completed refund case count differs from cross-SKU allocation counts',
      'refunded line rows are not product quantities',
      'raw return reasons are platform labels and do not prove root cause',
      'the screen uses refund facts only and does not calculate rates because no same-window sales denominator was scanned',
      'meeting the screen is not causal evidence and does not prove profit impact',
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
      `recent completed refund screen assertions failed: ${failedAssertions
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
        recent_unique_completed_refund_cases:
          recentWindowHeaderFacts.unique_completed_refund_cases,
        recent_refunded_lines: recentLines.length,
        recent_sku_count: skuReports.length,
        screened_candidate_count: screenedCandidates.length,
        decision: decision.status,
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
