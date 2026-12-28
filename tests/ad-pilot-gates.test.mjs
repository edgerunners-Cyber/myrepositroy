import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  readJson,
  validateWithContract,
} from '../lib/ad-pilot-contracts.mjs';
import {
  sha256File,
  summarizeChecks,
  validateBudget,
  validateParameterCard,
  validatePausedCreationConfiguration,
  validateSelectedConfiguration,
} from '../lib/ad-pilot.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const parameterSchema =
  'pilot/SG-AD-PILOT-001/schemas/parameter-card-v1.schema.json';
const launchSchema =
  'pilot/SG-AD-PILOT-001/schemas/launch-approval-record-v1.schema.json';
const creationSchema =
  'pilot/SG-AD-PILOT-001/schemas/paused-creation-approval-record-v1.schema.json';

function load(relativePath) {
  return structuredClone(readJson(projectRoot, relativePath));
}

function configuredCard(stage = 'launch') {
  const card = load('pilot/SG-AD-PILOT-001/parameter-card.json');
  const creation = stage === 'creation';
  card.status = creation
    ? 'frozen_for_paused_creation'
    : 'frozen_pending_approval';
  card.sku = {
    ...card.sku,
    sku_id: '1738193393032332432',
    seller_sku: 'BIOLAB-Energy essence-5ml5p*4',
    sku_name: '4Boxes',
    candidate_rank: 1,
    selection_reason: 'test fixture only',
    manual_eligibility_verified: true,
    purchasable_verified: true,
    inventory_verified: true,
    ad_eligible_verified: true,
  };
  card.ad_account = {
    ad_account_id: 'test-ad-account',
    ad_account_name: 'test account',
    currency: 'SGD',
    timezone: 'Asia/Singapore',
    timezone_confirmed: true,
  };
  card.ad_entities = {
    campaign_id: creation ? null : 'test-campaign-id',
    campaign_name: 'SG-AD-PILOT-001-C1',
    ad_group_id: creation ? null : 'test-ad-group-id',
    ad_group_name: 'SG-AD-PILOT-001-AG1',
    ad_id: creation ? null : 'test-ad-id',
    ad_name: 'SG-AD-PILOT-001-A1',
    objective: 'Product sales',
    optimization_event: 'Complete payment',
    attribution_window: '7 days click',
    conversion_target: 'TikTok Shop purchase',
    created: !creation,
    enabled: false,
  };
  card.product_mapping = {
    product_id: '1737612168765015184',
    ad_account_product_anchor_id: 'test-anchor',
    anchor_verified: true,
  };
  card.creative = {
    creative_id: creation ? null : 'test-creative-id',
    asset_name: 'test-asset.mp4',
    asset_sha256: crypto.createHash('sha256').update('test').digest('hex'),
    landing_destination: 'https://example.invalid/test',
    use_authorized: true,
    frozen: true,
  };
  card.budget = {
    ...card.budget,
    planned_days: 7,
    daily_budget_minor: '714',
    platform_total_budget_cap_minor: '5000',
    platform_minimum_daily_budget_minor: '714',
    duration_decision_basis: null,
    platform_rule_confirmed: true,
    total_budget_enforcement_confirmed: true,
    cash_spend_stop_confirmed: true,
  };
  card.execution = {
    ...card.execution,
    planned_start_at: '2026-12-23T02:00:00Z',
    operator: 'test-operator',
    approver: 'test-approver',
    stop_operator: 'test-stop-operator',
    stop_method: 'test verified stop control',
    stop_method_verified: true,
  };
  return card;
}

function status(checks, wanted) {
  return checks.filter((item) => item.status === wanted);
}

test('draft card remains non-ready and has no failed hard gates', () => {
  const card = load('pilot/SG-AD-PILOT-001/parameter-card.json');
  const hard = validateParameterCard(card);
  assert.equal(status(hard, 'fail').length, 0);
  assert.ok(status(validatePausedCreationConfiguration(card), 'pending').length > 0);
  assert.ok(status(validateSelectedConfiguration(card), 'pending').length > 0);
});

test('complete paused-creation configuration passes without platform IDs', () => {
  const card = configuredCard('creation');
  assert.equal(
    status(validateParameterCard(card), 'fail').length,
    0,
  );
  assert.equal(
    summarizeChecks(validatePausedCreationConfiguration(card)).pending,
    0,
  );
  assert.equal(summarizeChecks(validateBudget(card)).fail, 0);
  assert.equal(summarizeChecks(validateBudget(card)).pending, 0);
  assert.equal(
    validateWithContract(projectRoot, parameterSchema, card).valid,
    true,
  );
});

test('complete launch configuration passes all configuration gates', () => {
  const card = configuredCard('launch');
  assert.equal(
    summarizeChecks(validateSelectedConfiguration(card)).pending,
    0,
  );
  assert.equal(
    summarizeChecks(validateSelectedConfiguration(card)).fail,
    0,
  );
  assert.equal(
    validateWithContract(projectRoot, parameterSchema, card).valid,
    true,
  );
});

