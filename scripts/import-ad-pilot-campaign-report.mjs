import fs from 'node:fs';
import path from 'node:path';
import {
  assessAdMeasurementCompleteness,
  readJsonFile,
  resolveProjectFile,
  sha256File,
  summarizeChecks,
  validateAdReportAgainstCard,
  validateCanonicalAdReport,
  validateParameterCard,
} from '../lib/ad-pilot.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';

function getArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

function nullableBigInt(value) {
  return value === null ? null : String(value);
}

try {
  const inputArgument = getArgument('input');
  if (!inputArgument) {
    throw new Error('missing --input=<official-canonical-json>');
  }
  const cardArgument =
    getArgument('card') ||
    'pilot/SG-AD-PILOT-001/parameter-card.json';
  const approvalArgument =
    getArgument('approval') ||
    'pilot/SG-AD-PILOT-001/approval-record.json';
  const inputPath = resolveProjectFile(
    projectRoot,
    inputArgument,
    'canonical ad report',
  );
  const cardPath = resolveProjectFile(
    projectRoot,
    cardArgument,
    'parameter card',
  );
  const approvalPath = resolveProjectFile(
    projectRoot,
    approvalArgument,
    'approval record',
  );
  const report = readJsonFile(inputPath, 'canonical ad report');
  const card = readJsonFile(cardPath, 'parameter card');
  const approval = readJsonFile(approvalPath, 'approval record');
  const reportSha = sha256File(inputPath);
  const cardSha = sha256File(cardPath);
  const approvalSha = sha256File(approvalPath);

  const canonical = validateCanonicalAdReport(report);
  const checks = [
    ...canonical.checks,
    ...validateParameterCard(card),
    ...validateAdReportAgainstCard(report, card),
    ...assessAdMeasurementCompleteness(report, card),
  ];

  if (
    report.report_purpose !== 'campaign_performance' ||
    report.evidence_class === 'synthetic_example_not_evidence'
  ) {
    checks.push({
      id: 'import.official_campaign_performance_only',
      status: 'fail',
      requirement: 'official campaign_performance report',
      observed: {
        report_purpose: report.report_purpose,
        evidence_class: report.evidence_class,
      },
      message: 'only official campaign performance rows can enter ad.daily_fact',
    });
  }
  if (canonical.is_synthetic) {
    checks.push({
      id: 'import.synthetic_rejected',
      status: 'fail',
      requirement: 'official evidence',
      observed: report.evidence_class,
      message: 'synthetic example cannot enter advertising facts',
    });
  }

  const original = report.source?.original_evidence;
  let originalPath = null;
  let originalSize = null;
  try {
    originalPath = resolveProjectFile(
      projectRoot,
      original?.relative_path,
      'original ad evidence',
    );
    const exists = fs.existsSync(originalPath);
    const actualSha = exists ? sha256File(originalPath) : null;
    originalSize = exists ? fs.statSync(originalPath).size : null;
    checks.push({
      id: 'import.original_evidence',
      status:
        exists &&
        actualSha === original?.sha256 &&
        originalSize === original?.size_bytes
          ? 'pass'
          : 'fail',
      requirement: 'retained original artifact with matching hash and size',
      observed: {
        relative_path: original?.relative_path ?? null,
        exists,
        actual_sha256: actualSha,
        actual_size_bytes: originalSize,
      },
      message: 'official source artifact must be present and unchanged',
    });
  } catch (error) {
    checks.push({
      id: 'import.original_evidence',
      status: 'fail',
      requirement: 'confined retained source artifact',
      observed: original?.relative_path ?? null,
      message: error.message,
    });
  }

  checks.push(
    {
      id: 'import.approval_status',
      status:
        approval?.status === 'approved_to_launch' ? 'pass' : 'fail',
      requirement: 'approved_to_launch',
      observed: approval?.status ?? null,
      message: 'campaign facts require an approved frozen card',
    },
    {
      id: 'import.approval_card_hash',
      status:
        approval?.approved_parameter_card_sha256 === cardSha
          ? 'pass'
          : 'fail',
      requirement: cardSha,
      observed: approval?.approved_parameter_card_sha256 ?? null,
      message: 'approval must bind the exact imported parameter card',
    },
    {
      id: 'import.all_measurements_complete',
      status:
        checks
          .filter((item) =>
            item.id.startsWith('report.rows[') &&
            item.requirement === 'reported value',
          )
          .every((item) => item.status === 'pass')
          ? 'pass'
          : 'fail',
      requirement: 'all required ad metrics reported',
      observed: null,
      message: 'this importer stores complete controlled-pilot reports only',
    },
  );

  const summary = summarizeChecks(checks);
  if (summary.fail > 0) {
    const failed = checks
      .filter((item) => item.status === 'fail')
      .map((item) => ({
        id: item.id,
        message: item.message,
        observed: item.observed,
      }));
    throw new Error(
      `ad report import rejected (${failed.length} failed checks): ${JSON.stringify(failed)}`,
    );
  }

  const result = await withTransaction(async (client) => {
    await client.query(
      `
        INSERT INTO ad.parameter_card_version (
          card_sha256, experiment_id, schema_version, card
        )
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (card_sha256) DO NOTHING
      `,
      [
        cardSha,
        card.experiment_id,
        card.schema_version,
        JSON.stringify(card),
      ],
    );
    await client.query(
      `
        INSERT INTO ad.approval_record (
          approval_sha256, experiment_id, card_sha256, status,
          approved_by, approved_at, record
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
        ON CONFLICT (approval_sha256) DO NOTHING
      `,
      [
        approvalSha,
        approval.experiment_id,
        cardSha,
        approval.status,
        approval.approved_by,
        approval.approved_at,
        JSON.stringify(approval),
      ],
    );
    const existingBatch = await client.query(
      `
        SELECT batch_id
        FROM ad.report_import_batch
        WHERE canonical_report_sha256 = $1
      `,
      [reportSha],
    );
    if (existingBatch.rows.length > 0) {
      return {
        already_imported: true,
        batch_id: String(existingBatch.rows[0].batch_id),
        row_count: report.rows.length,
      };
    }
    const batchResult = await client.query(
      `
        INSERT INTO ad.report_import_batch (
          experiment_id, card_sha256, approval_sha256, report_purpose,
          evidence_class, acquisition_method, canonical_report_sha256,
          source_artifact_relative_path, source_artifact_sha256,
          source_artifact_size_bytes, source_exported_at, acquired_at,
          ad_account_id, currency, account_timezone, validator_version,
          validation_json, measurement_complete
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18
        )
        RETURNING batch_id
      `,
      [
        report.experiment_id,
        cardSha,
        approvalSha,
        report.report_purpose,
        report.evidence_class,
        report.source.acquisition_method,
        reportSha,
        original.relative_path,
        original.sha256,
        original.size_bytes,
        original.exported_at,
        report.acquired_at,
        report.account.ad_account_id,
        report.account.currency,
        report.account.timezone,
        'ad-daily-canonical-report-v1+sg-ad-pilot-preflight-v1',
        JSON.stringify({ summary, checks }),
        summary.pending === 0,
      ],
    );
    const batchId = batchResult.rows[0].batch_id;
    for (const row of report.rows) {
      await client.query(
        `
          INSERT INTO ad.daily_fact (
            batch_id, record_key, experiment_id, business_date,
            shop_id, sku_id, seller_sku, campaign_id, campaign_status,
            ad_group_id, ad_id, objective, optimization_event,
            attribution_window, product_anchor_id, creative_id,
            source_row_locator, reported_spend_minor, cash_spend_minor,
            grant_applied_minor, coupon_applied_minor,
            subsidy_applied_minor, impressions, clicks, conversions,
            attributed_orders, attributed_gmv_minor, daily_budget_minor,
            total_budget_minor
          )
          VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
            $21, $22, $23, $24, $25, $26, $27, $28, $29
          )
        `,
        [
          batchId,
          row.record_key,
          report.experiment_id,
          row.business_date,
          row.shop_id,
          row.sku_id,
          row.seller_sku,
          row.campaign_id,
          row.campaign_status,
          row.ad_group_id,
          row.ad_id,
          row.objective,
          row.optimization_event,
          row.attribution_window,
          row.product_anchor_id,
          row.creative_id,
          row.source_row_locator,
          nullableBigInt(row.reported_spend_minor),
          nullableBigInt(row.cash_spend_minor),
          nullableBigInt(row.grant_applied_minor),
          nullableBigInt(row.coupon_applied_minor),
          nullableBigInt(row.subsidy_applied_minor),
          nullableBigInt(row.impressions),
          nullableBigInt(row.clicks),
          nullableBigInt(row.conversions),
          nullableBigInt(row.attributed_orders),
          nullableBigInt(row.attributed_gmv_minor),
          nullableBigInt(row.daily_budget_minor),
          nullableBigInt(row.total_budget_minor),
        ],
      );
    }
    return {
      already_imported: false,
      batch_id: String(batchId),
      row_count: report.rows.length,
    };
  });

  console.log(
    JSON.stringify({
      ok: true,
      experiment_id: report.experiment_id,
      canonical_report_sha256: reportSha,
      validation_summary: summary,
      ...result,
    }),
  );
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
