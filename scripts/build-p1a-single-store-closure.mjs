import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../lib/runtime.mjs';

const startedAt = process.hrtime.bigint();
const evidenceIndexPath = path.resolve(
  projectRoot,
  'context/evidence-index.json',
);

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function readJson(relativePath, label) {
  const absolutePath = path.resolve(projectRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`${label} missing: ${relativePath}`);
  }
  return JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
}

function sumBigInts(values) {
  return values.reduce((sum, value) => sum + BigInt(value || '0'), 0n);
}

try {
  const evidenceIndex = JSON.parse(
    fs.readFileSync(evidenceIndexPath, 'utf8'),
  );
  const requiredEvidenceIds = [
    'EV-SG-P1A-REPORT-001',
    'EV-SG-P1A-DIAGNOSTICS-001',
    'EV-SG-P1A-COMPLETED-REFUNDS-001',
    'EV-SG-P1A-COMPLETED-REFUND-DIAGNOSTICS-001',
    'EV-SG-P1A-RECENT-REFUND-SCREEN-001',
  ];
  const evidenceById = new Map(
    evidenceIndex.evidence.map((entry) => [entry.id, entry]),
  );
  const evidenceBundle = requiredEvidenceIds.map((id) => {
    const entry = evidenceById.get(id);
    if (!entry) {
      throw new Error(`required evidence missing from index: ${id}`);
    }
    const absolutePath = path.resolve(projectRoot, entry.path);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`evidence file missing: ${id} ${entry.path}`);
    }
    const actualSha256 = sha256File(absolutePath);
    const actualSizeBytes = fs.statSync(absolutePath).size;
    return {
      id,
      path: entry.path,
      expected_sha256: entry.sha256,
      actual_sha256: actualSha256,
      expected_size_bytes: entry.size_bytes,
      actual_size_bytes: actualSizeBytes,
      hash_matches: actualSha256 === entry.sha256,
      size_matches: actualSizeBytes === entry.size_bytes,
      validation_status: entry.validation?.status || null,
      assertion_count: entry.validation?.assertion_count || null,
      generated_at: entry.generated_at,
      data_as_of: entry.data_as_of || null,
    };
  });

  const main = readJson(
    'reports/SG-p1a-platform-minimal-report.json',
    'main report',
  );
  const diagnostics = readJson(
    'reports/SG-p1a-validation-diagnostics.json',
    'diagnostics report',
  );
  const refundRisk = readJson(
    'reports/SG-p1a-completed-refund-risk.json',
    'completed refund risk report',
  );
  const recentScreen = readJson(
    'reports/SG-p1a-recent-completed-refund-screen.json',
    'recent completed refund screen report',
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

  for (const entry of evidenceBundle) {
    assertEqual(`${entry.id}:hash_matches`, entry.hash_matches, true);
    assertEqual(`${entry.id}:size_matches`, entry.size_matches, true);
    assertEqual(
      `${entry.id}:validation_passed`,
      entry.validation_status,
      'passed',
    );
  }

  const paid =
    main.finance.by_payment_status.find(
      (row) => row.payment_status === 'PAID',
    ) || null;
  const processing =
    main.finance.by_payment_status.find(
      (row) => row.payment_status === 'PROCESSING',
    ) || null;
  assertEqual('paid_finance_row_present', Boolean(paid), true);
  assertEqual('processing_finance_row_present', Boolean(processing), true);
  assertEqual(
    'paid_finance_bridge_to_settlement',
    BigInt(paid.revenue_minor) +
      BigInt(paid.fee_tax_minor) +
      BigInt(paid.shipping_minor) +
      BigInt(paid.adjustment_minor),
    paid.settlement_minor,
  );
  assertEqual(
    'paid_settlement_by_transaction_type_bridge',
    sumBigInts(
      main.finance.paid_by_transaction_type.map(
        (row) => row.settlement_minor,
      ),
    ),
    paid.settlement_minor,
  );
  assertEqual(
    'processing_finance_not_mixed_with_paid',
    [
      processing.revenue_minor,
      processing.fee_tax_minor,
      processing.shipping_minor,
      processing.adjustment_minor,
      processing.settlement_minor,
    ].join(','),
    '0,0,0,0,0',
  );

  const mainRefunds = main.completed_after_sales_refunds;
  const riskRefunds = refundRisk.completed_after_sales_summary;
  assertEqual(
    'main_to_refund_risk_unique_case_bridge',
    mainRefunds.by_type.reduce(
      (sum, row) => sum + row.completed_refunds,
      0,
    ),
    riskRefunds.unique_completed_refund_cases,
  );
  assertEqual(
    'main_to_refund_risk_refund_amount_bridge',
    mainRefunds.total_refund_minor,
    riskRefunds.refund_amount_minor,
  );
  assertEqual(
    'main_to_refund_risk_product_subtotal_bridge',
    sumBigInts(
      mainRefunds.by_type.map(
        (row) => row.refund_product_subtotal_minor,
      ),
    ).toString(),
    riskRefunds.refund_product_subtotal_minor,
  );
  assertEqual(
    'refund_risk_to_recent_screen_refund_amount_bridge',
    riskRefunds.refund_amount_minor,
    recentScreen.all_time_bridge.observed_lines.refund_amount_minor,
  );
  assertEqual(
    'refund_risk_to_recent_screen_line_bridge',
    riskRefunds.refunded_lines,
    recentScreen.all_time_bridge.observed_lines.refunded_lines,
  );
  assertEqual(
    'main_to_refund_risk_completed_sales_orders_bridge',
    main.completed_commercial_sales.completed_commercial_orders,
    riskRefunds.completed_commercial_reference
      .source_main_completed_commercial_sold_orders,
  );
  assertEqual(
    'main_to_refund_risk_completed_sales_lines_bridge',
    main.completed_commercial_sales.completed_commercial_lines,
    riskRefunds.completed_commercial_reference
      .source_main_completed_commercial_sold_lines,
  );

  const cancellation = diagnostics.cancellation;
  const cancellationCategoryRows =
    cancellation.normalized_categories || [];
  const cancellationReasonGroups =
    cancellation.raw_reason_groups || [];
  const cancellationTotal = cancellationCategoryRows.reduce(
    (sum, row) => sum + (row.orders || 0),
    0,
  );
  const cancellationPaidTotal = cancellationCategoryRows.reduce(
    (sum, row) => sum + (row.paid_orders || 0),
    0,
  );
  const cancellationUnpaidTotal = cancellationCategoryRows.reduce(
    (sum, row) => sum + (row.unpaid_orders || 0),
    0,
  );
  assertEqual(
    'diagnostic_cancellation_category_payment_bridge',
    cancellationPaidTotal + cancellationUnpaidTotal,
    cancellationTotal,
  );
  assertEqual(
    'diagnostic_cancellation_category_main_bridge',
    cancellationTotal,
    main.order_counts
      .filter((row) => row.status === 'CANCELLED')
      .reduce((sum, row) => sum + row.orders, 0),
  );
  assertEqual(
    'diagnostic_cancellation_reason_group_bridge',
    cancellationReasonGroups.reduce(
      (sum, row) => sum + (row.orders || 0),
      0,
    ),
    cancellationTotal,
  );

  const recentDecision = recentScreen.operational_decision;
  assertEqual(
    'recent_refund_screen_stop_decision',
    recentDecision.status,
    'insufficient_recent_sample_stop_current_intervention',
  );
  assertEqual(
    'recent_refund_candidates_empty',
    recentDecision.candidate_sku_ids.length,
    0,
  );

  const evidenceGatesPassed = evidenceBundle.every(
    (entry) =>
      entry.hash_matches &&
      entry.size_matches &&
      entry.validation_status === 'passed',
  );
  const crossReportBridgesPassed = assertions
    .filter((assertion) => !assertion.name.startsWith('EV-'))
    .every((assertion) => assertion.passed);
  const p1aPassed = evidenceGatesPassed && crossReportBridgesPassed;
  if (!p1aPassed) {
    throw new Error('P1A closure gates did not pass');
  }

  const totalElapsedMs = Number(
    (process.hrtime.bigint() - startedAt) / 1_000_000n,
  );
  const report = {
    report_version: 'p1a-single-store-closure-v1',
    generated_at: new Date().toISOString(),
    shop: {
      shop_id: main.shop.shop_id,
      shop_name: main.shop.shop_name,
      region: main.shop.region,
      currency: 'SGD',
      amount_unit: 'minor_units; divide by 100 for SGD',
    },
    data_as_of: {
      orders: recentScreen.data_as_of.orders,
      finance: main.coverage[0].last_paid_statement_at,
    },
    scope: {
      stage: 'P1A platform minimum operating closure',
      input_mode: 'existing verified reports and evidence index only',
      database_queried: false,
      api_called: false,
      raw_payload_read: false,
    },
    evidence_bundle: evidenceBundle,
    closure_gates: {
      evidence_hashes_and_sizes_valid: evidenceGatesPassed,
      cross_report_bridges_valid: crossReportBridgesPassed,
      platform_sources_available: [
        'orders and order lines',
        'completed commercial product sales',
        'paid finance revenue, fees, shipping, adjustments and platform settlement',
        'processing finance kept separate',
        'unsettled estimate',
        'completed after-sales refunds',
        'exact single-line order finance',
      ],
      missing_external_evidence_preserved_as_null: [
        'purchase cost',
        'labor cost',
        'warehousing cost',
        'advertising net spend',
        'bank receipt',
        'net profit',
      ],
    },
    reliable_platform_facts: {
      completed_commercial_sales:
        main.completed_commercial_sales,
      paid_finance: paid,
      processing_finance: processing,
      unsettled: main.unsettled,
      completed_after_sales_refunds: {
        unique_completed_refund_cases:
          riskRefunds.unique_completed_refund_cases,
        refunded_lines: riskRefunds.refunded_lines,
        refund_product_subtotal_minor:
          riskRefunds.refund_product_subtotal_minor,
        refund_amount_minor: riskRefunds.refund_amount_minor,
      },
      cancellation: diagnosticSafeCancellationSummary(
        cancellation,
      ),
      finance_refund_proxy: {
        platform_finance_refund_subtotal_deduction_minor:
          diagnostics.platform_finance_refund_scope
            .platform_finance_refund_subtotal_deduction_minor ??
          null,
        note:
          'finance proxy, cancelled-order status and completed after-sales refunds are different populations',
      },
      recent_completed_refund_screen:
        recentScreen.recent_90_day_screen.summary,
    },
    conclusions: [
      'P1A platform closure passes with hashed and validated evidence.',
      'Orders, completed sales, paid finance, processing finance, unsettled estimates, completed refunds and exact single-line finance are reproducible from the current platform data.',
      'Finance refund deductions, cancelled orders and completed after-sales refunds remain separate facts.',
      'Platform settlement and settlement contribution ratio are not profit.',
      recentDecision.status ===
      'insufficient_recent_sample_stop_current_intervention'
        ? 'Recent completed refunds do not support SKU-level action validation; stop that intervention.'
        : 'Recent completed refunds require further SKU validation.',
    ],
    limitations: [
      'purchase, labor, warehousing, advertising net spend and bank receipt evidence are not available',
      'net profit remains null',
      'there is no quantity field; line counts are not product units',
      'multi-line order finance is not allocated to SKU',
      'platform return reasons do not prove causality',
      'refund rates are not calculated without a same-window sales denominator',
      'no buyer PII, credentials or raw payload is included',
    ],
    stage_decisions: {
      P1A_platform_closure: {
        status: 'passed',
        can_expand_engine_to_next_stage: true,
      },
      P1B_real_contribution_profit: {
        status: 'not_started_missing_cost_evidence',
        can_start: false,
        blocker:
          'real purchase, fulfillment, labor, warehousing, advertising net spend and bank evidence are missing',
      },
      P2_single_store_action_validation: {
        status: 'blocked_by_p1b_and_recent_refund_sample',
        can_start: false,
        blocker:
          'P1B unit economics are not fixed and recent completed refunds have no SKU meeting the minimum sample screen',
      },
      P3_multi_store_copy: {
        status: 'not_allowed',
        can_start: false,
        blocker:
          'single-store action validation has not passed; keep SG single-store scope',
      },
    },
    stopped_work: {
      recent_refund_sku_action_validation: recentDecision,
      preserved_as_history:
        'seven high-value or high-intensity completed-refund SKUs over 90 days old are an issue library, not current new risk',
    },
    recommended_next_work: [
      'Use the passing P1A platform report as the SG single-store baseline.',
      'Keep SG single-store scope and do not start P1B profit, P2 action validation or P3 multi-store rollout without their evidence gates.',
      'If moving to P1B, collect versioned real cost, advertising net spend and bank receipt evidence with source documents and effective dates.',
      'For routine updates, use incremental collection and evidence hash checks; do not rescan historical payloads.',
    ],
    performance: {
      report_only_elapsed_ms: totalElapsedMs,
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
  if (!process.argv.includes('--quiet')) {
    console.log(serialized);
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        report_version: report.report_version,
        evidence_count: evidenceBundle.length,
        assertion_count: assertions.length,
        p1a_status:
          report.stage_decisions.P1A_platform_closure.status,
        p1b_can_start:
          report.stage_decisions.P1B_real_contribution_profit
            .can_start,
        p2_can_start:
          report.stage_decisions.P2_single_store_action_validation
            .can_start,
        p3_can_start:
          report.stage_decisions.P3_multi_store_copy.can_start,
        elapsed_ms: totalElapsedMs,
      }),
    );
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}

function diagnosticSafeCancellationSummary(cancellation) {
  const categories = cancellation.normalized_categories || [];
  const reasonGroups = cancellation.raw_reason_groups || [];
  const sumOrders = (rows) =>
    rows.reduce((sum, row) => sum + (row.orders || 0), 0);
  const sampleOrders = sumOrders(
    reasonGroups.filter((row) => row.is_sample_order === true),
  );
  const totalOrders = sumOrders(categories);
  return {
    total_cancelled_orders: totalOrders,
    commercial_cancelled_orders: totalOrders - sampleOrders,
    sample_cancelled_orders: sampleOrders,
    paid_at_present: categories.reduce(
      (sum, row) => sum + (row.paid_orders || 0),
      0,
    ),
    paid_at_absent: categories.reduce(
      (sum, row) => sum + (row.unpaid_orders || 0),
      0,
    ),
  };
}
