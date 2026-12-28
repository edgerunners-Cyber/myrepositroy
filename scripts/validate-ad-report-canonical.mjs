import fs from 'node:fs';
import path from 'node:path';
import {
  assessAdMeasurementCompleteness,
  check,
  readJsonFile,
  resolveProjectFile,
  sha256File,
  summarizeChecks,
  validateAdReportAgainstCard,
  validateCanonicalAdReport,
} from '../lib/ad-pilot.mjs';
import { projectRoot } from '../lib/runtime.mjs';

function getArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

try {
  const inputArgument = getArgument('input');
  if (!inputArgument) {
    throw new Error('missing --input=<canonical-json>');
  }
  const inputPath = resolveProjectFile(
    projectRoot,
    inputArgument,
    'canonical ad report input',
  );
  const report = readJsonFile(inputPath, 'canonical ad report');
  const result = validateCanonicalAdReport(report);
  const checks = [...result.checks];
  const isSynthetic = result.is_synthetic;

  if (!isSynthetic) {
    const original = report?.source?.original_evidence;
    if (original && typeof original.relative_path === 'string') {
      try {
        const evidencePath = resolveProjectFile(
          projectRoot,
          original.relative_path,
          'original ad evidence',
        );
        const exists = fs.existsSync(evidencePath);
        checks.push(
          check(
            'source.original_evidence.exists',
            exists ? 'pass' : 'fail',
            'retained original evidence file',
            original.relative_path,
            'official source file must be retained inside project root',
          ),
        );
        if (exists) {
          const actualSha = sha256File(evidencePath);
          const actualSize = fs.statSync(evidencePath).size;
          checks.push(
            check(
              'source.original_evidence.sha256',
              actualSha === original.sha256 ? 'pass' : 'fail',
              original.sha256,
              actualSha,
              'original evidence must match declared SHA-256',
            ),
            check(
              'source.original_evidence.size',
              actualSize === original.size_bytes ? 'pass' : 'fail',
              original.size_bytes,
              actualSize,
              'original evidence size must match declared bytes',
            ),
          );
        }
      } catch (error) {
        checks.push(
          check(
            'source.original_evidence.path',
            'fail',
            'confined relative path',
            original.relative_path,
            error.message,
          ),
        );
      }
    }
  }

  const cardArgument = getArgument('card');
  const requireComplete = process.argv.includes('--require-complete');
  if (cardArgument) {
    const cardPath = resolveProjectFile(
      projectRoot,
      cardArgument,
      'parameter card',
    );
    const card = readJsonFile(cardPath, 'parameter card');
    if (report.report_purpose === 'campaign_performance') {
      checks.push(...validateAdReportAgainstCard(report, card));
      checks.push(...assessAdMeasurementCompleteness(report, card));
    } else if (!isSynthetic) {
      checks.push(
        check(
          'report.access_proof_account_matches_card',
          report?.account?.ad_account_id ===
            card?.ad_account?.ad_account_id &&
            report?.account?.currency ===
              card?.ad_account?.currency &&
            report?.account?.timezone ===
              card?.ad_account?.timezone
            ? 'pass'
            : 'pending',
          'access-proof account matches confirmed card account',
          report?.account ?? null,
          'confirm card account before comparing access-proof evidence',
        ),
      );
    }
  }

  const summary = summarizeChecks(checks);
  const output = {
    report_version: 'ad-canonical-validation-v1',
    input_path: inputArgument,
    input_sha256: sha256File(inputPath),
    schema_version: report?.schema_version ?? null,
    evidence_class: report?.evidence_class ?? null,
    report_purpose: report?.report_purpose ?? null,
    is_evidence: !isSynthetic,
    row_count: result.row_count,
    summary,
    structurally_valid: summary.fail === 0,
    complete: summary.fail === 0 && summary.pending === 0,
    checks,
  };

  const outputArgument = getArgument('output');
  if (outputArgument) {
    const outputPath = resolveProjectFile(
      projectRoot,
      outputArgument,
      'validation output',
    );
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(
      outputPath,
      `${JSON.stringify(output, null, 2)}\n`,
      'utf8',
    );
  }
  if (process.argv.includes('--quiet')) {
    console.log(
      JSON.stringify({
        output,
        summary,
        structurally_valid: output.structurally_valid,
        complete: output.complete,
      }),
    );
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
  if (
    summary.fail > 0 ||
    (requireComplete && summary.pending > 0)
  ) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
