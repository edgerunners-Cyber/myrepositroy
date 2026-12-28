const CATEGORIES = new Set([
  'mapping_blocked',
  'outcome_unknown',
  'readback_failed',
  'dispatch_error',
  'result_delivery_failed',
  'collection_anomaly',
]);

const POLICIES = Object.freeze({
  mapping_blocked: Object.freeze({
    policyCode: 'mapping.read_only.verify',
    severity: 'warning',
    automatic: true,
    actionCode: 'verify_mapping_projection',
  }),
  outcome_unknown: Object.freeze({
    policyCode: 'external_write.unknown.human_safety',
    severity: 'critical',
    automatic: false,
    actionCode: 'open_human_safety_review',
  }),
  readback_failed: Object.freeze({
    policyCode: 'external_write.readback.verify',
    severity: 'error',
    automatic: false,
    actionCode: 'verify_official_readback',
  }),
  dispatch_error: Object.freeze({
    policyCode: 'worker.dispatch.read_only.recover',
    severity: 'error',
    automatic: true,
    actionCode: 'verify_dispatch_state',
  }),
  result_delivery_failed: Object.freeze({
    policyCode: 'result.delivery.requeue',
    severity: 'warning',
    automatic: true,
    actionCode: 'redeliver_idempotent_result',
  }),
  collection_anomaly: Object.freeze({
    policyCode: 'collection.read_only.recheck',
    severity: 'warning',
    automatic: true,
    actionCode: 'verify_collection_projection',
  }),
});

export const READ_ONLY_RECHECK_CATEGORIES = Object.freeze([
  'mapping_blocked',
  'dispatch_error',
  'result_delivery_failed',
  'collection_anomaly',
]);

export const READ_ONLY_RECHECK_POLICY_CODES = Object.freeze(
  READ_ONLY_RECHECK_CATEGORIES.map((category) => POLICIES[category].policyCode),
);

export function operationPolicy(category) {
  if (!CATEGORIES.has(category) || !POLICIES[category]) {
    throw new Error('Operations signal category invalid');
  }
  return POLICIES[category];
}

export function classifyFailureCode(value) {
  const code = String(value ?? '').toUpperCase();
  if (code.includes('MAPPING')) return 'mapping_blocked';
  if (code.includes('OUTCOME_UNKNOWN') || code.includes('INTERRUPTED')) {
    return 'outcome_unknown';
  }
  if (code.includes('READBACK')) return 'readback_failed';
  if (code.includes('DELIVER')) return 'result_delivery_failed';
  if (
    code.includes('COLLECTION')
    || code.includes('INGEST')
    || code.includes('SYNC')
  ) {
    return 'collection_anomaly';
  }
  return 'dispatch_error';
}
