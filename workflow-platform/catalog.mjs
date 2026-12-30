import crypto from 'node:crypto';

export const WORKFLOW_REQUEST_SCHEMA_VERSION = 'workflow-request.v1';
export const WORKFLOW_NODE_CATALOG_VERSION = 'workflow-node-catalog.v1';

const CODE = /^[a-z][a-z0-9_.-]{2,119}$/;
const SOURCE_KINDS = new Set(['excel', 'feishu_bitable', 'internal_command']);
const RISK_KINDS = new Set(['internal', 'routine', 'key_node', 'exception']);
const APPROVAL_POLICIES = new Set(['none', 'one_active_member']);
const FORBIDDEN_KEY =
  /^(?:access[\s_-]?token|refresh[\s_-]?token|token|app[\s_-]?secret|customer[\s_-]?secret|api[\s_-]?key|secret|password|cookie|authorization|credential|credentials)$/i;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (plainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Json(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

export function assertNoCredentialFields(value, location = 'payload') {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoCredentialFields(child, `${location}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Workflow credential field forbidden: ${location}.${key}`);
    }
    assertNoCredentialFields(child, `${location}.${key}`);
  }
}

const NODES = [
  ['internal.daily-brief.read', 'internal', 'none'],
  ['internal.analysis.read', 'internal', 'none'],
  ['internal.diagnosis.read', 'internal', 'none'],
  ['internal.export.local', 'internal', 'none'],
  ['internal.tool.run', 'internal', 'none'],
  ['listing.table.normalize', 'routine', 'none'],
  ['listing.image.prepare', 'routine', 'none'],
  ['listing.image.upload', 'routine', 'none'],
  ['listing.product.draft.create', 'routine', 'none'],
  ['listing.product.attributes.set', 'routine', 'none'],
  ['listing.product.price.set', 'routine', 'none'],
  ['listing.product.inventory.set', 'routine', 'none'],
  ['listing.optimization.diagnose', 'routine', 'none'],
  ['listing.optimization.candidates.generate', 'routine', 'none'],
  ['listing.optimization.publish', 'key_node', 'one_active_member'],
  ['tap.campaign.preview', 'routine', 'none'],
  ['tap.link.generate', 'routine', 'none'],
  ['tap.result.writeback', 'routine', 'none'],
  ['listing.product.submit', 'key_node', 'one_active_member'],
  ['listing.product.activate', 'key_node', 'one_active_member'],
  ['listing.product.deactivate', 'key_node', 'one_active_member'],
  ['listing.product.delete', 'key_node', 'one_active_member'],
  ['listing.batch.override', 'key_node', 'one_active_member'],
  ['tap.rate.override', 'key_node', 'one_active_member'],
  ['listing.exception.remediate', 'exception', 'one_active_member'],
  ['tap.exception.remediate', 'exception', 'one_active_member'],
  ['internal.exception.remediate', 'exception', 'one_active_member'],
].map(([nodeCode, riskKind, approvalPolicy]) => ({
  nodeCode,
  riskKind,
  approvalPolicy,
}));

const nodeMap = Object.fromEntries(NODES.map((node) => [node.nodeCode, node]));

export const WORKFLOW_NODE_CATALOG = deepFreeze({
  schema_version: WORKFLOW_NODE_CATALOG_VERSION,
  nodes: nodeMap,
});

export function getWorkflowNode(nodeCode) {
  if (typeof nodeCode !== 'string' || !CODE.test(nodeCode)) {
    throw new Error('Workflow node code invalid');
  }
  const node = WORKFLOW_NODE_CATALOG.nodes[nodeCode];
  if (!node) throw new Error(`Workflow node not registered: ${nodeCode}`);
  return node;
}

export function validateWorkflowRequest(input) {
  const errors = [];
  if (!plainObject(input)) return ['request must be an object'];
  if (input.schema_version !== WORKFLOW_REQUEST_SCHEMA_VERSION) {
    errors.push('schema_version invalid');
  }
  if (
    typeof input.workflow_code !== 'string'
    || !CODE.test(input.workflow_code)
  ) {
    errors.push('workflow_code invalid');
  }
  let node = null;
  try {
    node = getWorkflowNode(input.node_code);
  } catch (error) {
    errors.push(error.message);
  }
  if (
    !plainObject(input.source)
    || !SOURCE_KINDS.has(input.source.kind)
    || typeof input.source.source_ref !== 'string'
    || !input.source.source_ref
    || input.source.source_ref.length > 300
    || typeof input.source.row_sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(input.source.row_sha256)
    || typeof input.source.mapping_version !== 'string'
    || !input.source.mapping_version
  ) {
    errors.push('source identity invalid');
  }
  if (
    typeof input.rule_version !== 'string'
    || !input.rule_version
    || input.rule_version.length > 120
  ) {
    errors.push('rule_version invalid');
  }
  if (
    input.shop_code !== null
    && input.shop_code !== undefined
    && (
      typeof input.shop_code !== 'string'
      || !/^[A-Z0-9_-]{3,64}$/.test(input.shop_code)
    )
  ) {
    errors.push('shop_code invalid');
  }
  if (
    node
    && (
      node.nodeCode.startsWith('listing.')
      || node.nodeCode.startsWith('tap.')
    )
    && (
      typeof input.shop_code !== 'string'
      || !/^[A-Z0-9_-]{3,64}$/.test(input.shop_code)
    )
  ) {
    errors.push('shop_code required for store workflow node');
  }
  if (!plainObject(input.payload)) errors.push('payload must be an object');
  if (typeof input.idempotency_key !== 'string'
      || !/^[0-9a-f]{64}$/.test(input.idempotency_key)) {
    errors.push('idempotency_key invalid');
  }
  if (
    node
    && input.risk_kind !== node.riskKind
  ) {
    errors.push('risk_kind does not match catalog');
  }
  if (
    node
    && input.approval_policy !== node.approvalPolicy
  ) {
    errors.push('approval_policy does not match catalog');
  }
  if (
    !RISK_KINDS.has(node?.riskKind)
    || !APPROVAL_POLICIES.has(node?.approvalPolicy)
  ) {
    errors.push('catalog policy invalid');
  }
  try {
    assertNoCredentialFields(input.payload);
  } catch (error) {
    errors.push(error.message);
  }
  return errors;
}

export function normalizeWorkflowRequest(input) {
  const node = getWorkflowNode(input.node_code);
  const request = {
    schema_version: WORKFLOW_REQUEST_SCHEMA_VERSION,
    workflow_code: input.workflow_code,
    node_code: node.nodeCode,
    risk_kind: node.riskKind,
    approval_policy: node.approvalPolicy,
    source: {
      kind: input.source.kind,
      source_ref: input.source.source_ref,
      row_sha256: input.source.row_sha256,
      mapping_version: input.source.mapping_version,
    },
    rule_version: input.rule_version,
    shop_code: input.shop_code ?? null,
    payload: input.payload,
    idempotency_key: input.idempotency_key
      ?? sha256Json({
        workflow_code: input.workflow_code,
        node_code: node.nodeCode,
        source: input.source,
        rule_version: input.rule_version,
        shop_code: input.shop_code ?? null,
        payload: input.payload,
      }),
  };
  const errors = validateWorkflowRequest(request);
  if (errors.length > 0) {
    throw new Error(`Workflow request invalid: ${errors.join('; ')}`);
  }
  return deepFreeze({
    ...request,
    payload_sha256: sha256Json(request.payload),
  });
}
