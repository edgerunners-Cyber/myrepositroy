import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { closePool } from '../lib/postgres.mjs';
import {
  createOfficialTikTokAdsAdminClient,
  generateGmvMaxRequestId,
} from '../lib/tiktok-ads-admin-client.mjs';
import { withTikTokAdsMcp } from '../lib/tiktok-ads-mcp-client.mjs';
import {
  SG_ADS_BINDING,
  assertMonitorToolName,
  createApprovalRecord,
  createCashEvidence,
  createControlRequest,
  createControlReview,
  createDailyReport,
  createMonitorSnapshot,
  createPlanDraft,
  createWeeklyReport,
  deriveOfficialMonitorObservations,
  evaluateAdGuardrails,
  executeApprovedPlan,
  isCreativeBoostOperation,
  isMaxDeliveryOperation,
  isSessionOperation,
  sha256Canonical,
  validatePlan,
  verifyCampaignReadback,
  verifySessionReadback,
} from '../lib/tiktok-ads-workflow.mjs';
import {
  PostgresAdsWorkflowRepository,
  findCampaignId,
  planFromStoredRecord,
} from '../lib/tiktok-ads-workflow-store.mjs';

function parseOptions(argv) {
  const [command, ...rest] = argv;
  if (!command || command.startsWith('--')) {
    throw new Error(
      'Use plan, preflight, approve, execute, readback, status, monitor, monitor-cycle, cash-evidence, daily-report, weekly-report, control-request, control-review, preview, stop, enable, delete, update, heat, heat-update, heat-stop, max-delivery, max-delivery-update or max-delivery-delete',
    );
  }
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === '--prepare') {
      options.prepare = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const equalsIndex = argument.indexOf('=');
    const key =
      equalsIndex === -1 ? argument.slice(2) : argument.slice(2, equalsIndex);
    const value =
      equalsIndex === -1 ? rest[index + 1] : argument.slice(equalsIndex + 1);
    if (equalsIndex === -1) {
      index += 1;
    }
    if (!key || value === undefined) {
      throw new Error(`Option requires a value: --${key}`);
    }
    options[key] = value;
  }
  return { command, options };
}

function requireOption(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing required option: --${name}`);
  }
  return value;
}

function parseJsonOption(options, name, fallback) {
  if (!options[name]) {
    return structuredClone(fallback);
  }
  try {
    return JSON.parse(options[name]);
  } catch {
    throw new Error(`--${name} must contain valid JSON`);
  }
}

function optionalNumberOption(options, name) {
  if (options[name] === undefined) {
    return undefined;
  }
  const raw = options[name];
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) {
    throw new Error(`--${name} must be a finite number`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} must be a finite number`);
  }
  return value;
}

function requirePositiveIntegerOption(options, name) {
  const raw = requireOption(options, name);
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`--${name} must be a positive integer in USD cents`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`--${name} must be a positive safe integer in USD cents`);
  }
  return value;
}

function optionalPositiveIntegerOption(options, name) {
  if (options[name] === undefined) {
    return undefined;
  }
  return requirePositiveIntegerOption(options, name);
}

function parseBusinessDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${label} must be YYYY-MM-DD`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const timestamp = Date.UTC(year, month - 1, day);
  if (new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new Error(`${label} is not a valid calendar date`);
  }
  return timestamp;
}

function shiftBusinessDate(value, days, label) {
  const timestamp = parseBusinessDate(value, label);
  return new Date(timestamp + days * 86_400_000).toISOString().slice(0, 10);
}

function decodeMcpPayload(result) {
  if (!result || typeof result !== 'object') {
    return result;
  }
  if (result.isError) {
    const text = Array.isArray(result.content)
      ? result.content
          .filter((item) => item?.type === 'text' && typeof item.text === 'string')
          .map((item) => item.text)
          .join('\n')
      : JSON.stringify(result);
    throw new Error(`Official TikTok Ads MCP error: ${text}`);
  }
  if (!Array.isArray(result.content)) {
    return result;
  }
  const textItems = result.content.filter(
    (item) => item?.type === 'text' && typeof item.text === 'string',
  );
  if (textItems.length === 1) {
    try {
      return JSON.parse(textItems[0].text);
    } catch {
      return result;
    }
  }
  return result;
}

function collectCampaignRecords(value, records = new Map(), seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return records;
  }
  seen.add(value);
  if (
    typeof value.campaign_id === 'string' &&
    value.campaign_id.trim() !== ''
  ) {
    records.set(value.campaign_id, value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCampaignRecords(item, records, seen);
    }
    return records;
  }
  for (const child of Object.values(value)) {
    collectCampaignRecords(child, records, seen);
  }
  return records;
}

function findSessionIdIn(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (typeof value.session_id === 'string' && value.session_id.trim() !== '') {
    return value.session_id;
  }
  for (const child of Object.values(value)) {
    const found = findSessionIdIn(child, seen);
    if (found) {
      return found;
    }
  }
  return null;
}

function collectSessionRecords(value, records = new Map(), seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return records;
  }
  seen.add(value);
  if (typeof value.session_id === 'string' && value.session_id.trim() !== '') {
    records.set(value.session_id, value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSessionRecords(item, records, seen);
    }
    return records;
  }
  for (const child of Object.values(value)) {
    collectSessionRecords(child, records, seen);
  }
  return records;
}

function assertOfficialPayloadSuccess(payload, label) {
  if (
    payload &&
    typeof payload === 'object' &&
    payload.code !== undefined &&
    payload.code !== 0
  ) {
    throw new Error(
      `${label} returned code ${payload.code}: ${payload.message ?? 'unknown error'}`,
    );
  }
  return payload;
}

async function loadPlan(repository, planId) {
  const stored = await repository.getStoredPlan(planId);
  if (!stored) {
    throw new Error(`Plan not found: ${planId}`);
  }
  return {
    stored,
    plan: planFromStoredRecord(stored),
  };
}

async function runPlan(repository, options) {
  const inputPath = requireOption(options, 'input');
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const plan = createPlanDraft({
    ...input,
    request_id: input.request_id ?? generateGmvMaxRequestId(),
  });
  const saved = await repository.savePlan(plan);
  return {
    command: 'plan',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: validatePlan(plan).plan_sha256,
  };
}

async function runPreflight(repository, options) {
  const { plan } = await loadPlan(repository, requireOption(options, 'plan'));
  const checked = validatePlan(plan);
  return {
    command: 'preflight',
    valid: true,
    plan_id: plan.plan_id,
    operation: plan.operation,
    currency: plan.currency,
    cash_cap_minor: plan.cash_cap_minor,
    planned_days: plan.planned_days,
    daily_budget_minor:
      [
        'gmv_max_create',
        'gmv_max_creative_boost_create',
        'gmv_max_max_delivery_create',
      ].includes(plan.operation)
        ? Math.round(plan.parameters.budget * 100)
        : null,
    plan_sha256: checked.plan_sha256,
    invocation_sha256: checked.invocation_sha256,
    allowed_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runApprove(repository, options) {
  const planId = requireOption(options, 'plan');
  const { plan } = await loadPlan(repository, planId);
  const approval = createApprovalRecord(plan, {
    approval_id: options['approval-id'] ?? crypto.randomUUID(),
    approved_by: requireOption(options, 'approved-by'),
    approved_at: options['approved-at'] ?? new Date().toISOString(),
    expires_at: requireOption(options, 'expires-at'),
    approved_cap_minor: requirePositiveIntegerOption(
      options,
      'approved-cap-minor',
    ),
  });
  const saved = await repository.saveApproval(approval);
  return {
    command: 'approve',
    approval_id: saved.approval_id,
    plan_id: saved.plan_id,
    plan_sha256: saved.plan_sha256,
    approved_currency: saved.approved_currency,
    approved_cap_minor: saved.approved_cap_minor,
    allowed_tool: saved.allowed_tool,
    external_side_effect: false,
  };
}

async function runStatus(repository, options) {
  const planId = requireOption(options, 'plan');
  const { stored } = await loadPlan(repository, planId);
  const execution = await repository.getExecutionByPlan(planId);
  return {
    command: 'status',
    plan_id: planId,
    plan_state: stored.state,
    plan_sha256:
      typeof stored.plan_sha256 === 'string'
        ? stored.plan_sha256.trim()
        : stored.plan_sha256,
    execution: execution ?? null,
  };
}

async function runReadback(repository, options, { callOfficialTool }) {
  const planId = requireOption(options, 'plan');
  const { plan } = await loadPlan(repository, planId);
  const checked = validatePlan(plan);
  const execution = await repository.getExecutionByPlan(planId);
  if (!execution) {
    throw new Error('Cannot read back a plan that has no execution ledger');
  }
  if (isSessionOperation(plan.operation)) {
    const actual = await officialSessionReadback({
      plan,
      response: execution.response ?? null,
      callOfficialTool,
    });
    const now = new Date();
    try {
      const verified = verifySessionReadback(plan, actual);
      if (execution.state !== 'verified') {
        await repository.markVerified(
          execution.execution_id,
          verified,
          actual,
          now,
        );
      }
      return {
        command: 'readback',
        state: 'verified',
        plan_id: plan.plan_id,
        execution_id: execution.execution_id,
        campaign_id: verified.campaign_id,
        session_id: verified.session_id,
        deleted: verified.deleted === true,
        invocation_sha256: checked.invocation_sha256,
      };
    } catch (error) {
      if (!['verified', 'stopped'].includes(execution.state)) {
        await repository.markUnknown(
          execution.execution_id,
          {
            name: error.name,
            message: error.message,
            code: error.code ?? null,
          },
          actual,
          now,
        );
      }
      throw error;
    }
  }
  const campaignId =
    options['campaign-id'] ??
    execution.external_campaign_id ??
    plan.target_campaign_id ??
    null;
  const promotionType =
    plan.operation === 'gmv_max_create' &&
    plan.parameters.shopping_ads_type === 'LIVE'
      ? 'LIVE_GMV_MAX'
      : 'PRODUCT_GMV_MAX';
  const filtering =
    campaignId
      ? {
          campaign_ids: [campaignId],
          gmv_max_promotion_types: [promotionType],
          campaign_statuses: [
            plan.operation === 'gmv_max_delete' ? 'STATUS_DELETE' : 'STATUS_ALL',
          ],
        }
      : {
          campaign_name:
            plan.operation === 'gmv_max_create'
              ? plan.parameters.campaign_name
              : undefined,
          gmv_max_promotion_types: [promotionType],
        };
  if (!campaignId && !filtering.campaign_name) {
    throw new Error('Readback requires a campaign ID or approved campaign name');
  }

  const raw = await callOfficialTool('gmv_max_campaign_get', {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    filtering,
    page: 1,
    page_size: 100,
  });
  const payload = decodeMcpPayload(raw);
  const campaigns = [...collectCampaignRecords(payload).values()];
  let actual;
  if (campaignId) {
    actual = campaigns.find((item) => item.campaign_id === campaignId);
  } else {
    const named = campaigns.filter(
      (item) =>
        item.campaign_name === plan.parameters.campaign_name &&
        item.advertiser_id === plan.advertiser_id,
    );
    if (named.length > 1) {
      throw new Error(
        `Ambiguous readback: ${named.length} campaigns match approved name`,
      );
    }
    actual = named[0];
  }
  if (!actual) {
    throw new Error('Official readback found no matching campaign');
  }
  const now = new Date();
  try {
    const verified = verifyCampaignReadback(plan, actual);
    if (execution.state !== 'verified') {
      await repository.markVerified(
        execution.execution_id,
        verified,
        actual,
        now,
      );
    }
    return {
      command: 'readback',
      state: 'verified',
      plan_id: plan.plan_id,
      execution_id: execution.execution_id,
      campaign_id: verified.campaign_id,
      operation_status: verified.operation_status,
      invocation_sha256: checked.invocation_sha256,
    };
  } catch (error) {
    if (!['verified', 'stopped'].includes(execution.state)) {
      await repository.markUnknown(
        execution.execution_id,
        {
          name: error.name,
          message: error.message,
          code: error.code ?? null,
        },
        actual,
        now,
      );
    }
    throw error;
  }
}

async function runMonitor(repository, options) {
  const planId = requireOption(options, 'plan');
  const toolName = assertMonitorToolName(requireOption(options, 'tool'));
  const businessDate = requireOption(options, 'business-date');
  const { plan } = await loadPlan(repository, planId);
  const execution = await repository.getExecutionByPlan(planId);
  const ledgerCampaignId =
    execution?.external_campaign_id ?? plan.target_campaign_id ?? null;
  if (
    options['campaign-id'] &&
    ledgerCampaignId &&
    options['campaign-id'] !== ledgerCampaignId
  ) {
    throw new Error('Monitor campaign-id does not match the workflow ledger');
  }
  const campaignId =
    options['campaign-id'] ??
    ledgerCampaignId ??
    'ACCOUNT';
  const toolArguments = parseJsonOption(options, 'args', {});
  if (
    toolArguments.advertiser_id &&
    toolArguments.advertiser_id !== SG_ADS_BINDING.advertiser_id
  ) {
    throw new Error('Monitor arguments target a non-approved advertiser');
  }
  toolArguments.advertiser_id = SG_ADS_BINDING.advertiser_id;
  const raw = await withTikTokAdsMcp((client) =>
    client.callTool(toolName, toolArguments),
  );
  const payload = decodeMcpPayload(raw);
  const observations = deriveOfficialMonitorObservations({
    toolName,
    payload,
    campaignId,
    businessDate,
  });
  const snapshot = createMonitorSnapshot({
    runId: options['run-id'] ?? crypto.randomUUID(),
    toolName,
    campaignId,
    businessDate,
    rawResponse: raw,
    metrics: observations.metrics,
    dimensions: observations.dimensions,
    gaps: observations.gaps,
    sourceKind: 'official_mcp',
  });
  await repository.recordMonitorSnapshot(snapshot);
  const guardrail = evaluateAdGuardrails(plan, snapshot, {
    expectedCampaignId: ledgerCampaignId,
  });
  return {
    command: 'monitor',
    monitoring_run_id: snapshot.monitoring_run_id,
    tool_name: snapshot.tool_name,
    advertiser_id: snapshot.advertiser_id,
    campaign_id: snapshot.campaign_id,
    business_date: snapshot.business_date,
    currency: snapshot.currency,
    raw_response_sha256: snapshot.raw_response_sha256,
    observed_metrics: snapshot.metrics,
    observed_dimensions: snapshot.dimensions,
    gaps: snapshot.gaps,
    guardrail,
    decision: guardrail.decision,
    reasons: guardrail.reasons,
    external_action: guardrail.external_action,
    external_side_effect: 'read_only',
  };
}

function deterministicMonitorRunId({
  planId,
  campaignId,
  businessDate,
  rawResponse,
}) {
  const digest = sha256Canonical({
    schema_version: 1,
    plan_id: planId,
    campaign_id: campaignId,
    business_date: businessDate,
    tool_name: 'gmv_max_report_get',
    raw_response: rawResponse,
  });
  return `cycle_${digest.slice(0, 32)}`;
}

async function defaultCallOfficialTool(toolName, argumentsValue) {
  return withTikTokAdsMcp((client) =>
    client.callTool(toolName, argumentsValue),
  );
}

async function runMonitorCycle(
  repository,
  options,
  { callOfficialTool, sourceKind },
) {
  const planId = requireOption(options, 'plan');
  const businessDate = requireOption(options, 'business-date');
  parseBusinessDate(businessDate, '--business-date');
  const { plan } = await loadPlan(repository, planId);
  validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('monitor-cycle requires a GMV Max create plan');
  }
  const execution = await repository.getExecutionByPlan(planId);
  const campaignId = execution?.external_campaign_id ?? null;
  if (
    !execution ||
    execution.state !== 'verified' ||
    !campaignId
  ) {
    throw new Error(
      'monitor-cycle requires a verified execution and immutable campaign binding',
    );
  }
  if (options['campaign-id'] && options['campaign-id'] !== campaignId) {
    throw new Error(
      'monitor-cycle campaign-id does not match the workflow ledger',
    );
  }

  const toolName = assertMonitorToolName('gmv_max_report_get');
  const reportPromotionType =
    plan.parameters.shopping_ads_type === 'LIVE' ? 'LIVE' : 'PRODUCT';
  const rawResponse = await callOfficialTool(toolName, {
    advertiser_id: plan.advertiser_id,
    store_ids: [plan.shop_id],
    dimensions: ['campaign_id', 'stat_time_day'],
    metrics: [
      'cost',
      'orders',
      'cost_per_order',
      'gross_revenue',
      'roi',
      'net_cost',
    ],
    start_date: businessDate,
    end_date: businessDate,
    filtering: {
      gmv_max_promotion_types: [reportPromotionType],
    },
    page: 1,
    page_size: 1000,
  });
  const payload = decodeMcpPayload(rawResponse);
  const observations = deriveOfficialMonitorObservations({
    toolName,
    payload,
    campaignId,
    businessDate,
  });
  const monitoringRunId =
    options['run-id'] ??
    deterministicMonitorRunId({
      planId,
      campaignId,
      businessDate,
      rawResponse,
    });
  const snapshot = createMonitorSnapshot({
    runId: monitoringRunId,
    toolName,
    campaignId,
    businessDate,
    rawResponse,
    metrics: observations.metrics,
    dimensions: observations.dimensions,
    gaps: observations.gaps,
    sourceKind,
  });
  await repository.recordMonitorSnapshot(snapshot);

  const daily = await runDailyReport(repository, {
    ...options,
    'created-by':
      options['created-by'] ?? 'tiktok-ads-workflow:monitor-cycle',
  });
  return {
    command: 'monitor-cycle',
    mode: 'single_day_official_report_readback',
    plan_id: planId,
    monitoring_run_id: monitoringRunId,
    source_kind: sourceKind,
    official_tool_call_count: 1,
    tool_name: toolName,
    advertiser_id: snapshot.advertiser_id,
    campaign_id: campaignId,
    business_date: businessDate,
    currency: snapshot.currency,
    raw_response_sha256: snapshot.raw_response_sha256,
    observed_metrics: snapshot.metrics,
    observed_dimensions: snapshot.dimensions,
    gaps: daily.gaps,
    guardrail: daily.guardrail,
    decision: daily.decision,
    reasons: daily.reasons,
    external_action: daily.guardrail.external_action,
    daily_report: {
      report_id: daily.report_id,
      report_sha256: daily.report_sha256,
      official_report: daily.official_report,
      cash_reconciliation: daily.cash_reconciliation,
      observed_metrics: daily.observed_metrics,
      gaps: daily.gaps,
    },
    stop_plan: daily.stop_plan,
    external_side_effect: 'read_only',
    database_side_effect: 'write',
    external_write_performed: false,
  };
}

async function runStopPrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Direct stop execution requires an approved plan. Use stop --prepare, approve the exact plan, then execute --confirm-plan-sha256',
    );
  }
  const campaignId = requireOption(options, 'campaign-id');
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_stop',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: campaignId,
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters: {},
  });
  const saved = await repository.savePlan(plan);
  return {
    command: 'stop',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    target_campaign_id: campaignId,
    cash_cap_minor: plan.cash_cap_minor,
    planned_operation_status: 'DISABLE',
    external_side_effect: false,
  };
}

async function runEnablePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Direct enable execution requires an approved plan. Use enable --prepare, approve the exact plan, then execute --confirm-plan-sha256',
    );
  }
  const campaignId = requireOption(options, 'campaign-id');
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_enable',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: campaignId,
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters: {
      expected_current_budget: optionalNumberOption(
        options,
        'expected-current-budget',
      ),
    },
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'enable',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: campaignId,
    cash_cap_minor: plan.cash_cap_minor,
    planned_operation_status: 'ENABLE',
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runDeletePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Direct delete execution requires an approved plan and is irreversible. Use delete --prepare, approve the exact plan, then execute --confirm-plan-sha256',
    );
  }
  const campaignId = requireOption(options, 'campaign-id');
  const confirmation = requireOption(options, 'confirm-irreversible');
  if (confirmation !== 'DELETE') {
    throw new Error('delete --prepare requires --confirm-irreversible=DELETE');
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_delete',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: campaignId,
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters: { confirmation },
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'delete',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: campaignId,
    cash_cap_minor: plan.cash_cap_minor,
    planned_operation_status: 'DELETE',
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runUpdatePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live updates are executed only by execute --confirm-plan-sha256 after a separate approval; use update --prepare first',
    );
  }
  const parameters = {};
  const budget = optionalNumberOption(options, 'budget');
  const roasBid = optionalNumberOption(options, 'roas-bid');
  const expectedCurrentBudget = optionalNumberOption(
    options,
    'expected-current-budget',
  );
  if (budget !== undefined) {
    parameters.budget = budget;
  }
  if (roasBid !== undefined) {
    parameters.roas_bid = roasBid;
  }
  if (expectedCurrentBudget !== undefined) {
    parameters.expected_current_budget = expectedCurrentBudget;
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_update',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters,
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'update',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runHeatPrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Creative Boost is executed only by execute --confirm-plan-sha256 after a separate approval; use heat --prepare first',
    );
  }
  const budget = optionalNumberOption(options, 'budget');
  const parameters = {
    bid_type: 'CREATIVE_NO_BID',
    product_list: [{ spu_id: requireOption(options, 'spu-id') }],
    item_id: requireOption(options, 'item-id'),
    budget,
    schedule_type: requireOption(options, 'schedule-type'),
  };
  if (options['schedule-end-time'] !== undefined) {
    parameters.schedule_end_time = requireOption(options, 'schedule-end-time');
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_creative_boost_create',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters,
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'heat',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runHeatUpdatePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Creative Boost updates are executed only by execute --confirm-plan-sha256 after a separate approval; use heat-update --prepare first',
    );
  }
  const parameters = { session_id: requireOption(options, 'session-id') };
  const budget = optionalNumberOption(options, 'budget');
  if (budget !== undefined) {
    parameters.budget = budget;
  }
  if (options['schedule-type'] !== undefined) {
    parameters.schedule_type = requireOption(options, 'schedule-type');
  }
  if (options['schedule-end-time'] !== undefined) {
    parameters.schedule_end_time = requireOption(options, 'schedule-end-time');
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_creative_boost_update',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters,
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'heat-update',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runHeatStopPrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Creative Boost stops are executed only by execute --confirm-plan-sha256 after a separate approval; use heat-stop --prepare first',
    );
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_creative_boost_delete',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters: { session_id: requireOption(options, 'session-id') },
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'heat-stop',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runMaxDeliveryPrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Max Delivery is executed only by execute --confirm-plan-sha256 after a separate approval; use max-delivery --prepare first',
    );
  }
  const parameters = {
    bid_type: 'NO_BID',
    product_list: [{ spu_id: requireOption(options, 'spu-id') }],
    budget: optionalNumberOption(options, 'budget'),
  };
  if (options['schedule-type'] !== undefined) {
    parameters.schedule_type = requireOption(options, 'schedule-type');
  }
  if (options['schedule-start-time'] !== undefined) {
    parameters.schedule_start_time = requireOption(
      options,
      'schedule-start-time',
    );
  }
  if (options['schedule-end-time'] !== undefined) {
    parameters.schedule_end_time = requireOption(options, 'schedule-end-time');
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_max_delivery_create',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    planned_days:
      optionalPositiveIntegerOption(options, 'planned-days') ?? 1,
    parameters,
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'max-delivery',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    planned_days: plan.planned_days,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runMaxDeliveryUpdatePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Max Delivery updates are executed only by execute --confirm-plan-sha256 after a separate approval; use max-delivery-update --prepare first',
    );
  }
  const parameters = { session_id: requireOption(options, 'session-id') };
  const budget = optionalNumberOption(options, 'budget');
  if (budget !== undefined) {
    parameters.budget = budget;
  }
  if (options['schedule-type'] !== undefined) {
    parameters.schedule_type = requireOption(options, 'schedule-type');
  }
  if (options['schedule-start-time'] !== undefined) {
    parameters.schedule_start_time = requireOption(
      options,
      'schedule-start-time',
    );
  }
  if (options['schedule-end-time'] !== undefined) {
    parameters.schedule_end_time = requireOption(options, 'schedule-end-time');
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_max_delivery_update',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters,
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'max-delivery-update',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function runMaxDeliveryDeletePrepare(repository, options) {
  if (!options.prepare) {
    throw new Error(
      'Live Max Delivery stops are executed only by execute --confirm-plan-sha256 after a separate approval; use max-delivery-delete --prepare first',
    );
  }
  const plan = createPlanDraft({
    plan_id: options['plan-id'] ?? crypto.randomUUID(),
    created_at: new Date().toISOString(),
    created_by: requireOption(options, 'created-by'),
    operation: 'gmv_max_max_delivery_delete',
    request_id: options['request-id'] ?? generateGmvMaxRequestId(),
    target_campaign_id: requireOption(options, 'campaign-id'),
    cash_cap_minor: requirePositiveIntegerOption(options, 'cash-cap-minor'),
    parameters: { session_id: requireOption(options, 'session-id') },
  });
  const checked = validatePlan(plan);
  const saved = await repository.savePlan(plan);
  return {
    command: 'max-delivery-delete',
    mode: 'prepare_only',
    plan_id: plan.plan_id,
    state: saved.state ?? 'draft',
    plan_sha256: checked.plan_sha256,
    target_campaign_id: plan.target_campaign_id,
    cash_cap_minor: plan.cash_cap_minor,
    parameters: plan.parameters,
    planned_operation_status: plan.expected_operation_status,
    planned_official_tool: checked.invocation.toolName,
    external_side_effect: false,
  };
}

async function officialCampaignReadback({
  plan,
  response,
  callOfficialTool,
}) {
  const campaignId = plan.target_campaign_id ?? findCampaignId(response);
  if (!campaignId) {
    throw new Error(
      'Official write response contains no campaign ID for exact readback',
    );
  }
  const promotionType =
    plan.operation === 'gmv_max_create' &&
    plan.parameters.shopping_ads_type === 'LIVE'
      ? 'LIVE_GMV_MAX'
      : 'PRODUCT_GMV_MAX';
  const raw = await callOfficialTool('gmv_max_campaign_get', {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    filtering: {
      campaign_ids: [campaignId],
      gmv_max_promotion_types: [promotionType],
      campaign_statuses: [
        plan.operation === 'gmv_max_delete' ? 'STATUS_DELETE' : 'STATUS_ALL',
      ],
    },
    page: 1,
    page_size: 100,
  });
  const payload = decodeMcpPayload(raw);
  const campaigns = [...collectCampaignRecords(payload).values()];
  const actual = campaigns.find((item) => item.campaign_id === campaignId);
  if (!actual) {
    throw new Error('Official readback found no matching campaign');
  }
  return actual;
}

async function officialGmvMaxSessions({
  campaignId,
  sessionIds,
  callOfficialTool,
}) {
  if (Array.isArray(sessionIds)) {
    const raw = await callOfficialTool('campaign_gmv_max_session_get', {
      advertiser_id: SG_ADS_BINDING.advertiser_id,
      session_ids: sessionIds,
    });
    const payload = assertOfficialPayloadSuccess(
      decodeMcpPayload(raw),
      'campaign_gmv_max_session_get',
    );
    return collectSessionRecords(payload);
  }
  const raw = await callOfficialTool('campaign_gmv_max_session_list_get', {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    campaign_id: campaignId,
  });
  const payload = assertOfficialPayloadSuccess(
    decodeMcpPayload(raw),
    'campaign_gmv_max_session_list_get',
  );
  return collectSessionRecords(payload);
}

function normalizedSessionRecord(record, plan) {
  return {
    ...record,
    advertiser_id: plan.advertiser_id,
    campaign_id: plan.target_campaign_id,
  };
}

function sessionLooksEnded(record) {
  const status = String(
    record?.status ?? record?.session_status ?? record?.state ?? '',
  ).toUpperCase();
  return ['DELETED', 'ENDED', 'STOPPED', 'CANCELED', 'CANCELLED'].includes(
    status,
  );
}

function parseOfficialUtcTimestamp(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/.exec(
      value,
    );
  if (!match) {
    return null;
  }
  const parts = match.slice(1).map(Number);
  const timestamp = Date.UTC(
    parts[0],
    parts[1] - 1,
    parts[2],
    parts[3],
    parts[4],
    parts[5],
  );
  return Number.isFinite(timestamp) ? timestamp : null;
}

function sessionProductIds(record) {
  const products = Array.isArray(record?.product_list)
    ? record.product_list
    : [];
  return new Set(
    products
      .map((product) => product?.spu_id)
      .filter((value) => typeof value === 'string' && value.trim() !== ''),
  );
}

async function officialSessionReadback({
  plan,
  response,
  callOfficialTool,
}) {
  if (!isSessionOperation(plan.operation)) {
    throw new Error('Official session readback requires a session plan');
  }
  const sessionLabel = isCreativeBoostOperation(plan.operation)
    ? 'Creative Boost'
    : 'Max Delivery';
  const expectedBidType = isCreativeBoostOperation(plan.operation)
    ? 'CREATIVE_NO_BID'
    : 'NO_BID';
  if (
    plan.operation === 'gmv_max_creative_boost_create' ||
    plan.operation === 'gmv_max_max_delivery_create'
  ) {
    const decodedResponse =
      response && typeof response === 'object' ? response : null;
    const expectedFromResponse = findSessionIdIn(decodedResponse);
    let sessions;
    if (expectedFromResponse) {
      sessions = await officialGmvMaxSessions({
        campaignId: plan.target_campaign_id,
        sessionIds: [expectedFromResponse],
        callOfficialTool,
      });
    } else {
      sessions = await officialGmvMaxSessions({
        campaignId: plan.target_campaign_id,
        callOfficialTool,
      });
    }
    let actual = expectedFromResponse
      ? sessions.get(expectedFromResponse)
      : null;
    if (!actual && !expectedFromResponse) {
      const candidates = [...sessions.values()].filter(
        (session) =>
          session.bid_type === expectedBidType &&
          (
            isMaxDeliveryOperation(plan.operation)
              ? sessionProductIds(session).has(
                  plan.parameters.product_list[0].spu_id,
                )
              : session.item_id === plan.parameters.item_id
          ),
      );
      if (candidates.length === 1) {
        actual = candidates[0];
      } else if (candidates.length > 1) {
        throw new Error(
          `Official readback found multiple ${sessionLabel} sessions`,
        );
      }
    }
    if (!actual) {
      throw new Error(
        `Official readback found no matching ${sessionLabel} session`,
      );
    }
    const normalized = normalizedSessionRecord(actual, plan);
    if (expectedFromResponse) {
      normalized.expected_session_id = expectedFromResponse;
    }
    return normalized;
  }

  const sessionId = plan.parameters.session_id;
  if (
    plan.operation === 'gmv_max_creative_boost_update' ||
    plan.operation === 'gmv_max_max_delivery_update'
  ) {
    const sessions = await officialGmvMaxSessions({
      campaignId: plan.target_campaign_id,
      sessionIds: [sessionId],
      callOfficialTool,
    });
    const actual = sessions.get(sessionId);
    if (!actual) {
      throw new Error(
        `Official readback found no matching ${sessionLabel} session`,
      );
    }
    return normalizedSessionRecord(actual, plan);
  }

  const sessions = await officialGmvMaxSessions({
    campaignId: plan.target_campaign_id,
    sessionIds: [sessionId],
    callOfficialTool,
  });
  const actual = sessions.get(sessionId);
  if (!actual || sessionLooksEnded(actual)) {
    return {
      advertiser_id: plan.advertiser_id,
      campaign_id: plan.target_campaign_id,
      session_id: sessionId,
      deleted: true,
    };
  }
  throw new Error(
    `Official readback shows ${sessionLabel} session still active`,
  );
}

async function officialCreativeBoostPreflight({
  plan,
  callOfficialTool,
  now = new Date(),
}) {
  const raw = await callOfficialTool('gmv_max_campaign_get', {
    advertiser_id: SG_ADS_BINDING.advertiser_id,
    filtering: {
      campaign_ids: [plan.target_campaign_id],
      gmv_max_promotion_types: ['PRODUCT_GMV_MAX'],
    },
    page: 1,
    page_size: 100,
  });
  const payload = assertOfficialPayloadSuccess(
    decodeMcpPayload(raw),
    'gmv_max_campaign_get',
  );
  const campaigns = [...collectCampaignRecords(payload).values()];
  const campaign = campaigns.find(
    (item) => item.campaign_id === plan.target_campaign_id,
  );
  if (!campaign) {
    throw new Error(
      'Creative Boost preflight found no PRODUCT GMV Max campaign for this campaign_id',
    );
  }
  if (
    campaign.store_id !== undefined &&
    String(campaign.store_id) !== plan.store_id
  ) {
    throw new Error(
      'Creative Boost preflight campaign store does not match the approved SG shop',
    );
  }
  if (campaign.operation_status !== 'STATUS_DELIVERY_OK') {
    throw new Error(
      `Creative Boost preflight requires an active campaign, got ${campaign.operation_status}`,
    );
  }
  const sessions = await officialGmvMaxSessions({
    campaignId: plan.target_campaign_id,
    callOfficialTool,
  });
  if (
    plan.operation === 'gmv_max_creative_boost_update' ||
    plan.operation === 'gmv_max_creative_boost_delete'
  ) {
    const session = sessions.get(plan.parameters.session_id);
    if (!session) {
      throw new Error(
        'Creative Boost preflight found no matching session for this campaign',
      );
    }
    if (sessionLooksEnded(session)) {
      throw new Error('Creative Boost preflight found an already ended session');
    }
    if (
      session.bid_type !== undefined &&
      session.bid_type !== 'CREATIVE_NO_BID'
    ) {
      throw new Error(
        'Creative Boost preflight target session is not a Creative Boost session',
      );
    }
    return;
  }
  const activeSessions = [...sessions.values()].filter(
    (session) => !sessionLooksEnded(session),
  );
  const creativeBoostSessions = activeSessions.filter(
    (session) => session.bid_type === 'CREATIVE_NO_BID',
  );
  if (creativeBoostSessions.length >= 100) {
    throw new Error(
      'Creative Boost preflight found 100 active Creative Boost sessions under this campaign',
    );
  }
  const targetSpuId = plan.parameters.product_list[0].spu_id;
  const sameProductMaxDelivery = activeSessions.find(
    (session) =>
      session.bid_type !== 'CREATIVE_NO_BID' &&
      sessionProductIds(session).has(targetSpuId),
  );
  if (sameProductMaxDelivery) {
    throw new Error(
      'Creative Boost preflight found an active Max Delivery session for the same product',
    );
  }
  const duplicate = activeSessions.find(
    (session) =>
      session.item_id === plan.parameters.item_id &&
      session.bid_type === 'CREATIVE_NO_BID',
  );
  if (duplicate) {
    throw new Error(
      'Creative Boost preflight found an active session for the same video',
    );
  }
  if (plan.parameters.schedule_type === 'SCHEDULE_START_END') {
    const endTime = parseOfficialUtcTimestamp(
      plan.parameters.schedule_end_time,
    );
    if (endTime === null || endTime <= now.getTime()) {
      throw new Error(
        'Creative Boost preflight requires schedule_end_time later than current UTC time',
      );
    }
    const campaignEndValue =
      campaign.schedule_end_time ??
      campaign.campaign_end_time ??
      campaign.end_time;
    const campaignEnd = parseOfficialUtcTimestamp(campaignEndValue);
    if (campaignEnd !== null && endTime > campaignEnd) {
      throw new Error(
        'Creative Boost preflight schedule_end_time exceeds the campaign end time',
      );
    }
  }
}

async function officialCampaignInfo({
  plan,
  callOfficialTool,
}) {
  const raw = await callOfficialTool('campaign_gmv_max_info_get', {
    advertiser_id: plan.advertiser_id,
    campaign_id: plan.target_campaign_id,
  });
  const payload = assertOfficialPayloadSuccess(
    decodeMcpPayload(raw),
    'campaign_gmv_max_info_get',
  );
  const campaigns = collectCampaignRecords(payload);
  const campaign = campaigns.get(plan.target_campaign_id);
  if (!campaign) {
    throw new Error('Official campaign info found no exact campaign');
  }
  if (
    campaign.advertiser_id !== undefined &&
    campaign.advertiser_id !== plan.advertiser_id
  ) {
    throw new Error('Official campaign info advertiser_id mismatch');
  }
  if (
    campaign.store_id !== undefined &&
    String(campaign.store_id) !== plan.store_id
  ) {
    throw new Error('Official campaign info store_id mismatch');
  }
  return campaign;
}

function moneyEquals(left, right) {
  return (
    typeof left === 'number'
    && Number.isFinite(left)
    && Math.round(left * 100) === Math.round(right * 100)
  );
}

async function officialCampaignLifecyclePreflight({
  plan,
  callOfficialTool,
}) {
  const campaign = await officialCampaignInfo({ plan, callOfficialTool });
  if (campaign.operation_status !== 'STATUS_DISABLE') {
    throw new Error(
      `${plan.operation} preflight requires STATUS_DISABLE, got ${campaign.operation_status}`,
    );
  }
  if (plan.operation === 'gmv_max_enable') {
    if (
      !moneyEquals(
        campaign.budget,
        plan.parameters.expected_current_budget,
      )
    ) {
      throw new Error(
        'GMV Max enable preflight budget does not match expected_current_budget',
      );
    }
    if (
      campaign.auto_budget?.auto_budget_enabled === true
      || campaign.auto_budget_enabled === true
    ) {
      throw new Error(
        'GMV Max enable preflight requires automatic budget disabled',
      );
    }
    if (campaign.promotion_days?.is_enabled === true) {
      throw new Error(
        'GMV Max enable preflight requires promotion days disabled',
      );
    }
  }
}

async function officialCampaignUpdatePreflight({
  plan,
  callOfficialTool,
}) {
  const campaign = await officialCampaignInfo({ plan, callOfficialTool });
  if (campaign.operation_status !== 'STATUS_DELIVERY_OK') {
    throw new Error(
      `GMV Max update preflight requires an active campaign, got ${campaign.operation_status}`,
    );
  }
  if (
    plan.parameters.expected_current_budget !== undefined
    && !moneyEquals(
      campaign.budget,
      plan.parameters.expected_current_budget,
    )
  ) {
    throw new Error(
      'GMV Max update preflight budget does not match expected_current_budget',
    );
  }
  if (
    campaign.auto_budget?.auto_budget_enabled === true
    || campaign.auto_budget_enabled === true
    || campaign.promotion_days?.is_enabled === true
  ) {
    throw new Error(
      'GMV Max update preflight requires automatic budget and promotion days disabled',
    );
  }
}

async function officialMaxDeliveryPreflight({
  plan,
  callOfficialTool,
  now = new Date(),
}) {
  const campaign = await officialCampaignInfo({ plan, callOfficialTool });
  if (campaign.operation_status !== 'STATUS_DELIVERY_OK') {
    throw new Error(
      `Max Delivery preflight requires an active campaign, got ${campaign.operation_status}`,
    );
  }
  if (
    campaign.shopping_ads_type !== undefined &&
    campaign.shopping_ads_type !== 'PRODUCT'
  ) {
    throw new Error('Max Delivery preflight requires PRODUCT GMV Max');
  }
  if (
    campaign.bid_type !== undefined &&
    campaign.bid_type !== 'CUSTOM'
  ) {
    throw new Error(
      `Max Delivery preflight requires bid_type=CUSTOM, got ${campaign.bid_type}`,
    );
  }
  const targetRoiConfirmed =
    campaign.bid_type === 'CUSTOM'
    || (
      campaign.optimization_goal === 'VALUE'
      && campaign.deep_bid_type === 'VO_MIN_ROAS'
      && typeof campaign.roas_bid === 'number'
      && campaign.roas_bid > 0
    );
  if (!targetRoiConfirmed) {
    throw new Error(
      'Max Delivery preflight could not confirm Target ROI Campaign mode',
    );
  }
  const sessions = await officialGmvMaxSessions({
    campaignId: plan.target_campaign_id,
    callOfficialTool,
  });
  const activeSessions = [...sessions.values()].filter(
    (session) => !sessionLooksEnded(session),
  );
  const isCreate =
    plan.operation === 'gmv_max_max_delivery_create';
  if (isCreate) {
    const targetSpuId = plan.parameters.product_list[0].spu_id;
    const sameProduct = activeSessions.find(
      (session) => sessionProductIds(session).has(targetSpuId),
    );
    if (sameProduct) {
      throw new Error(
        'Max Delivery preflight found an active session for the same product',
      );
    }
  } else {
    const session = sessions.get(plan.parameters.session_id);
    if (!session) {
      throw new Error(
        'Max Delivery preflight found no matching session for this campaign',
      );
    }
    if (sessionLooksEnded(session)) {
      throw new Error('Max Delivery preflight found an already ended session');
    }
    if (
      session.bid_type !== undefined &&
      session.bid_type !== 'NO_BID'
    ) {
      throw new Error(
        'Max Delivery preflight target session is not Max Delivery',
      );
    }
    if (plan.operation === 'gmv_max_max_delivery_update') {
      const targetSpuId = plan.parameters.product_list?.[0]?.spu_id;
      if (
        targetSpuId
        && !sessionProductIds(session).has(targetSpuId)
      ) {
        throw new Error(
          'Max Delivery preflight target session product mismatch',
        );
      }
    }
  }
  const requestedEnd = parseOfficialUtcTimestamp(
    plan.parameters.schedule_end_time,
  );
  if (requestedEnd !== null) {
    if (requestedEnd <= now.getTime()) {
      throw new Error(
        'Max Delivery preflight requires schedule_end_time later than current UTC time',
      );
    }
    const campaignEnd = parseOfficialUtcTimestamp(
      campaign.schedule_end_time ??
        campaign.campaign_end_time ??
        campaign.end_time,
    );
    if (campaignEnd !== null && requestedEnd > campaignEnd) {
      throw new Error(
        'Max Delivery preflight schedule_end_time exceeds campaign end time',
      );
    }
  }
}

async function runExecute(repository, options, {
  adminClient,
  callOfficialTool,
  now,
}) {
  const planId = requireOption(options, 'plan');
  const approvalId = requireOption(options, 'approval');
  const confirmation = requireOption(options, 'confirm-plan-sha256');
  const { plan } = await loadPlan(repository, planId);
  const checked = validatePlan(plan);
  if (confirmation !== checked.plan_sha256) {
    throw new Error(
      'Execution confirmation SHA-256 does not match the exact saved plan',
    );
  }
  const approval = await repository.getApproval(approvalId);
  if (!approval) {
    throw new Error(`Approval not found: ${approvalId}`);
  }
  const outcome = await executeApprovedPlan({
    plan,
    approval,
    adminClient,
    repository,
    readback: (readbackInput) =>
      isSessionOperation(plan.operation)
        ? officialSessionReadback({
            ...readbackInput,
            callOfficialTool,
          })
        : officialCampaignReadback({
            ...readbackInput,
            callOfficialTool,
          }),
    prewriteCheck: isCreativeBoostOperation(plan.operation)
      ? (checkInput) =>
          officialCreativeBoostPreflight({
            ...checkInput,
            callOfficialTool,
            now,
          })
      : isMaxDeliveryOperation(plan.operation)
        ? (checkInput) =>
            officialMaxDeliveryPreflight({
              ...checkInput,
              callOfficialTool,
              now,
            })
        : ['gmv_max_enable', 'gmv_max_delete'].includes(plan.operation)
          ? (checkInput) =>
              officialCampaignLifecyclePreflight({
                ...checkInput,
                callOfficialTool,
              })
          : plan.operation === 'gmv_max_update'
            ? (checkInput) =>
                officialCampaignUpdatePreflight({
                  ...checkInput,
                  callOfficialTool,
                })
            : undefined,
    now,
  });
  return {
    command: 'execute',
    plan_id: plan.plan_id,
    operation: plan.operation,
    approval_id: approval.approval_id,
    confirmation_verified: true,
    plan_sha256: checked.plan_sha256,
    invocation_sha256: checked.invocation_sha256,
    allowed_tool: checked.invocation.toolName,
    admin_client_mode: adminClient.mode,
    ...outcome,
  };
}

async function runCashEvidenceImport(repository, options) {
  const inputPath = requireOption(options, 'input');
  const sourceFilePath = requireOption(options, 'source-file');
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const sourceBytes = fs.readFileSync(sourceFilePath);
  const actualSourceHash = crypto
    .createHash('sha256')
    .update(sourceBytes)
    .digest('hex');
  if (
    input?.source_file_sha256 &&
    input.source_file_sha256 !== actualSourceHash
  ) {
    throw new Error(
      'cash evidence source_file_sha256 does not match the supplied source file',
    );
  }
  const evidence = createCashEvidence({
    ...input,
    source_file_sha256: actualSourceHash,
  });
  const saved = await repository.saveCashEvidence(evidence);
  return {
    command: 'cash-evidence',
    mode: 'normalized_import',
    evidence_id: saved.evidence_id,
    evidence_sha256: saved.evidence_sha256,
    source_kind: saved.source_kind,
    source_file_sha256: saved.source_file_sha256,
    campaign_id: saved.campaign_id,
    business_date: saved.business_date,
    currency: saved.currency,
    net_spend_minor: saved.net_spend_minor,
    verified_at: saved.verified_at,
    external_side_effect: 'none',
  };
}

async function runDailyReport(repository, options) {
  const planId = requireOption(options, 'plan');
  const businessDate = requireOption(options, 'business-date');
  const { plan } = await loadPlan(repository, planId);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('daily-report requires a GMV Max create plan');
  }
  const execution = await repository.getExecutionByPlan(planId);
  if (!execution || execution.state !== 'verified') {
    throw new Error(
      'daily-report requires a verified execution and immutable campaign binding',
    );
  }
  const campaignId =
    execution.external_campaign_id ?? plan.target_campaign_id ?? null;
  if (
    !campaignId ||
    (options['campaign-id'] && options['campaign-id'] !== campaignId)
  ) {
    throw new Error('daily-report campaign-id does not match the workflow ledger');
  }
  const [monitorSnapshots, cashEvidence] = await Promise.all([
    repository.listMonitorSnapshotsForDay({
      advertiserId: plan.advertiser_id,
      campaignId,
      businessDate,
    }),
    repository.listCashEvidenceForDay({
      advertiserId: plan.advertiser_id,
      campaignId,
      businessDate,
    }),
  ]);
  const report = createDailyReport({
    plan,
    campaignId,
    businessDate,
    monitorSnapshots,
    cashEvidence,
  });
  const saved = await repository.saveDailyReport(report);
  let stopPlan = null;
  if (report.guardrail.decision === 'stop_required') {
    const draft = createPlanDraft({
      plan_id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      created_by:
        options['created-by'] ?? 'tiktok-ads-workflow:daily-report',
      operation: 'gmv_max_stop',
      request_id: generateGmvMaxRequestId(),
      target_campaign_id: campaignId,
      cash_cap_minor: report.cash_cap_minor,
      parameters: {},
    });
    const prepared = await repository.createStopPlanForReport(
      report.report_id,
      draft,
    );
    stopPlan = {
      created: prepared.created,
      plan_id: prepared.plan.plan_id,
      state: prepared.plan.state ?? 'draft',
      operation: prepared.plan.operation,
      target_campaign_id: prepared.plan.target_campaign_id,
      cash_cap_minor: prepared.plan.cash_cap_minor,
      planned_operation_status: prepared.plan.expected_operation_status,
      external_side_effect: 'none',
    };
  }
  return {
    command: 'daily-report',
    report_id: saved.report_id,
    report_sha256: saved.report_sha256,
    plan_id: report.plan_id,
    campaign_id: report.campaign_id,
    business_date: report.business_date,
    cash_cap_minor: report.cash_cap_minor,
    official_report: report.official_report,
    cash_reconciliation: report.cash_reconciliation,
    observed_metrics: report.metrics,
    gaps: report.gaps,
    guardrail: report.guardrail,
    decision: report.guardrail.decision,
    reasons: report.guardrail.reasons,
    stop_plan: stopPlan,
    external_side_effect: 'database_only',
  };
}

async function runWeeklyReport(repository, options) {
  const planId = requireOption(options, 'plan');
  const periodEnd = requireOption(options, 'period-end');
  const periodStart = shiftBusinessDate(periodEnd, -6, '--period-end');
  const { plan } = await loadPlan(repository, planId);
  validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('weekly-report requires a GMV Max create plan');
  }
  const execution = await repository.getExecutionByPlan(planId);
  if (!execution || execution.state !== 'verified') {
    throw new Error(
      'weekly-report requires a verified execution and immutable campaign binding',
    );
  }
  const campaignId = execution.external_campaign_id ?? plan.target_campaign_id;
  if (!campaignId) {
    throw new Error('weekly-report requires an exact verified campaign binding');
  }
  if (options['campaign-id'] && options['campaign-id'] !== campaignId) {
    throw new Error(
      'weekly-report campaign-id does not match the workflow ledger',
    );
  }
  const dailyReports = await repository.listDailyReportsForRange({
    planId,
    campaignId,
    startDate: periodStart,
    endDate: periodEnd,
  });
  const report = createWeeklyReport({
    plan,
    campaignId,
    periodEnd,
    dailyReports,
  });
  const saved = await repository.saveWeeklyReport(report);
  return {
    command: 'weekly-report',
    weekly_report_id: saved.weekly_report_id,
    weekly_report_sha256: saved.weekly_report_sha256,
    plan_id: saved.plan_id,
    campaign_id: saved.campaign_id,
    period_start: saved.period_start,
    period_end: saved.period_end,
    coverage: report.coverage,
    official_metrics: report.official_metrics,
    cash_reconciliation: report.cash_reconciliation,
    guardrail: report.guardrail,
    gaps: report.gaps,
    decision: report.guardrail.decision,
    external_side_effect: 'database_only',
  };
}

async function runControlRequest(repository, options) {
  const planId = requireOption(options, 'plan');
  const campaignId = requireOption(options, 'campaign-id');
  const weeklyReportId = requireOption(options, 'weekly-report');
  const { plan } = await loadPlan(repository, planId);
  validatePlan(plan);
  if (plan.operation !== 'gmv_max_create') {
    throw new Error('control-request requires a GMV Max create plan');
  }
  const execution = await repository.getExecutionByPlan(planId);
  if (
    !execution ||
    execution.state !== 'verified' ||
    execution.external_campaign_id !== campaignId
  ) {
    throw new Error(
      'control-request requires the verified execution and exact campaign binding',
    );
  }
  const weekly = await repository.getWeeklyReport(weeklyReportId);
  if (!weekly?.report) {
    throw new Error(`Weekly report not found: ${weeklyReportId}`);
  }
  const request = createControlRequest({
    plan,
    campaignId,
    weeklyReport: weekly.report,
    action: requireOption(options, 'action'),
    parameters: parseJsonOption(options, 'parameters', {}),
    rationale: requireOption(options, 'rationale'),
    requestedBy: requireOption(options, 'requested-by'),
    requestedAt: options['requested-at'] ?? new Date().toISOString(),
  });
  const saved = await repository.saveControlRequest(request);
  return {
    command: 'control-request',
    control_request_id: saved.control_request_id,
    control_request_sha256: saved.control_request_sha256,
    plan_id: saved.plan_id,
    campaign_id: saved.campaign_id,
    weekly_report_id: saved.weekly_report_id,
    action: saved.action,
    policy_evaluation: saved.request.policy_evaluation,
    approval_is_write_authorization: false,
    external_side_effect: 'database_only',
  };
}

async function runControlReview(repository, options) {
  const requestId = requireOption(options, 'request');
  const decision = requireOption(options, 'decision');
  const requestedReview = {
    decision,
    reviewedBy: requireOption(options, 'reviewed-by'),
    note: requireOption(options, 'note'),
    reviewedAt: options['reviewed-at'] ?? new Date().toISOString(),
  };
  const requestRecord = await repository.getControlRequest(requestId);
  if (!requestRecord) {
    throw new Error(`Control request not found: ${requestId}`);
  }
  const existing = await repository.getControlReviewForRequest(requestId);
  let savedReview;
  let repeated = false;
  if (existing) {
    if (existing.decision !== decision) {
      throw new Error(
        'control request already has an immutable review with a different decision',
      );
    }
    savedReview = existing.review;
    repeated = true;
  } else {
    const review = createControlReview(requestRecord.request, {
      review_id: options['review-id'] ?? crypto.randomUUID(),
      reviewed_by: requestedReview.reviewedBy,
      reviewed_at: requestedReview.reviewedAt,
      decision: requestedReview.decision,
      note: requestedReview.note,
    });
    savedReview = await repository.saveControlReview(review);
  }

  let stopPlan = null;
  let updatePlan = null;
  if (savedReview.decision === 'approve') {
    const current = await repository.getControlRequest(requestId);
    if (savedReview.action === 'prepare_stop') {
      let prepared;
      if (current.materialized_stop_plan_id) {
        const existingPlan = await repository.getStoredPlan(
          current.materialized_stop_plan_id,
        );
        if (!existingPlan) {
          throw new Error(
            `Materialized stop plan not found: ${current.materialized_stop_plan_id}`,
          );
        }
        prepared = { created: false, plan: existingPlan };
      } else {
        const draft = createPlanDraft({
          plan_id: options['stop-plan-id'] ?? crypto.randomUUID(),
          created_at:
            options['materialized-at'] ??
            options['reviewed-at'] ??
            new Date().toISOString(),
          created_by: 'tiktok-ads-workflow:control-review',
          operation: 'gmv_max_stop',
          request_id: options['stop-request-id'] ?? generateGmvMaxRequestId(),
          target_campaign_id: requestRecord.campaign_id,
          cash_cap_minor: requestRecord.request.cash_cap_minor,
          parameters: {},
        });
        prepared = await repository.createStopPlanForControlRequest(
          requestId,
          draft,
        );
      }
      stopPlan = {
        created: prepared.created,
        plan_id: prepared.plan.plan_id,
        state: prepared.plan.state ?? 'draft',
        operation: prepared.plan.operation,
        target_campaign_id: prepared.plan.target_campaign_id,
        cash_cap_minor: prepared.plan.cash_cap_minor,
        planned_operation_status: prepared.plan.expected_operation_status,
        external_side_effect: 'none',
      };
    } else if (
      [
        'decrease_budget',
        'increase_budget',
        'set_target_roas',
      ].includes(savedReview.action)
    ) {
      let prepared;
      if (current.materialized_stop_plan_id) {
        const existingPlan = await repository.getStoredPlan(
          current.materialized_stop_plan_id,
        );
        if (!existingPlan) {
          throw new Error(
            `Materialized update plan not found: ${current.materialized_stop_plan_id}`,
          );
        }
        prepared = { created: false, plan: existingPlan };
      } else {
        const sourcePlan = await repository.getPlan(
          requestRecord.request.plan_id,
        );
        const parameters =
          savedReview.action === 'set_target_roas'
            ? {
                roas_bid: requestRecord.request.parameters.roas_bid,
              }
            : {
                budget:
                  requestRecord.request.parameters.daily_budget_minor / 100,
                expected_current_budget:
                  sourcePlan.parameters.budget,
              };
        const draft = createPlanDraft({
          plan_id: options['update-plan-id'] ?? crypto.randomUUID(),
          created_at:
            options['materialized-at'] ??
            options['reviewed-at'] ??
            new Date().toISOString(),
          created_by: 'tiktok-ads-workflow:control-review',
          operation: 'gmv_max_update',
          request_id:
            options['update-request-id'] ?? generateGmvMaxRequestId(),
          target_campaign_id: requestRecord.campaign_id,
          cash_cap_minor: requestRecord.request.cash_cap_minor,
          parameters,
        });
        prepared = await repository.createStopPlanForControlRequest(
          requestId,
          draft,
        );
      }
      updatePlan = {
        created: prepared.created,
        plan_id: prepared.plan.plan_id,
        state: prepared.plan.state ?? 'draft',
        operation: prepared.plan.operation,
        target_campaign_id: prepared.plan.target_campaign_id,
        cash_cap_minor: prepared.plan.cash_cap_minor,
        parameters: prepared.plan.parameters,
        planned_operation_status: prepared.plan.expected_operation_status,
        external_side_effect: 'none',
      };
    }
  }
  return {
    command: 'control-review',
    review_id: savedReview.review_id,
    review_sha256: savedReview.review_sha256,
    control_request_id: savedReview.control_request_id,
    action: savedReview.action,
    decision: savedReview.decision,
    idempotent_replay: repeated,
    approval_is_write_authorization: false,
    stop_plan: stopPlan,
    update_plan: updatePlan,
    external_side_effect: 'none',
  };
}

function previewBlocker(state) {
  if (state === 'draft') return 'approval_not_recorded';
  if (state === 'approved') return 'explicit_execution_confirmation_required';
  if (['dispatching', 'dispatched', 'readback_pending'].includes(state)) {
    return 'execution_requires_reconciliation';
  }
  if (state === 'verified') return 'already_verified';
  if (state === 'failed') return 'execution_failed_requires_review';
  if (state === 'stopped') return 'already_stopped';
  return 'execution_unknown_requires_reconciliation';
}

async function runPreview(repository, options) {
  const planId = requireOption(options, 'plan');
  const { stored, plan } = await loadPlan(repository, planId);
  const checked = validatePlan(plan);
  const execution = await repository.getExecutionByPlan(planId);
  const state = execution?.state ?? stored.state ?? 'unknown';
  return {
    command: 'preview',
    plan_id: plan.plan_id,
    operation: plan.operation,
    current_plan_state: stored.state,
    execution_state: execution?.state ?? null,
    planned_official_tool: checked.invocation.toolName,
    planned_operation_status:
      plan.operation === 'gmv_max_stop'
        ? checked.invocation.parameters.operation_status
        : plan.expected_operation_status,
    blocked_by: previewBlocker(state),
    campaign_id:
      execution?.external_campaign_id ?? plan.target_campaign_id ?? null,
    executed: false,
    external_side_effect: 'none',
  };
}

export async function runTikTokAdsWorkflowCli(
  argv = process.argv.slice(2),
  {
    repository: providedRepository,
    callOfficialTool: providedOfficialToolCaller,
    monitorSourceKind: providedMonitorSourceKind,
    adminClient: providedAdminClient,
    now = new Date(),
  } = {},
) {
  const { command, options } = parseOptions(argv);
  const callOfficialTool =
    providedOfficialToolCaller ?? defaultCallOfficialTool;
  const monitorSourceKind =
    providedMonitorSourceKind ??
    (providedOfficialToolCaller ? 'test' : 'official_mcp');
  const adminClient =
    providedAdminClient ?? createOfficialTikTokAdsAdminClient();
  const repository = providedRepository ?? new PostgresAdsWorkflowRepository();
  if (command === 'plan') {
    return runPlan(repository, options);
  }
  if (command === 'preflight') {
    return runPreflight(repository, options);
  }
  if (command === 'approve') {
    return runApprove(repository, options);
  }
  if (command === 'execute') {
    return runExecute(repository, options, {
      adminClient,
      callOfficialTool,
      now,
    });
  }
  if (command === 'status') {
    return runStatus(repository, options);
  }
  if (command === 'readback') {
    return runReadback(repository, options, { callOfficialTool });
  }
  if (command === 'monitor') {
    return runMonitor(repository, options);
  }
  if (command === 'monitor-cycle') {
    return runMonitorCycle(repository, options, {
      callOfficialTool,
      sourceKind: monitorSourceKind,
    });
  }
  if (command === 'cash-evidence') {
    return runCashEvidenceImport(repository, options);
  }
  if (command === 'daily-report') {
    return runDailyReport(repository, options);
  }
  if (command === 'weekly-report') {
    return runWeeklyReport(repository, options);
  }
  if (command === 'control-request') {
    return runControlRequest(repository, options);
  }
  if (command === 'control-review') {
    return runControlReview(repository, options);
  }
  if (command === 'preview') {
    return runPreview(repository, options);
  }
  if (command === 'stop') {
    return runStopPrepare(repository, options);
  }
  if (command === 'enable') {
    return runEnablePrepare(repository, options);
  }
  if (command === 'delete') {
    return runDeletePrepare(repository, options);
  }
  if (command === 'update') {
    return runUpdatePrepare(repository, options);
  }
  if (command === 'heat') {
    return runHeatPrepare(repository, options);
  }
  if (command === 'heat-update') {
    return runHeatUpdatePrepare(repository, options);
  }
  if (command === 'heat-stop') {
    return runHeatStopPrepare(repository, options);
  }
  if (command === 'max-delivery') {
    return runMaxDeliveryPrepare(repository, options);
  }
  if (command === 'max-delivery-update') {
    return runMaxDeliveryUpdatePrepare(repository, options);
  }
  if (command === 'max-delivery-delete') {
    return runMaxDeliveryDeletePrepare(repository, options);
  }
  throw new Error(`Unknown workflow command: ${command}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await runTikTokAdsWorkflowCli();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
