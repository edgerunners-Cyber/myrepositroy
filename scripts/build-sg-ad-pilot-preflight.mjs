import fs from 'node:fs';
import path from 'node:path';
import {
  AD_PILOT_MAX_CASH_SPEND_MINOR,
  assessAdMeasurementCompleteness,
  check,
  readJsonFile,
  resolveProjectFile,
  sha256File,
  summarizeChecks,
  validateAdReportAgainstCard,
  validateBudget,
  validateCanonicalAdReport,
  validateParameterCard,
  validatePausedCreationConfiguration,
  validateSelectedConfiguration,
  verifyEvidenceBinding,
} from '../lib/ad-pilot.mjs';
import { projectRoot } from '../lib/runtime.mjs';

function getArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

function addEvidenceCheck(checks, id, projectRootPath, binding, label) {
  const result = verifyEvidenceBinding(
    projectRootPath,
    binding,
    label,
  );
  checks.push(
    check(id, result.status, `${label} evidence present and hash-bound`, result.observed, result.message),
  );
}

try {
  const stage = getArgument('stage') || 'launch';
  if (!['creation', 'launch'].includes(stage)) {
    throw new Error('--stage must be creation or launch');
  }
  const cardArgument =
    getArgument('card') ||
    'pilot/SG-AD-PILOT-001/parameter-card.json';
  const approvalArgument =
    getArgument('approval') ||
    (stage === 'creation'
      ? 'pilot/SG-AD-PILOT-001/creation-approval-record.json'
      : 'pilot/SG-AD-PILOT-001/approval-record.json');
  const candidatesArgument =
    getArgument('candidates') ||
    'reports/SG-ad-pilot-candidates.json';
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
  const candidatesPath = resolveProjectFile(
    projectRoot,
    candidatesArgument,
    'candidate baseline',
  );
  const card = readJsonFile(cardPath, 'parameter card');
  const approval = readJsonFile(approvalPath, 'approval record');
  const checks = [];

  checks.push(...validateParameterCard(card));
  checks.push(
    ...(stage === 'creation'
      ? validatePausedCreationConfiguration(card)
      : validateSelectedConfiguration(card)),
  );
  checks.push(...validateBudget(card));

  const expectedCardStatus =
    stage === 'creation'
      ? 'frozen_for_paused_creation'
      : 'frozen_pending_approval';
  checks.push(
    check(
      'card.frozen_before_approval',
      card?.status === expectedCardStatus
        ? 'pass'
        : 'pending',
      expectedCardStatus,
      card?.status ?? null,
      stage === 'creation'
        ? 'complete and freeze the parameter card before paused-creation approval'
        : 'complete and freeze the parameter card before launch approval',
    ),
  );

  addEvidenceCheck(
    checks,
    'evidence.design',
    projectRoot,
    card?.evidence_bindings?.design,
    'design',
  );
  addEvidenceCheck(
    checks,
    'evidence.candidate_baseline',
    projectRoot,
    card?.evidence_bindings?.candidate_baseline,
    'candidate baseline',
  );
  addEvidenceCheck(
    checks,
    'evidence.creative_authorization',
    projectRoot,
    card?.evidence_bindings?.creative_authorization,
    'creative authorization',
  );
  addEvidenceCheck(
    checks,
    'evidence.platform_budget_rule',
    projectRoot,
    card?.evidence_bindings?.platform_budget_rule,
    'platform budget rule',
  );
  addEvidenceCheck(
    checks,
    'evidence.ad_data_access',
    projectRoot,
    card?.evidence_bindings?.ad_data_access,
    'ad data access',
  );

  let baseline = null;
  if (fs.existsSync(candidatesPath)) {
    baseline = readJsonFile(candidatesPath, 'candidate baseline');
    checks.push(
      check(
        'baseline.schema',
        baseline?.report_version === 'sg-ad-pilot-candidates-v1'
          ? 'pass'
          : 'fail',
        'sg-ad-pilot-candidates-v1',
        baseline?.report_version ?? null,
        'candidate baseline version must be recognized',
      ),
      check(
        'baseline.assertions',
        baseline?.validation?.all_assertions_passed === true
          ? 'pass'
          : 'fail',
        true,
        baseline?.validation?.all_assertions_passed ?? null,
        'candidate baseline assertions must pass',
      ),
    );
    const ordersAsOf = baseline?.data_as_of?.orders;
    const baselineAgeHours =
      ordersAsOf && !Number.isNaN(Date.parse(ordersAsOf))
        ? (Date.now() - Date.parse(ordersAsOf)) / 3_600_000
        : null;
    checks.push(
      check(
        'baseline.freshness',
        baselineAgeHours === null
          ? 'fail'
          : baselineAgeHours <= 24
            ? 'pass'
            : 'pending',
        'order baseline no more than 24 hours old at launch check',
        baselineAgeHours === null
          ? null
          : Math.round(baselineAgeHours * 100) / 100,
        'refresh and re-freeze baseline before formal launch confirmation',
      ),
    );
    const selectedCandidate = baseline.candidates?.find(
      (candidate) =>
        String(candidate.sku_id) === String(card?.sku?.sku_id),
    );
    checks.push(
      check(
        'baseline.selected_sku_present',
        selectedCandidate ? 'pass' : 'pending',
        'selected SKU appears in candidate baseline',
        selectedCandidate
          ? {
              candidate_rank: selectedCandidate.candidate_rank,
              sku_id: selectedCandidate.sku_id,
              seller_sku: selectedCandidate.seller_sku,
            }
          : null,
        'select a baseline candidate or record a new candidate rule',
      ),
    );
    if (selectedCandidate) {
      checks.push(
        check(
          'baseline.shop_matches_card',
          String(baseline.shop?.shop_id) === String(card?.shop?.shop_id)
            ? 'pass'
            : 'fail',
          card?.shop?.shop_id ?? null,
          baseline.shop?.shop_id ?? null,
          'baseline shop must match selected shop',
        ),
        check(
          'baseline.seller_sku_matches_card',
          selectedCandidate.seller_sku === card?.sku?.seller_sku
            ? 'pass'
            : 'fail',
          card?.sku?.seller_sku ?? null,
          selectedCandidate.seller_sku ?? null,
          'selected seller SKU must match baseline',
        ),
      );
    }
  } else {
    checks.push(
      check(
        'baseline.file',
        'fail',
        'candidate baseline exists',
        candidatesArgument,
        'candidate baseline file is missing',
      ),
    );
  }

  const actualCardSha = sha256File(cardPath);
  const checklistValues = Object.values(
    approval?.confirmation_checklist || {},
  );
  const expectedApprovalStatus =
    stage === 'creation'
      ? 'approved_to_create_paused'
      : 'approved_to_launch';
  checks.push(
    check(
      'approval.record_identity',
      approval?.experiment_id === card?.experiment_id &&
        approval?.parameter_card_path === cardArgument
        ? 'pass'
        : 'fail',
      {
        experiment_id: card?.experiment_id ?? null,
        parameter_card_path: cardArgument,
      },
      {
        experiment_id: approval?.experiment_id ?? null,
        parameter_card_path:
          approval?.parameter_card_path ?? null,
      },
      'approval record must identify the same experiment and card',
    ),
    check(
      'approval.status',
      approval?.status === 'pending'
        ? 'pending'
        : approval?.status === expectedApprovalStatus
          ? 'pass'
          : 'fail',
      `${expectedApprovalStatus} after explicit user confirmation`,
      approval?.status ?? null,
      stage === 'creation'
        ? 'pending approval does not authorize paused entity creation'
        : 'pending approval does not authorize enabling delivery or spend',
    ),
    check(
      'approval.card_hash',
      approval?.status === expectedApprovalStatus
        ? approval?.approved_parameter_card_sha256 === actualCardSha
          ? 'pass'
          : 'fail'
        : 'pending',
      actualCardSha,
      approval?.approved_parameter_card_sha256 ?? null,
      'approved record must bind exact frozen parameter card',
    ),
    check(
      'approval.identity_and_time',
      typeof approval?.approved_by === 'string' &&
        approval.approved_by.trim().length > 0 &&
        typeof approval?.approved_at === 'string' &&
        !Number.isNaN(Date.parse(approval.approved_at))
        ? 'pass'
        : 'pending',
      'approver and timestamp',
      {
        approved_by: approval?.approved_by ?? null,
        approved_at: approval?.approved_at ?? null,
      },
      stage === 'creation'
        ? 'record paused-creation approver and confirmation timestamp'
        : 'record final approver and confirmation timestamp',
    ),
    check(
      'approval.checklist',
      checklistValues.length > 0 &&
        checklistValues.every((value) => value === true)
        ? 'pass'
        : 'pending',
      'all confirmation checklist values true',
      approval?.confirmation_checklist ?? null,
      stage === 'creation'
        ? 'user must review every paused-creation parameter'
        : 'user must review every launch parameter',
    ),
    check(
      'approval.limits_unchanged',
      approval?.launch_limits?.currency === 'SGD' &&
        approval?.launch_limits?.authorized_max_cash_spend_minor ===
          String(AD_PILOT_MAX_CASH_SPEND_MINOR) &&
        approval?.launch_limits?.no_budget_override === true &&
        approval?.launch_limits?.no_automatic_next_round === true
        ? 'pass'
        : 'fail',
      'SGD S$50, no override, no automatic next round',
      approval?.launch_limits ?? null,
      'approval cannot expand authorization or auto-continue',
    ),
  );
  if (stage === 'creation') {
    const requiredAllowedActions = [
      'create campaign, ad group, and ad in a non-delivering draft or paused state',
      'upload one approved creative',
      'record entity IDs and exact platform settings without enabling delivery',
    ];
    const requiredProhibitedActions = [
      'enable delivery',
      'approve or increase spend',
      'publish a live ad',
      'relax the S$50 cash cap',
    ];
    checks.push(
      check(
        'approval.creation_scope',
        approval?.approval_stage === 'paused_entity_creation_only' &&
          Array.isArray(approval?.allowed_actions) &&
          requiredAllowedActions.every((item) =>
            approval.allowed_actions.includes(item),
          ) &&
          Array.isArray(approval?.prohibited_actions) &&
          requiredProhibitedActions.every((item) =>
            approval.prohibited_actions.includes(item),
          )
          ? 'pass'
          : 'fail',
        {
          approval_stage: 'paused_entity_creation_only',
          required_allowed_actions: requiredAllowedActions,
          required_prohibited_actions: requiredProhibitedActions,
        },
        {
          approval_stage: approval?.approval_stage ?? null,
          allowed_actions: approval?.allowed_actions ?? null,
          prohibited_actions: approval?.prohibited_actions ?? null,
        },
        'creation approval must permit paused setup only and prohibit delivery or spend',
      ),
    );
  }

  const adReportArgument = getArgument('ad-report');
  if (stage === 'creation') {
    checks.push(
      check(
        'ad_report.deferred_until_launch',
        'pass',
        'campaign performance report is not required to approve paused creation',
        null,
        'official ad data access is still required in the evidence bindings and checklist',
      ),
    );
  } else if (adReportArgument) {
    const adReportPath = resolveProjectFile(
      projectRoot,
      adReportArgument,
      'canonical ad report',
    );
    if (fs.existsSync(adReportPath)) {
      const adReport = readJsonFile(
        adReportPath,
        'canonical ad report',
      );
      const canonical = validateCanonicalAdReport(adReport);
      checks.push(...canonical.checks);
      checks.push(
        check(
          'ad_report.is_official_evidence',
          canonical.is_synthetic
            ? 'fail'
            : 'pass',
          'official export or official read-only API',
          adReport?.evidence_class ?? null,
          'synthetic examples cannot satisfy launch evidence',
        ),
      );
      if (!canonical.is_synthetic) {
        const original = adReport?.source?.original_evidence;
        try {
          const originalPath = resolveProjectFile(
            projectRoot,
            original?.relative_path,
            'original ad evidence',
          );
          const exists = fs.existsSync(originalPath);
          checks.push(
            check(
              'ad_report.original_evidence_exists',
              exists ? 'pass' : 'fail',
              original?.relative_path ?? null,
              exists,
              'official source artifact must exist inside project',
            ),
          );
          if (exists) {
            const actualSha = sha256File(originalPath);
            checks.push(
              check(
                'ad_report.original_evidence_hash',
                actualSha === original?.sha256
                  ? 'pass'
                  : 'fail',
                original?.sha256 ?? null,
                actualSha,
                'official source artifact hash must match',
              ),
            );
          }
        } catch (error) {
          checks.push(
            check(
              'ad_report.original_evidence_path',
              'fail',
              'confined retained path',
              original?.relative_path ?? null,
              error.message,
            ),
          );
        }
        if (adReport.report_purpose === 'campaign_performance') {
          checks.push(
            ...validateAdReportAgainstCard(adReport, card),
          );
          checks.push(
            ...assessAdMeasurementCompleteness(adReport, card),
          );
        } else {
          checks.push(
            check(
              'ad_report.account_matches_card',
              adReport?.account?.ad_account_id ===
                card?.ad_account?.ad_account_id &&
                adReport?.account?.currency ===
                  card?.ad_account?.currency &&
                adReport?.account?.timezone ===
                  card?.ad_account?.timezone
                ? 'pass'
                : 'pending',
              'access-proof account matches confirmed card account',
              adReport?.account ?? null,
              'confirm card account before relying on access proof',
            ),
          );
        }
      }
    } else {
      checks.push(
        check(
          'ad_report.file',
          'fail',
          'canonical ad report exists',
          adReportArgument,
          'ad report file is missing',
        ),
      );
    }
  } else {
    checks.push(
      check(
        'ad_report.supplied',
        'pending',
        'official access proof or campaign performance report supplied for review',
        null,
        'pass --ad-report=<canonical-json> for formal preflight',
      ),
    );
  }

  const summary = summarizeChecks(checks);
  const blockingItems = checks
    .filter((item) => item.status !== 'pass')
    .map((item) => ({
      id: item.id,
      status: item.status,
      message: item.message,
    }));
  const report = {
    report_version: 'sg-ad-pilot-preflight-v1',
    preflight_stage: stage,
    generated_at: new Date().toISOString(),
    experiment_id: card?.experiment_id ?? null,
    card_path: cardArgument,
    card_sha256: actualCardSha,
    approval_record_sha256: sha256File(approvalPath),
    baseline_path: candidatesArgument,
    baseline_sha256: fs.existsSync(candidatesPath)
      ? sha256File(candidatesPath)
      : null,
    ad_report_path: adReportArgument || null,
    ad_report_sha256: adReportArgument
      ? sha256File(
          resolveProjectFile(
            projectRoot,
            adReportArgument,
            'canonical ad report',
          ),
        )
      : null,
    launch_policy: {
      currency: 'SGD',
      authorized_max_cash_spend_minor: String(
        AD_PILOT_MAX_CASH_SPEND_MINOR,
      ),
      grants_cannot_expand_cash_cap: true,
      formal_user_confirmation_required: true,
      all_non_pass_checks_block_launch: true,
    },
    ready_for_stage: summary.fail === 0 && summary.pending === 0,
    ready_for_paused_creation:
      stage === 'creation' &&
      summary.fail === 0 &&
      summary.pending === 0,
    ready_for_launch:
      stage === 'launch' &&
      summary.fail === 0 &&
      summary.pending === 0,
    ready_for_user_review: summary.fail === 0,
    summary,
    blocking_items: blockingItems,
    checks,
    interpretation:
      stage === 'creation'
        ? 'ready_for_paused_creation permits setup without delivery only after separate explicit user confirmation; it never permits enabling delivery or spend.'
        : 'ready_for_launch means evidence gates pass; it does not replace the required final user confirmation.',
  };

  const outputArgument = getArgument('output');
  if (outputArgument) {
    const outputPath = resolveProjectFile(
      projectRoot,
      outputArgument,
      'preflight output',
    );
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(
      outputPath,
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
  }

  if (process.argv.includes('--quiet')) {
    console.log(
      JSON.stringify({
        report_version: report.report_version,
        preflight_stage: report.preflight_stage,
        ready_for_stage: report.ready_for_stage,
        ready_for_paused_creation:
          report.ready_for_paused_creation,
        ready_for_launch: report.ready_for_launch,
        ready_for_user_review: report.ready_for_user_review,
        summary,
        blocking_items: blockingItems,
      }),
    );
  } else {
    console.log(JSON.stringify(report, null, 2));
  }

  if (
    process.argv.includes('--require-ready') &&
    !report.ready_for_stage
  ) {
    process.exitCode = 1;
  } else if (summary.fail > 0) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