test('missing inventory and creative authorization remain pending', () => {
  const card = configuredCard('launch');
  card.sku.inventory_verified = false;
  card.creative.use_authorized = false;
  const checks = validateSelectedConfiguration(card);
  assert.equal(
    checks.find((item) => item.id === 'sku.selected').status,
    'pending',
  );
  assert.equal(
    checks.find((item) => item.id === 'creative.identity').status,
    'pending',
  );
});

test('cash cap above S$50 fails both schema and runtime gates', () => {
  const card = configuredCard('launch');
  card.authorization.authorized_max_cash_spend_minor = '5001';
  assert.equal(
    status(validateParameterCard(card), 'fail').some(
      (item) => item.id === 'authorization.cash_cap',
    ),
    true,
  );
  assert.equal(
    validateWithContract(projectRoot, parameterSchema, card).valid,
    false,
  );
});

test('daily budget times planned days cannot exceed total cap', () => {
  const card = configuredCard('launch');
  card.budget.daily_budget_minor = '800';
  const checks = validateBudget(card);
  assert.equal(
    checks.find(
      (item) => item.id === 'budget.daily_times_days_within_total_cap',
    ).status,
    'fail',
  );
});

test('shorter legal period requires its recorded reason', () => {
  const card = configuredCard('launch');
  card.budget.platform_minimum_daily_budget_minor = '1000';
  card.budget.daily_budget_minor = '1000';
  card.budget.planned_days = 5;
  card.budget.platform_total_budget_cap_minor = '5000';
  card.budget.duration_decision_basis =
    'S$10 minimum times 5 days is the longest legal full period';
  assert.equal(
    summarizeChecks(validateBudget(card)).fail,
    0,
  );
  card.budget.duration_decision_basis = null;
  assert.equal(
    validateBudget(card).find(
      (item) => item.id === 'budget.short_duration_exception',
    ).status,
    'fail',
  );
});

test('paused creation can never claim an enabled entity', () => {
  const card = configuredCard('creation');
  card.ad_entities.enabled = true;
  assert.equal(
    validatePausedCreationConfiguration(card).find(
      (item) => item.id === 'entities.creation_is_paused_and_non_delivering',
    ).status,
    'fail',
  );
  assert.equal(
    validateWithContract(projectRoot, parameterSchema, card).valid,
    false,
  );
});

test('approval schemas bind approval to facts and preserve hard limits', () => {
  const launch = load('pilot/SG-AD-PILOT-001/approval-record.json');
  const creation = load(
    'pilot/SG-AD-PILOT-001/creation-approval-record.json',
  );
  assert.equal(
    validateWithContract(projectRoot, launchSchema, launch).valid,
    true,
  );
  assert.equal(
    validateWithContract(projectRoot, creationSchema, creation).valid,
    true,
  );

  launch.status = 'approved_to_launch';
  launch.approved_parameter_card_sha256 = 'a'.repeat(64);
  launch.approved_by = 'test approver';
  launch.approved_at = '2026-12-22T12:00:00Z';
  launch.approval_text = 'test approval';
  for (const key of Object.keys(launch.confirmation_checklist)) {
    launch.confirmation_checklist[key] = true;
  }
  assert.equal(
    validateWithContract(projectRoot, launchSchema, launch).valid,
    true,
  );
  launch.confirmation_checklist.final_sku_confirmed = false;
  assert.equal(
    validateWithContract(projectRoot, launchSchema, launch).valid,
    false,
  );

  creation.status = 'approved_to_create_paused';
  creation.allowed_actions.push('enable delivery');
  assert.equal(
    validateWithContract(projectRoot, creationSchema, creation).valid,
    false,
  );
});

test('preflight fails when approved card hash does not match', () => {
  const tempDirectory = fs.mkdtempSync(
    path.join(projectRoot, 'pilot', 'SG-AD-PILOT-001', '.gate-test-'),
  );
  const relativeDirectory = path
    .relative(projectRoot, tempDirectory)
    .split(path.sep)
    .join('/');
  const cardPath = `${relativeDirectory}/card.json`;
  const approvalPath = `${relativeDirectory}/approval.json`;
  const card = configuredCard('launch');
  const approval = load('pilot/SG-AD-PILOT-001/approval-record.json');
  approval.status = 'approved_to_launch';
  approval.parameter_card_path = cardPath;
  approval.approved_parameter_card_sha256 = '0'.repeat(64);
  approval.approved_by = 'test approver';
  approval.approved_at = '2026-12-22T12:00:00Z';
  approval.approval_text = 'test approval';
  for (const key of Object.keys(approval.confirmation_checklist)) {
    approval.confirmation_checklist[key] = true;
  }
  fs.writeFileSync(
    path.join(projectRoot, cardPath),
    `${JSON.stringify(card, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(projectRoot, approvalPath),
    `${JSON.stringify(approval, null, 2)}\n`,
  );
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(projectRoot, 'scripts', 'build-sg-ad-pilot-preflight.mjs'),
        '--stage=launch',
        `--card=${cardPath}`,
        `--approval=${approvalPath}`,
      ],
      {
        cwd: projectRoot,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      },
    );
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    const hashCheck = report.checks.find(
      (item) => item.id === 'approval.card_hash',
    );
    assert.equal(hashCheck.status, 'fail');
    assert.equal(
      hashCheck.requirement,
      sha256File(path.join(projectRoot, cardPath)),
    );
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});
