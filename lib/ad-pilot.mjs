import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AD_PILOT_SCHEMA_VERSION = 'sg-ad-pilot-parameter-card-v1';
export const AD_REPORT_SCHEMA_VERSION = 'ad-daily-canonical-report-v1';
export const AD_PILOT_EXPERIMENT_ID = 'SG-AD-PILOT-001';
export const AD_PILOT_MAX_CASH_SPEND_MINOR = 5000;
export const AD_PILOT_CHECKPOINT_MINOR = 2500;

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MINOR_AMOUNT = /^(?:0|[1-9][0-9]*)$/;

export function check(
  id,
  status,
  requirement,
  observed,
  message,
) {
  return {
    id,
    status,
    requirement,
    observed,
    message,
  };
}

export function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

export function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} missing: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`, {
      cause: error,
    });
  }
}

export function resolveProjectFile(projectRoot, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new Error(`${label} path is missing`);
  }
  const absolutePath = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolutePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} path must stay inside project root`);
  }
  return absolutePath;
}

export function verifyEvidenceBinding(
  projectRoot,
  binding,
  label,
) {
  if (
    !binding ||
    typeof binding.path !== 'string' ||
    typeof binding.sha256 !== 'string'
  ) {
    return {
      status: 'pending',
      message: `${label} evidence binding not supplied`,
      observed: binding || null,
    };
  }
  if (!SHA256.test(binding.sha256)) {
    return {
      status: 'fail',
      message: `${label} SHA-256 is invalid`,
      observed: binding.sha256,
    };
  }
  let absolutePath;
  try {
    absolutePath = resolveProjectFile(
      projectRoot,
      binding.path,
      label,
    );
  } catch (error) {
    return {
      status: 'fail',
      message: error.message,
      observed: binding.path,
    };
  }
  if (!fs.existsSync(absolutePath)) {
    return {
      status: 'fail',
      message: `${label} evidence file is missing`,
      observed: binding.path,
    };
  }
  const actualSha256 = sha256File(absolutePath);
  if (actualSha256 !== binding.sha256) {
    return {
      status: 'fail',
      message: `${label} evidence hash does not match`,
      observed: { expected: binding.sha256, actual: actualSha256 },
    };
  }
  return {
    status: 'pass',
    message: `${label} evidence hash matches`,
    observed: binding.sha256,
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveMinor(value) {
  if (typeof value !== 'string' || !MINOR_AMOUNT.test(value)) {
    return false;
  }
  return BigInt(value) > 0n;
}

function isNonNegativeMinorOrNull(value) {
  return value === null || (
    typeof value === 'string' && MINOR_AMOUNT.test(value)
  );
}

function isIsoTimestamp(value) {
  return (
    typeof value === 'string' &&
    ISO_TIMESTAMP.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isBusinessDate(value) {
  if (typeof value !== 'string' || !BUSINESS_DATE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function isValidTimezone(value) {
  if (!isNonEmptyString(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

export function validateParameterCard(card) {
  const checks = [];
  checks.push(
    check(
      'card.schema_version',
      card?.schema_version === AD_PILOT_SCHEMA_VERSION
        ? 'pass'
        : 'fail',
      AD_PILOT_SCHEMA_VERSION,
      card?.schema_version ?? null,
      'parameter card schema version must be recognized',
    ),
    check(
      'card.experiment_id',
      card?.experiment_id === AD_PILOT_EXPERIMENT_ID
        ? 'pass'
        : 'fail',
      AD_PILOT_EXPERIMENT_ID,
      card?.experiment_id ?? null,
      'parameter card must belong to the first SG pilot',
    ),
    check(
      'card.status_prelaunch',
      [
        'draft_pending_approval',
        'frozen_for_paused_creation',
        'frozen_pending_approval',
      ].includes(
        card?.status,
      )
        ? 'pass'
        : 'fail',
      'draft, frozen for paused creation, or frozen for launch approval',
      card?.status ?? null,
      'pre-launch card cannot claim launch or completion',
    ),
    check(
      'authorization.cash_cap',
      card?.authorization?.currency === 'SGD' &&
        card?.authorization?.authorized_max_cash_spend_minor ===
          String(AD_PILOT_MAX_CASH_SPEND_MINOR)
        ? 'pass'
        : 'fail',
      {
        currency: 'SGD',
        authorized_max_cash_spend_minor: String(
          AD_PILOT_MAX_CASH_SPEND_MINOR,
        ),
      },
      {
        currency:
          card?.authorization?.currency ?? null,
        authorized_max_cash_spend_minor:
          card?.authorization?.authorized_max_cash_spend_minor ?? null,
      },
      'authorized cash cap must remain S$50',
    ),
    check(
      'authorization.grants_do_not_expand_cap',
      card?.authorization?.grants_coupons_subsidies_expand_cap ===
        false
        ? 'pass'
        : 'fail',
      false,
      card?.authorization
        ?.grants_coupons_subsidies_expand_cap ?? null,
      'grants, coupons, and subsidies cannot expand cash authorization',
    ),
    check(
      'authorization.launch_not_implied',
      card?.authorization?.preparation_authorized === true &&
        card?.authorization?.launch_authorized_by_this_card === false
        ? 'pass'
        : 'fail',
      {
        preparation_authorized: true,
        launch_authorized_by_this_card: false,
      },
      {
        preparation_authorized:
          card?.authorization?.preparation_authorized ?? null,
        launch_authorized_by_this_card:
          card?.authorization?.launch_authorized_by_this_card ?? null,
      },
      'preparation may be authorized while launch remains separately gated',
    ),
    check(
      'authorization.checkpoint',
      card?.authorization?.technical_checkpoint_minor ===
        String(AD_PILOT_CHECKPOINT_MINOR)
        ? 'pass'
        : 'fail',
      String(AD_PILOT_CHECKPOINT_MINOR),
      card?.authorization?.technical_checkpoint_minor ?? null,
      'technical checkpoint must remain S$25',
    ),
    check(
      'scope.one_shop_sku_campaign_ad_group_ad_creative',
      card?.scope?.shop_count === 1 &&
        card?.scope?.sku_count === 1 &&
        card?.scope?.campaign_count === 1 &&
        card?.scope?.ad_group_count === 1 &&
        card?.scope?.ad_count === 1 &&
        card?.scope?.creative_count === 1
        ? 'pass'
        : 'fail',
      {
        shop_count: 1,
        sku_count: 1,
        campaign_count: 1,
        ad_group_count: 1,
        ad_count: 1,
        creative_count: 1,
      },
      card?.scope ?? null,
      'first pilot must remain single-variable',
    ),
    check(
      'scope.shop_region',
      card?.shop?.region === 'SG' ? 'pass' : 'fail',
      'SG',
      card?.shop?.region ?? null,
      'first pilot is limited to SG store',
    ),
    check(
      'scope.no_profit_or_incrementality_claim',
      card?.claims?.allow_true_profit === false &&
        card?.claims?.allow_break_even_roas === false &&
        card?.claims?.allow_pure_paid_incrementality === false
        ? 'pass'
        : 'fail',
      {
        allow_true_profit: false,
        allow_break_even_roas: false,
        allow_pure_paid_incrementality: false,
      },
      card?.claims ?? null,
      'technical pilot cannot claim profit, break-even ROAS, or incrementality',
    ),
  );
  return checks;
}

export function validateSelectedConfiguration(card) {
  const checks = [];
  checks.push(
    check(
      'shop.selected',
      isNonEmptyString(card?.shop?.shop_id) &&
        isNonEmptyString(card?.shop?.shop_name)
        ? 'pass'
        : 'pending',
      'selected SG shop id and name',
      {
        shop_id: card?.shop?.shop_id ?? null,
        shop_name: card?.shop?.shop_name ?? null,
      },
      'select and record the SG shop',
    ),
    check(
      'sku.selected',
      isNonEmptyString(card?.sku?.sku_id) &&
        isNonEmptyString(card?.sku?.seller_sku) &&
        isNonEmptyString(card?.sku?.sku_name) &&
        isNonEmptyString(card?.sku?.selection_reason) &&
        card?.sku?.manual_eligibility_verified === true &&
        card?.sku?.purchasable_verified === true &&
        card?.sku?.inventory_verified === true &&
        card?.sku?.ad_eligible_verified === true
        ? 'pass'
        : 'pending',
      'one manually verified, purchasable, stocked, ad-eligible SKU',
      card?.sku ?? null,
      'select one SKU and verify purchasability, stock, ad eligibility, and anchor',
    ),
    check(
      'account.identity',
      isNonEmptyString(card?.ad_account?.ad_account_id) &&
        card?.ad_account?.currency === 'SGD' &&
        isValidTimezone(card?.ad_account?.timezone) &&
        card?.ad_account?.timezone_confirmed === true
        ? 'pass'
        : 'pending',
      'ad account id, SGD, confirmed IANA timezone',
      card?.ad_account ?? null,
      'record confirmed Ads Manager account currency and timezone',
    ),
    check(
      'entities.one_each',
      isNonEmptyString(card?.ad_entities?.campaign_id) &&
        isNonEmptyString(card?.ad_entities?.ad_group_id) &&
        isNonEmptyString(card?.ad_entities?.ad_id) &&
        isNonEmptyString(card?.ad_entities?.campaign_name) &&
        isNonEmptyString(card?.ad_entities?.ad_group_name) &&
        isNonEmptyString(card?.ad_entities?.ad_name)
        ? 'pass'
        : 'pending',
      'one identified campaign, ad group, and ad',
      card?.ad_entities ?? null,
      'create entities only after approval, then fill IDs before spend',
    ),
    check(
      'targeting.objective_optimization_attribution',
      isNonEmptyString(card?.ad_entities?.objective) &&
        isNonEmptyString(card?.ad_entities?.optimization_event) &&
        isNonEmptyString(card?.ad_entities?.attribution_window) &&
        card?.ad_entities?.conversion_target ===
          'TikTok Shop purchase'
        ? 'pass'
        : 'pending',
      'confirmed objective, optimization event, attribution window, Shop purchase target',
      {
        objective: card?.ad_entities?.objective ?? null,
        optimization_event:
          card?.ad_entities?.optimization_event ?? null,
        attribution_window:
          card?.ad_entities?.attribution_window ?? null,
        conversion_target:
          card?.ad_entities?.conversion_target ?? null,
      },
      'freeze objective, optimization event, attribution window, and Shop conversion target',
    ),
    check(
      'product.anchor',
      isNonEmptyString(card?.product_mapping?.ad_account_product_anchor_id) &&
        isNonEmptyString(card?.product_mapping?.product_id) &&
        card?.product_mapping?.anchor_verified === true
        ? 'pass'
        : 'pending',
      'verified product anchor and product id',
      card?.product_mapping ?? null,
      'record exact Ads Manager product anchor and Shop product mapping',
    ),
    check(
      'creative.identity',
      isNonEmptyString(card?.creative?.creative_id) &&
        isNonEmptyString(card?.creative?.asset_name) &&
        SHA256.test(card?.creative?.asset_sha256 || '') &&
        isNonEmptyString(card?.creative?.landing_destination) &&
        card?.creative?.use_authorized === true &&
        card?.creative?.frozen === true
        ? 'pass'
        : 'pending',
      'one authorized, frozen creative and destination',
      card?.creative ?? null,
      'record one creative identity, asset name, and destination',
    ),
    check(
      'execution.people_and_stop',
      isNonEmptyString(card?.execution?.operator) &&
        isNonEmptyString(card?.execution?.approver) &&
        isNonEmptyString(card?.execution?.stop_operator) &&
        isNonEmptyString(card?.execution?.stop_method) &&
        card?.execution?.stop_method_verified === true
        ? 'pass'
        : 'pending',
      'operator, approver, stop operator, verified stop method',
      card?.execution ?? null,
      'assign operators and a verified stop method before launch',
    ),
  );
  return checks;
}

export function validatePausedCreationConfiguration(card) {
  const checks = [];
  checks.push(
    check(
      'shop.selected',
      isNonEmptyString(card?.shop?.shop_id) &&
        isNonEmptyString(card?.shop?.shop_name) &&
        card?.shop?.currency === 'SGD'
        ? 'pass'
        : 'pending',
      'selected SG shop id, name, and SGD currency',
      {
        shop_id: card?.shop?.shop_id ?? null,
        shop_name: card?.shop?.shop_name ?? null,
        currency: card?.shop?.currency ?? null,
      },
      'select and record the SG shop',
    ),
    check(
      'sku.selected_for_paused_creation',
      isNonEmptyString(card?.sku?.sku_id) &&
        isNonEmptyString(card?.sku?.seller_sku) &&
        isNonEmptyString(card?.sku?.sku_name) &&
        isNonEmptyString(card?.sku?.selection_reason) &&
        card?.sku?.manual_eligibility_verified === true &&
        card?.sku?.purchasable_verified === true &&
        card?.sku?.inventory_verified === true &&
        card?.sku?.ad_eligible_verified === true
        ? 'pass'
        : 'pending',
      'one manually verified, purchasable, stocked, ad-eligible SKU',
      card?.sku ?? null,
      'select one SKU and verify purchasability, stock, ad eligibility, and anchor',
    ),
    check(
      'account.identity_for_paused_creation',
      isNonEmptyString(card?.ad_account?.ad_account_id) &&
        card?.ad_account?.currency === 'SGD' &&
        isValidTimezone(card?.ad_account?.timezone) &&
        card?.ad_account?.timezone_confirmed === true
        ? 'pass'
        : 'pending',
      'ad account id, SGD, confirmed IANA timezone',
      card?.ad_account ?? null,
      'record confirmed Ads Manager account currency and timezone',
    ),
    check(
      'entities.names_configured_before_creation',
      isNonEmptyString(card?.ad_entities?.campaign_name) &&
        isNonEmptyString(card?.ad_entities?.ad_group_name) &&
        isNonEmptyString(card?.ad_entities?.ad_name)
        ? 'pass'
        : 'pending',
      'campaign, ad group, and ad names configured before paused creation',
      {
        campaign_name: card?.ad_entities?.campaign_name ?? null,
        ad_group_name: card?.ad_entities?.ad_group_name ?? null,
        ad_name: card?.ad_entities?.ad_name ?? null,
      },
      'record exact names before the paused-creation approval',
    ),
    check(
      'entities.creation_is_paused_and_non_delivering',
      card?.ad_entities?.created === false &&
        card?.ad_entities?.enabled === false
        ? 'pass'
        : 'fail',
      {
        created: false,
        enabled: false,
      },
      {
        created: card?.ad_entities?.created ?? null,
        enabled: card?.ad_entities?.enabled ?? null,
      },
      'pre-creation card cannot claim a created or enabled entity',
    ),
    check(
      'targeting.objective_optimization_attribution',
      isNonEmptyString(card?.ad_entities?.objective) &&
        isNonEmptyString(card?.ad_entities?.optimization_event) &&
        isNonEmptyString(card?.ad_entities?.attribution_window) &&
        card?.ad_entities?.conversion_target ===
          'TikTok Shop purchase'
        ? 'pass'
        : 'pending',
      'confirmed objective, optimization event, attribution window, Shop purchase target',
      {
        objective: card?.ad_entities?.objective ?? null,
        optimization_event:
          card?.ad_entities?.optimization_event ?? null,
        attribution_window:
          card?.ad_entities?.attribution_window ?? null,
        conversion_target:
          card?.ad_entities?.conversion_target ?? null,
      },
      'freeze objective, optimization event, attribution window, and Shop conversion target',
    ),
    check(
      'product.anchor_verified_before_creation',
      isNonEmptyString(card?.product_mapping?.ad_account_product_anchor_id) &&
        isNonEmptyString(card?.product_mapping?.product_id) &&
        card?.product_mapping?.anchor_verified === true
        ? 'pass'
        : 'pending',
      'verified product anchor and product id',
      card?.product_mapping ?? null,
      'record exact Ads Manager product anchor and Shop product mapping',
    ),
    check(
      'creative.source_authorized_before_creation',
      isNonEmptyString(card?.creative?.asset_name) &&
        SHA256.test(card?.creative?.asset_sha256 || '') &&
        isNonEmptyString(card?.creative?.landing_destination) &&
        card?.creative?.use_authorized === true &&
        card?.creative?.frozen === true
        ? 'pass'
        : 'pending',
      'one authorized, frozen source asset and destination; platform ID may be filled after upload',
      card?.creative ?? null,
      'record one approved source asset, its hash, authorization, and destination',
    ),
    check(
      'execution.people_and_stop',
      isNonEmptyString(card?.execution?.operator) &&
        isNonEmptyString(card?.execution?.approver) &&
        isNonEmptyString(card?.execution?.stop_operator) &&
        isNonEmptyString(card?.execution?.stop_method) &&
        card?.execution?.stop_method_verified === true
        ? 'pass'
        : 'pending',
      'operator, approver, stop operator, verified stop method',
      card?.execution ?? null,
      'assign operators and a verified stop method before creation approval',
    ),
  );
  return checks;
}

export function validateBudget(card) {
  const checks = [];
  const authorization = card?.authorization || {};
  const budget = card?.budget || {};
  const maximum = Number(
    authorization.authorized_max_cash_spend_minor || '0',
  );
  const minimumDaily = budget.platform_minimum_daily_budget_minor;
  const daily = budget.daily_budget_minor;
  const plannedDays = budget.planned_days;
  const totalCap = budget.platform_total_budget_cap_minor;

  checks.push(
    check(
      'budget.platform_rule_evidence',
      budget.platform_rule_confirmed === true &&
        isPositiveMinor(minimumDaily) &&
        budget.total_budget_enforcement_confirmed === true &&
        budget.cash_spend_stop_confirmed === true
        ? 'pass'
        : 'pending',
      'confirmed minimum daily budget, total budget enforcement, and cash-spend stop',
      {
        platform_rule_confirmed:
          budget.platform_rule_confirmed ?? null,
        platform_minimum_daily_budget_minor:
          minimumDaily ?? null,
        total_budget_enforcement_confirmed:
          budget.total_budget_enforcement_confirmed ?? null,
        cash_spend_stop_confirmed:
          budget.cash_spend_stop_confirmed ?? null,
      },
      'obtain and attach current Ads Manager budget-rule evidence',
    ),
    check(
      'budget.daily_and_total_set',
      isPositiveMinor(daily) && isPositiveMinor(totalCap)
        ? 'pass'
        : 'pending',
      'positive daily and platform total cash caps',
      {
        daily_budget_minor: daily ?? null,
        platform_total_budget_cap_minor: totalCap ?? null,
      },
      'enter both daily and platform total cash caps',
    ),
    check(
      'budget.total_within_authorization',
      isPositiveMinor(totalCap) &&
        BigInt(totalCap) <= BigInt(maximum)
        ? 'pass'
        : isPositiveMinor(totalCap)
          ? 'fail'
          : 'pending',
      `platform total cap <= ${maximum} minor`,
      totalCap ?? null,
      'platform total cap cannot exceed S$50',
    ),
  );

  const positiveMinimum = isPositiveMinor(minimumDaily)
    ? Number(minimumDaily)
    : null;
  const maximumLegalDays =
    positiveMinimum && positiveMinimum > 0
      ? Math.floor(maximum / positiveMinimum)
      : null;
  const expectedDays =
    maximumLegalDays === null ? null : Math.min(7, maximumLegalDays);
  checks.push(
    check(
      'budget.legal_duration_exists',
      maximumLegalDays === null
        ? 'pending'
        : maximumLegalDays >= 1
          ? 'pass'
          : 'fail',
      'at least one compliant day within S$50',
      {
        platform_minimum_daily_budget_minor: minimumDaily ?? null,
        maximum_legal_days_within_cap: maximumLegalDays,
      },
      'if no legal day exists, stop at rehearsal',
    ),
    check(
      'budget.planned_days',
      expectedDays === null
        ? 'pending'
        : expectedDays === 0
          ? 'fail'
          : Number.isInteger(plannedDays) &&
              plannedDays === expectedDays
            ? 'pass'
            : 'fail',
      expectedDays === null
        ? 'computed after minimum budget is known'
        : `preferred 7 days; if constrained, exactly ${expectedDays} legal days`,
      plannedDays ?? null,
      'use 7 days when legal; otherwise use the longest legal full period within S$50',
    ),
    check(
      'budget.daily_at_least_platform_minimum',
      isPositiveMinor(daily) && positiveMinimum !== null
        ? Number(daily) >= positiveMinimum
          ? 'pass'
          : 'fail'
        : 'pending',
      `daily >= ${minimumDaily ?? 'platform minimum'}`,
      daily ?? null,
      'daily budget must meet the platform minimum',
    ),
    check(
      'budget.daily_times_days_within_total_cap',
      isPositiveMinor(daily) &&
        Number.isInteger(plannedDays) &&
        plannedDays > 0 &&
        isPositiveMinor(totalCap)
        ? Number(daily) * plannedDays <= Number(totalCap)
          ? 'pass'
          : 'fail'
        : 'pending',
      'daily budget multiplied by planned days <= platform total cap',
      {
        daily_budget_minor: daily ?? null,
        planned_days: plannedDays ?? null,
        platform_total_budget_cap_minor: totalCap ?? null,
      },
      'budget settings must mathematically fit the total cap',
    ),
    check(
      'budget.short_duration_exception',
      expectedDays === null
        ? 'pending'
        : expectedDays === 7
          ? 'pass'
          : isNonEmptyString(budget.duration_decision_basis)
            ? 'pass'
            : 'fail',
      'seven days unless minimum budget forces a shorter legal period with recorded basis',
      budget.duration_decision_basis ?? null,
      'record why fewer than seven days is the longest legal period',
    ),
  );
  return checks;
}

function validateRequiredStringFields(checks, prefix, object, fields) {
  for (const field of fields) {
    checks.push(
      check(
        `${prefix}.${field}`,
        isNonEmptyString(object?.[field]) ? 'pass' : 'fail',
        'non-empty string',
        object?.[field] ?? null,
        `${field} is required in canonical ad report`,
      ),
    );
  }
}

function validateMinorMetric(checks, prefix, object, field) {
  checks.push(
    check(
      `${prefix}.${field}`,
      isNonNegativeMinorOrNull(object?.[field]) ? 'pass' : 'fail',
      'non-negative integer minor-unit string or null',
      object?.[field] ?? null,
      `${field} must preserve exact minor units`,
    ),
  );
}

function validateCountMetric(checks, prefix, object, field) {
  const value = object?.[field];
  checks.push(
    check(
      `${prefix}.${field}`,
      value === null || (
        typeof value === 'string' &&
        MINOR_AMOUNT.test(value)
      )
        ? 'pass'
        : 'fail',
      'non-negative integer string or null',
      value ?? null,
      `${field} must remain exact and may be null only when not reported`,
    ),
  );
}

export function validateCanonicalAdReport(report) {
  const checks = [];
  const evidenceClass = report?.evidence_class;
  const isSynthetic =
    evidenceClass === 'synthetic_example_not_evidence';
  const isOfficial = [
    'official_ads_manager_export',
    'official_read_only_api',
  ].includes(evidenceClass);
  checks.push(
    check(
      'report.schema_version',
      report?.schema_version === AD_REPORT_SCHEMA_VERSION
        ? 'pass'
        : 'fail',
      AD_REPORT_SCHEMA_VERSION,
      report?.schema_version ?? null,
      'canonical ad report schema must be recognized',
    ),
    check(
      'report.evidence_class',
      isSynthetic || isOfficial ? 'pass' : 'fail',
      'official export/API or explicitly marked synthetic example',
      evidenceClass ?? null,
      'synthetic examples cannot masquerade as evidence',
    ),
    check(
      'report.acquired_at',
      isIsoTimestamp(report?.acquired_at) ? 'pass' : 'fail',
      'UTC ISO timestamp',
      report?.acquired_at ?? null,
      'record acquisition time separately from business date',
    ),
    check(
      'report.report_purpose',
      ['account_access_proof', 'campaign_performance'].includes(
        report?.report_purpose,
      )
        ? 'pass'
        : 'fail',
      'account_access_proof or campaign_performance',
      report?.report_purpose ?? null,
      'name the purpose of this canonical report',
    ),
    check(
      'source.system',
      report?.source?.system === 'TikTok Ads Manager'
        ? 'pass'
        : 'fail',
      'TikTok Ads Manager',
      report?.source?.system ?? null,
      'only official Ads Manager data can serve as evidence',
    ),
    check(
      'source.acquisition_method',
      [
        'official_daily_export',
        'official_read_only_api',
        'synthetic_example',
      ].includes(report?.source?.acquisition_method)
        ? 'pass'
        : 'fail',
      'recognized acquisition method',
      report?.source?.acquisition_method ?? null,
      'record how the report was acquired',
    ),
    check(
      'source.original_evidence',
      report?.source?.original_evidence &&
        isNonEmptyString(
          report.source.original_evidence.relative_path,
        ) &&
        SHA256.test(
          report.source.original_evidence.sha256 || '',
        ) &&
        Number.isInteger(
          report.source.original_evidence.size_bytes,
        ) &&
        report.source.original_evidence.size_bytes > 0 &&
        isIsoTimestamp(report.source.original_evidence.exported_at)
        ? 'pass'
        : 'fail',
      'confined relative path, SHA-256, positive byte size, export timestamp',
      report?.source?.original_evidence ?? null,
      'bind canonical rows to a retained official source artifact',
    ),
    check(
      'account.identity',
      isNonEmptyString(report?.account?.ad_account_id) &&
        report?.account?.currency === 'SGD' &&
        isValidTimezone(report?.account?.timezone)
        ? 'pass'
        : 'fail',
      'account id, SGD, valid IANA timezone',
      report?.account ?? null,
      'account currency and timezone are mandatory dimensions',
    ),
    check(
      'rows.array',
      Array.isArray(report?.rows) ? 'pass' : 'fail',
      'array',
      Array.isArray(report?.rows) ? 'array' : null,
      'canonical rows must be an array',
    ),
  );

  const rows = Array.isArray(report?.rows) ? report.rows : [];
  if (!isSynthetic) {
    checks.push(
      check(
        'rows.official_non_empty',
        rows.length > 0 ? 'pass' : 'pending',
        'at least one official row',
        rows.length,
        'empty export does not prove metric access',
      ),
    );
  }

  const seenKeys = new Set();
  rows.forEach((row, index) => {
    const prefix = `rows[${index}]`;
    checks.push(
      check(
        `${prefix}.business_date`,
        isBusinessDate(row?.business_date) ? 'pass' : 'fail',
        'valid YYYY-MM-DD',
        row?.business_date ?? null,
        'business date must be calendar-valid',
      ),
    );
    validateRequiredStringFields(checks, prefix, row, [
      'record_key',
      'shop_id',
      'sku_id',
      'seller_sku',
      'campaign_id',
      'ad_group_id',
      'ad_id',
      'campaign_status',
      'objective',
      'optimization_event',
      'attribution_window',
      'product_anchor_id',
      'creative_id',
      'source_row_locator',
    ]);
    for (const field of [
      'reported_spend_minor',
      'cash_spend_minor',
      'grant_applied_minor',
      'coupon_applied_minor',
      'subsidy_applied_minor',
      'attributed_gmv_minor',
      'daily_budget_minor',
      'total_budget_minor',
    ]) {
      validateMinorMetric(checks, prefix, row, field);
    }
    for (const field of [
      'impressions',
      'clicks',
      'conversions',
      'attributed_orders',
    ]) {
      validateCountMetric(checks, prefix, row, field);
    }
    checks.push(
      check(
        `${prefix}.record_key_unique`,
        isNonEmptyString(row?.record_key) &&
          !seenKeys.has(row.record_key)
          ? 'pass'
          : 'fail',
        'unique non-empty record key',
        row?.record_key ?? null,
        'duplicate canonical rows are not allowed',
      ),
    );
    if (isNonEmptyString(row?.record_key)) {
      seenKeys.add(row.record_key);
    }
  });

  return {
    checks,
    is_synthetic: isSynthetic,
    row_count: rows.length,
  };
}

export function validateAdReportAgainstCard(report, card) {
  const checks = [];
  checks.push(
    check(
      'report.experiment_matches_card',
      report?.experiment_id === card?.experiment_id
        ? 'pass'
        : 'fail',
      card?.experiment_id ?? null,
      report?.experiment_id ?? null,
      'campaign performance report must bind to this experiment',
    ),
  );
  checks.push(
    check(
      'report.account_matches_card',
      report?.account?.ad_account_id ===
        card?.ad_account?.ad_account_id &&
        report?.account?.currency ===
          card?.ad_account?.currency &&
        report?.account?.timezone === card?.ad_account?.timezone
        ? 'pass'
        : 'fail',
      {
        ad_account_id:
          card?.ad_account?.ad_account_id ?? null,
        currency: card?.ad_account?.currency ?? null,
        timezone: card?.ad_account?.timezone ?? null,
      },
      report?.account ?? null,
      'ad report account, currency, and timezone must match frozen card',
    ),
  );
  const rows = Array.isArray(report?.rows) ? report.rows : [];
  for (const [index, row] of rows.entries()) {
    checks.push(
      check(
        `report.rows[${index}].entity_mapping`,
        row.shop_id === card?.shop?.shop_id &&
          row.sku_id === card?.sku?.sku_id &&
          row.seller_sku === card?.sku?.seller_sku &&
          row.campaign_id === card?.ad_entities?.campaign_id &&
          row.ad_group_id === card?.ad_entities?.ad_group_id &&
          row.ad_id === card?.ad_entities?.ad_id &&
          row.product_anchor_id ===
            card?.product_mapping
              ?.ad_account_product_anchor_id &&
          row.creative_id === card?.creative?.creative_id
          ? 'pass'
          : 'fail',
        'row maps to frozen shop, SKU, campaign, ad group, ad, product anchor, and creative',
        {
          shop_id: row.shop_id,
          sku_id: row.sku_id,
          seller_sku: row.seller_sku,
          campaign_id: row.campaign_id,
          ad_group_id: row.ad_group_id,
          ad_id: row.ad_id,
          product_anchor_id: row.product_anchor_id,
          creative_id: row.creative_id,
        },
        'unmapped ad rows cannot enter pilot evidence',
      ),
    );
  }
  return checks;
}

export function assessAdMeasurementCompleteness(report, card) {
  const checks = [];
  const requiredFields = card?.measurement?.required_ad_fields;
  if (!Array.isArray(requiredFields) || requiredFields.length === 0) {
    return [
      check(
        'report.required_ad_fields_defined',
        'fail',
        'non-empty required_ad_fields list',
        requiredFields ?? null,
        'parameter card must define required ad metrics',
      ),
    ];
  }
  const rows = Array.isArray(report?.rows) ? report.rows : [];
  for (const [index, row] of rows.entries()) {
    for (const field of requiredFields) {
      checks.push(
        check(
          `report.rows[${index}].${field}`,
          row[field] === null || row[field] === undefined
            ? 'pending'
            : 'pass',
          'reported value',
          row[field] ?? null,
          `${field} is required before this report can pass launch evidence`,
        ),
      );
    }
  }
  return checks;
}

export function summarizeChecks(checks) {
  const summary = { pass: 0, pending: 0, fail: 0 };
  for (const item of checks) {
    summary[item.status] += 1;
  }
  return summary;
}
