import { sha256Json } from '../lib/domain-crypto.mjs';

const POLICY_ID = /^[a-z][a-z0-9_.-]{2,119}$/;
const ACTION_CODE = /^[a-z][a-z0-9_.-]{2,119}$/;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function assertPolicy(policy) {
  if (typeof policy.id !== 'string' || !POLICY_ID.test(policy.id)) {
    throw new Error('Intelligence policy id invalid');
  }
  if (!Number.isSafeInteger(policy.version) || policy.version < 1) {
    throw new Error(`Intelligence policy ${policy.id} version invalid`);
  }
  if (!Array.isArray(policy.allowedActions) || policy.allowedActions.length === 0) {
    throw new Error(`Intelligence policy ${policy.id} allowedActions invalid`);
  }
  for (const action of policy.allowedActions) {
    if (typeof action !== 'string' || !ACTION_CODE.test(action)) {
      throw new Error(`Intelligence policy ${policy.id} action invalid`);
    }
  }
  if (typeof policy.externalWrite !== 'boolean') {
    throw new Error(`Intelligence policy ${policy.id} externalWrite invalid`);
  }
  if (!Number.isSafeInteger(policy.maximumExternalAttempts) || policy.maximumExternalAttempts < 0) {
    throw new Error(`Intelligence policy ${policy.id} maximumExternalAttempts invalid`);
  }
  if (
    policy.externalWrite === true
    && (
      policy.mode !== 'human_approved'
      || policy.requiresExactApproval !== true
      || policy.maximumExternalAttempts !== 1
      || policy.requiresOfficialReadback !== true
    )
  ) {
    throw new Error(`Intelligence policy ${policy.id} unsafe external write`);
  }
  if (
    policy.externalWrite === false
    && (
      policy.maximumExternalAttempts !== 0
      || policy.allowedActions.some((action) =>
        action.startsWith('external.')
        || action.startsWith('tiktok.')
        || action.startsWith('wms.')
        || action === 'tool_factory.single_send')
    )
  ) {
    throw new Error(`Intelligence policy ${policy.id} internal boundary invalid`);
  }
  return policy;
}

const policies = [
  {
    id: 'signal.business-routing.v1',
    version: 1,
    mode: 'deterministic_internal',
    trigger: 'business_signal_received',
    allowedActions: ['business_card.create', 'business_signal.terminate'],
    externalWrite: false,
    maximumExternalAttempts: 0,
    requiresExactApproval: false,
    requiresOfficialReadback: false,
    humanRole: 'review_business_card',
  },
  {
    id: 'operations.read-only-recovery.v1',
    version: 1,
    mode: 'bounded_read_only',
    trigger: 'operations_case_open',
    allowedActions: ['operations_case.verify', 'operations_case.escalate'],
    externalWrite: false,
    maximumExternalAttempts: 0,
    requiresExactApproval: false,
    requiresOfficialReadback: false,
    humanRole: 'resolve_escalation',
  },
  {
    id: 'knowledge.review.v1',
    version: 1,
    mode: 'proposal_only',
    trigger: 'knowledge_review_due_or_invalid',
    allowedActions: ['knowledge_review.propose', 'knowledge_review.record_evidence'],
    externalWrite: false,
    maximumExternalAttempts: 0,
    requiresExactApproval: false,
    requiresOfficialReadback: false,
    humanRole: 'approve_or_reject_content_change',
  },
  {
    id: 'control-plane.health.v1',
    version: 1,
    mode: 'read_only',
    trigger: 'control_plane_tick',
    allowedActions: ['control_plane.snapshot', 'worker_run.record'],
    externalWrite: false,
    maximumExternalAttempts: 0,
    requiresExactApproval: false,
    requiresOfficialReadback: false,
    humanRole: 'review_degraded_health',
  },
  {
    id: 'external-write.controlled.v1',
    version: 1,
    mode: 'human_approved',
    trigger: 'approved_business_card',
    allowedActions: ['tool_factory.single_send', 'tool_factory.official_readback'],
    externalWrite: true,
    maximumExternalAttempts: 1,
    requiresExactApproval: true,
    requiresOfficialReadback: true,
    humanRole: 'approve_exact_plan_sha256',
  },
].map(assertPolicy);

const uniqueIds = new Set(policies.map((policy) => `${policy.id}:${policy.version}`));
if (uniqueIds.size !== policies.length) {
  throw new Error('Intelligence policy ids must be unique');
}

export const INTELLIGENCE_POLICY_CATALOG = deepFreeze({
  schemaVersion: 'intelligence-policy-catalog.v1',
  catalogVersion: '2026-12-28.1',
  policies,
});

export const INTELLIGENCE_POLICY_CATALOG_SHA256 = sha256Json(
  INTELLIGENCE_POLICY_CATALOG,
);

export function validatePolicyCatalog(catalog = INTELLIGENCE_POLICY_CATALOG) {
  if (
    catalog === null
    || typeof catalog !== 'object'
    || catalog.schemaVersion !== 'intelligence-policy-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(catalog.catalogVersion)
    || !Array.isArray(catalog.policies)
    || catalog.policies.length === 0
  ) {
    throw new Error('Intelligence policy catalog invalid');
  }
  const seen = new Set();
  for (const policy of catalog.policies) {
    assertPolicy(policy);
    const key = `${policy.id}:${policy.version}`;
    if (seen.has(key)) {
      throw new Error(`Intelligence policy duplicate: ${key}`);
    }
    seen.add(key);
  }
  return catalog;
}

export function policyByTrigger(trigger) {
  const matches = INTELLIGENCE_POLICY_CATALOG.policies.filter(
    (policy) => policy.trigger === trigger,
  );
  if (matches.length !== 1) {
    throw new Error('Intelligence policy trigger must resolve exactly one policy');
  }
  return matches[0];
}
