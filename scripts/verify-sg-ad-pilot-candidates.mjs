import fs from 'node:fs';
import {
  check,
  readJsonFile,
  resolveProjectFile,
  sha256File,
  summarizeChecks,
} from '../lib/ad-pilot.mjs';
import { projectRoot } from '../lib/runtime.mjs';

function getArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

const NON_NEGATIVE_MINOR = /^(?:0|[1-9][0-9]*)$/;
const MINOR_FIELDS = [
  'gross_catalog_value_minor',
  'platform_discount_minor',
  'seller_discount_minor',
  'buyer_product_subtotal_minor',
  'refund_product_subtotal_minor',
  'refund_amount_minor',
];
const COUNT_FIELDS = [
  'completed_commercial_orders',
  'completed_commercial_lines',
  'cancelled_commercial_orders',
  'cancelled_commercial_lines',
  'completed_refund_cases',
  'refunded_orders',
  'refunded_lines',
];

try {
  const reportArgument =
    getArgument('report') || 'reports/SG-ad-pilot-candidates.json';
  const cardArgument =
    getArgument('card') ||
    'pilot/SG-AD-PILOT-001/parameter-card.json';
  const reportPath = resolveProjectFile(
    projectRoot,
    reportArgument,
    'candidate report',
  );
  const cardPath = resolveProjectFile(
    projectRoot,
    cardArgument,
    'parameter card',
  );
  if (!fs.existsSync(reportPath)) {
    throw new Error(`candidate report missing: ${reportArgument}`);
  }
  if (!fs.existsSync(cardPath)) {
    throw new Error(`parameter card missing: ${cardArgument}`);
  }
  const report = readJsonFile(reportPath, 'candidate report');
  const card = readJsonFile(cardPath, 'parameter card');
  const reportSha = sha256File(reportPath);
  const reportSize = fs.statSync(reportPath).size;
  const candidates = Array.isArray(report?.candidates)
    ? report.candidates
    : [];
  const assertions = Array.isArray(report?.validation?.assertions)
    ? report.validation.assertions
    : [];
  const windowStart = Date.parse(report?.data_as_of?.sales_window_start);
  const windowEnd = Date.parse(report?.data_as_of?.sales_window_end);
  const uniqueSkuIds = new Set(
    candidates.map((candidate) => candidate?.sku_id),
  );
  const checks = [
    check(
      'report.version',
      report?.report_version === 'sg-ad-pilot-candidates-v1'
        ? 'pass'
        : 'fail',
      'sg-ad-pilot-candidates-v1',
      report?.report_version ?? null,
      'candidate report version must be recognized',
    ),
    check(
      'report.assertions',
      assertions.length > 0 &&
        report?.validation?.all_assertions_passed === true &&
        assertions.every((assertion) => assertion?.passed === true)
        ? 'pass'
        : 'fail',
      'reported assertions exist and all passed',
      {
        assertion_count: assertions.length,
        all_assertions_passed:
          report?.validation?.all_assertions_passed ?? null,
      },
      'candidate generation assertions must be independently rechecked',
    ),
    check(
      'report.shop',
      String(report?.shop?.shop_id || '').length > 0 &&
        String(report?.shop?.shop_name || '').length > 0 &&
        report?.shop?.region === 'SG' &&
        report?.shop?.currency === 'SGD'
        ? 'pass'
        : 'fail',
      'one named SG shop in SGD',
      report?.shop ?? null,
      'candidate baseline must belong to the selected SG store',
    ),
    check(
      'report.window',
      Number.isFinite(windowStart) &&
        Number.isFinite(windowEnd) &&
        windowEnd - windowStart === 30 * 24 * 60 * 60 * 1000 &&
        report?.data_as_of?.orders ===
          report?.data_as_of?.sales_window_end
        ? 'pass'
        : 'fail',
      '30-day window ending at order waterline',
      report?.data_as_of ?? null,
      'baseline must use one complete 30-day observation window',
    ),
    check(
      'report.candidate_count',
      candidates.length > 0 && candidates.length <= 20
        ? 'pass'
        : 'fail',
      '1..20 candidates',
      candidates.length,
      'baseline must remain bounded and non-empty',
    ),
    check(
      'report.candidate_ranking',
      candidates.every(
        (candidate, index) =>
          candidate?.candidate_rank === index + 1,
      )
        ? 'pass'
        : 'fail',
      'candidate_rank equals one-based array position',
      candidates.map((candidate) => candidate?.candidate_rank),
      'ranking must be deterministic and contiguous',
    ),
    check(
      'report.unique_sku_ids',
      candidates.every((candidate) =>
        typeof candidate?.sku_id === 'string' &&
        candidate.sku_id.length > 0
      ) && uniqueSkuIds.size === candidates.length
        ? 'pass'
        : 'fail',
      'non-empty unique sku_id per candidate',
      {
        candidate_count: candidates.length,
        unique_sku_count: uniqueSkuIds.size,
      },
      'one SKU may appear only once in the baseline',
    ),
    check(
      'report.positive_completed_orders',
      candidates.every(
        (candidate) =>
          Number.isInteger(
            candidate?.completed_commercial_orders,
          ) &&
          candidate.completed_commercial_orders > 0,
      )
        ? 'pass'
        : 'fail',
      'positive integer completed commercial orders',
      candidates.map(
        (candidate) => candidate?.completed_commercial_orders,
      ),
      'candidate inclusion rule requires observed completed orders',
    ),
    check(
      'report.minor_unit_strings',
      candidates.every((candidate) =>
        MINOR_FIELDS.every(
          (field) =>
            typeof candidate?.[field] === 'string' &&
            NON_NEGATIVE_MINOR.test(candidate[field]),
        )
      )
        ? 'pass'
        : 'fail',
      'non-negative integer strings for all amount fields',
      MINOR_FIELDS,
      'amounts must remain exact minor-unit strings',
    ),
    check(
      'report.counts',
      candidates.every((candidate) =>
        COUNT_FIELDS.every(
          (field) =>
            Number.isInteger(candidate?.[field]) &&
            candidate[field] >= 0,
        )
      )
        ? 'pass'
        : 'fail',
      'non-negative integer counts',
      COUNT_FIELDS,
      'order, cancellation, and refund counts must be non-negative integers',
    ),
    check(
      'report.manual_verification_not_claimed',
      candidates.every(
        (candidate) =>
          candidate?.manual_verification_status ===
          'pending_manual_verification',
      )
        ? 'pass'
        : 'fail',
      'pending_manual_verification',
      candidates.map(
        (candidate) => candidate?.manual_verification_status,
      ),
      'historical sales cannot prove stock, purchasability, or ad eligibility',
    ),
    check(
      'card.hash_binding',
      card?.evidence_bindings?.candidate_baseline?.path ===
        reportArgument &&
        card?.evidence_bindings?.candidate_baseline?.sha256 ===
          reportSha
        ? 'pass'
        : 'fail',
      {
        path: reportArgument,
        sha256: reportSha,
      },
      card?.evidence_bindings?.candidate_baseline ?? null,
      'parameter card must bind the exact verified candidate baseline',
    ),
  ];
  const summary = summarizeChecks(checks);
  const output = {
    report_path: reportArgument,
    report_sha256: reportSha,
    report_size_bytes: reportSize,
    data_as_of: report?.data_as_of ?? null,
    summary,
    checks,
  };
  console.log(
    process.argv.includes('--quiet')
      ? JSON.stringify({
          report_sha256: output.report_sha256,
          report_size_bytes: output.report_size_bytes,
          summary,
        })
      : JSON.stringify(output, null, 2),
  );
  if (summary.fail > 0 || summary.pending > 0) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
