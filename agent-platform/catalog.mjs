import { sha256Json } from '../lib/domain-crypto.mjs';
import { MODULE_SUPERVISORS } from './module-supervision.mjs';

const CATALOG_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const AGENT_ID =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ACTION = /^[a-z][a-z0-9_.-]{2,79}$/;
const FORBIDDEN_KEY =
  /^(?:token|accessToken|refreshToken|apiKey|secret|password|cookie|authorization|credential|credentials)$/i;

export const PROPOSAL_TYPES = Object.freeze([
  'data_quality_finding',
  'collection_anomaly',
  'daily_report',
  'maintenance_recommendation',
  'business_signal',
  'business_card_draft',
  'approval_material',
  'knowledge_review',
  'knowledge_update_proposal',
  'incident_case_draft',
  'recovery_recommendation',
  'escalation_summary',
]);

export const FORBIDDEN_AGENT_ACTIONS = Object.freeze([
  'approve_request',
  'dispatch_external_action',
  'execute_registered_tool',
  'write_external_platform',
  'read_credentials',
]);

function moduleCapabilityDefinitions() {
  return Object.fromEntries(
    MODULE_SUPERVISORS.map((supervisor) => [
      supervisor.capability,
      Object.freeze({
        handlerRef: supervisor.handlerRef,
        inputSchema: 'module-supervision-input.v1',
        outputSchema: 'agent-capability-result.v1',
        maximumAttempts: 1,
        externalWrites: 0,
      }),
    ]),
  );
}

export const CAPABILITY_DEFINITIONS = Object.freeze({
  'data.control_plane.health.snapshot': Object.freeze({
    handlerRef: 'health.snapshot',
    inputSchema: 'empty-object-v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'data.source_catalog.snapshot': Object.freeze({
    handlerRef: 'source.snapshot',
    inputSchema: 'empty-object-v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'data.schedule_catalog.snapshot': Object.freeze({
    handlerRef: 'scheduling.snapshot',
    inputSchema: 'empty-object-v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'workflow.listing.plan': Object.freeze({
    handlerRef: 'run_external_workflow:listing.plan',
    inputSchema: 'external-workflow-plan-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'workflow.tap.plan': Object.freeze({
    handlerRef: 'run_external_workflow:tap.plan',
    inputSchema: 'external-workflow-plan-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'workflow.listing.payload': Object.freeze({
    handlerRef: 'run_external_workflow:listing.payload',
    inputSchema: 'external-workflow-plan-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'optimization.evidence.batch.read': Object.freeze({
    handlerRef: 'product_optimization_evidence_batch.read',
    inputSchema: 'optimization-evidence-batch-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'optimization.proposals.batch.build': Object.freeze({
    handlerRef: 'product_optimization_proposal_batch.build',
    inputSchema: 'optimization-proposal-batch-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'optimization.reviews.reconcile': Object.freeze({
    handlerRef: 'optimization_review_worker.run_once',
    inputSchema: 'optimization-review-reconcile-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'orchestration.cycle.supervise': Object.freeze({
    handlerRef: 'orchestration.supervise',
    inputSchema: 'orchestration-cycle-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  'maintenance.exception.repair': Object.freeze({
    handlerRef: 'maintenance.exception.repair',
    inputSchema: 'maintenance-repair-input.v1',
    outputSchema: 'agent-capability-result.v1',
    maximumAttempts: 1,
    externalWrites: 0,
  }),
  ...moduleCapabilityDefinitions(),
});

const CAPABILITY_DESCRIPTOR_MAP = new Map(
  Object.entries(CAPABILITY_DEFINITIONS),
);

const PROPOSAL_TYPE_SET = new Set(PROPOSAL_TYPES);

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

function assertNoCredentialFields(value, path = 'agentCatalog') {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoCredentialFields(child, `${path}[${index}]`);
    });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Agent catalog credential field forbidden: ${path}.${key}`);
    }
    assertNoCredentialFields(child, `${path}.${key}`);
  }
}

function uniqueStrings(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every((item) => typeof item === 'string' && item.length > 0)
    && new Set(value).size === value.length;
}

function profile({
  agentId,
  role,
  allowedTaskKinds,
  proposalTypes,
  targetDomains,
}) {
  return {
    agentId,
    version: '2026-12-31.4',
    role,
    status: 'active',
    scope: {
      region: 'SG',
      shopIds: ['8647084055408379024'],
    },
    allowedTaskKinds,
    proposalTypes,
    targetDomains,
    forbiddenActions: [...FORBIDDEN_AGENT_ACTIONS],
    outputSchema: 'agent-proposal-envelope.v1',
    requiresInputManifest: true,
    requiresContextVersions: true,
    requiresPolicyVersion: true,
    requiresKnowledgeSnapshot: true,
    requiresEvidence: true,
    approvalAuthority: false,
    dispatchAuthority: false,
    externalWriteAllowed: false,
    credentialAccess: false,
  };
}

function capabilityProfile({
  agentId,
  role,
  capabilities,
  targetDomains,
}) {
  return {
    agentId,
    version: '2026-12-31.4',
    role,
    status: 'active',
    mode: 'deterministic_capability',
    scope: {
      regions: ['SG', 'MY', 'PH'],
      storeScope: 'approved_workflow_scope',
    },
    capabilities: capabilities.map((capability) => ({
      capability,
      ...CAPABILITY_DESCRIPTOR_MAP.get(capability),
    })),
    targetDomains,
    forbiddenActions: [
      ...FORBIDDEN_AGENT_ACTIONS,
      'choose_arbitrary_tool',
      'mutate_frozen_plan',
    ],
    outputSchema: 'agent-capability-result.v1',
    approvalAuthority: false,
    dispatchAuthority: false,
    externalWriteAllowed: false,
    credentialAccess: false,
    arbitraryToolSelectionAllowed: false,
  };
}

export const AGENT_WORKFORCE_CATALOG = deepFreeze({
  schemaVersion: 'agent-workforce-catalog.v1',
  catalogVersion: '2026-12-31.4',
  profiles: [
    profile({
      agentId: 'sg-data-steward',
      role: 'data_steward',
      allowedTaskKinds: [
        'inspect_source_health',
        'inspect_data_quality',
        'review_collection_gap',
        'draft_daily_data_report',
      ],
      proposalTypes: [
        'data_quality_finding',
        'collection_anomaly',
        'daily_report',
        'maintenance_recommendation',
      ],
      targetDomains: ['data_platform', 'source_platform', 'scheduling_platform'],
    }),
    profile({
      agentId: 'sg-business-analyst',
      role: 'business_analyst',
      allowedTaskKinds: [
        'review_business_signal',
        'draft_business_card',
        'prepare_approval_material',
      ],
      proposalTypes: [
        'business_signal',
        'business_card_draft',
        'approval_material',
      ],
      targetDomains: ['business_platform'],
    }),
    profile({
      agentId: 'sg-operations-steward',
      role: 'operations_steward',
      allowedTaskKinds: [
        'review_operational_signal',
        'draft_incident_case',
        'prepare_recovery_recommendation',
        'summarize_escalation',
      ],
      proposalTypes: [
        'incident_case_draft',
        'recovery_recommendation',
        'escalation_summary',
      ],
      targetDomains: ['operations_platform'],
    }),
    profile({
      agentId: 'sg-knowledge-steward',
      role: 'knowledge_steward',
      allowedTaskKinds: [
        'review_knowledge_freshness',
        'reconcile_official_source',
        'draft_knowledge_update',
      ],
      proposalTypes: [
        'knowledge_review',
        'knowledge_update_proposal',
      ],
      targetDomains: ['intelligence_platform', 'knowledge'],
    }),
  ],
  capabilityProfiles: [
    capabilityProfile({
      agentId: 'sg-capability-data-agent',
      role: 'data_capability_agent',
      capabilities: [
        'data.control_plane.health.snapshot',
        'data.source_catalog.snapshot',
        'data.schedule_catalog.snapshot',
      ],
      targetDomains: ['data_platform', 'source_platform', 'scheduling_platform'],
    }),
    capabilityProfile({
      agentId: 'sg-capability-workflow-agent',
      role: 'workflow_capability_agent',
      capabilities: [
        'workflow.listing.plan',
        'workflow.tap.plan',
        'workflow.listing.payload',
      ],
      targetDomains: ['tool_factory', 'workflow_platform'],
    }),
    capabilityProfile({
      agentId: 'sg-capability-optimization-agent',
      role: 'optimization_capability_agent',
      capabilities: [
        'optimization.evidence.batch.read',
        'optimization.proposals.batch.build',
        'optimization.reviews.reconcile',
      ],
      targetDomains: ['workflow_platform'],
    }),
    capabilityProfile({
      agentId: 'sg-chief-orchestrator',
      role: 'chief_orchestrator',
      capabilities: ['orchestration.cycle.supervise'],
      targetDomains: [
        'control_plane',
        'data_platform',
        'source_platform',
        'scheduling_platform',
        'business_platform',
        'tool_factory',
        'workflow_platform',
        'operations_platform',
        'intelligence_platform',
        'collaboration_platform',
        'observability_platform',
      ],
    }),
    capabilityProfile({
      agentId: 'sg-maintenance-agent',
      role: 'maintenance_agent',
      capabilities: ['maintenance.exception.repair'],
      targetDomains: [
        'data_platform',
        'business_platform',
        'tool_factory',
        'operations_platform',
        'source_platform',
        'scheduling_platform',
        'workflow_platform',
        'agent_platform',
        'intelligence_platform',
        'collaboration_platform',
        'observability_platform',
      ],
    }),
    ...MODULE_SUPERVISORS.map((supervisor) => capabilityProfile({
      agentId: supervisor.agentId,
      role: supervisor.role,
      capabilities: [supervisor.capability],
      targetDomains: [supervisor.moduleId],
    })),
  ],
});

export const AGENT_WORKFORCE_CATALOG_SHA256 =
  sha256Json(AGENT_WORKFORCE_CATALOG);

export function validateAgentWorkforceCatalog(
  catalog = AGENT_WORKFORCE_CATALOG,
) {
  if (
    !plainObject(catalog)
    || catalog.schemaVersion !== 'agent-workforce-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.catalogVersion)
    || !Array.isArray(catalog.profiles)
    || catalog.profiles.length === 0
  ) {
    throw new Error('Agent workforce catalog invalid');
  }
  assertNoCredentialFields(catalog);
  const agentIds = new Set();
  for (const candidate of catalog.profiles) {
    if (
      !plainObject(candidate)
      || typeof candidate.agentId !== 'string'
      || !AGENT_ID.test(candidate.agentId)
      || agentIds.has(candidate.agentId)
      || typeof candidate.version !== 'string'
      || !CATALOG_VERSION.test(candidate.version)
      || typeof candidate.role !== 'string'
      || !ACTION.test(candidate.role)
      || !['active', 'paused'].includes(candidate.status)
    ) {
      throw new Error('Agent workforce profile identity invalid');
    }
    agentIds.add(candidate.agentId);
    if (
      !plainObject(candidate.scope)
      || candidate.scope.region !== 'SG'
      || !uniqueStrings(candidate.scope.shopIds)
      || candidate.scope.shopIds.some((shopId) => !/^[0-9]{8,32}$/.test(shopId))
      || !uniqueStrings(candidate.allowedTaskKinds)
      || candidate.allowedTaskKinds.some((item) => !ACTION.test(item))
      || !uniqueStrings(candidate.proposalTypes)
      || candidate.proposalTypes.some((item) => !PROPOSAL_TYPE_SET.has(item))
      || !uniqueStrings(candidate.targetDomains)
      || candidate.targetDomains.some((item) => !ACTION.test(item))
      || !uniqueStrings(candidate.forbiddenActions)
      || !FORBIDDEN_AGENT_ACTIONS.every(
        (action) => candidate.forbiddenActions.includes(action),
      )
      || candidate.outputSchema !== 'agent-proposal-envelope.v1'
      || candidate.requiresInputManifest !== true
      || candidate.requiresContextVersions !== true
      || candidate.requiresPolicyVersion !== true
      || candidate.requiresKnowledgeSnapshot !== true
      || candidate.requiresEvidence !== true
      || candidate.approvalAuthority !== false
      || candidate.dispatchAuthority !== false
      || candidate.externalWriteAllowed !== false
      || candidate.credentialAccess !== false
    ) {
      throw new Error(`Agent workforce boundary invalid: ${candidate.agentId}`);
    }
  }
  if (
    !Array.isArray(catalog.capabilityProfiles)
    || catalog.capabilityProfiles.length === 0
  ) {
    throw new Error('Agent capability workforce catalog invalid');
  }
  for (const candidate of catalog.capabilityProfiles) {
    if (
      !plainObject(candidate)
      || typeof candidate.agentId !== 'string'
      || !AGENT_ID.test(candidate.agentId)
      || agentIds.has(candidate.agentId)
      || typeof candidate.role !== 'string'
      || !ACTION.test(candidate.role)
      || !['active', 'paused'].includes(candidate.status)
      || candidate.version !== catalog.catalogVersion
      || candidate.mode !== 'deterministic_capability'
      || !plainObject(candidate.scope)
      || candidate.scope.storeScope !== 'approved_workflow_scope'
      || !uniqueStrings(candidate.scope.regions)
      || candidate.scope.regions.some((region) => !['SG', 'MY', 'PH'].includes(region))
      || !Array.isArray(candidate.capabilities)
      || candidate.capabilities.length === 0
    ) {
      throw new Error('Agent capability profile invalid');
    }
    agentIds.add(candidate.agentId);
    const capabilities = new Set();
    for (const capability of candidate.capabilities) {
      const definition = CAPABILITY_DESCRIPTOR_MAP.get(capability?.capability);
      if (
        !definition
        || capabilities.has(capability.capability)
        || capability.handlerRef !== definition.handlerRef
        || capability.inputSchema !== definition.inputSchema
        || capability.outputSchema !== definition.outputSchema
        || capability.maximumAttempts !== 1
        || capability.externalWrites !== 0
      ) {
        throw new Error('Agent capability definition invalid');
      }
      capabilities.add(capability.capability);
    }
    if (
      !uniqueStrings(candidate.targetDomains)
      || candidate.targetDomains.some((item) => !ACTION.test(item))
      || !uniqueStrings(candidate.forbiddenActions)
      || !FORBIDDEN_AGENT_ACTIONS.every(
        (action) => candidate.forbiddenActions.includes(action),
      )
      || candidate.outputSchema !== 'agent-capability-result.v1'
      || candidate.approvalAuthority !== false
      || candidate.dispatchAuthority !== false
      || candidate.externalWriteAllowed !== false
      || candidate.credentialAccess !== false
      || candidate.arbitraryToolSelectionAllowed !== false
    ) {
      throw new Error('Agent capability boundary invalid');
    }
  }
  return catalog;
}

export function agentWorkforceSummary(catalog = AGENT_WORKFORCE_CATALOG) {
  validateAgentWorkforceCatalog(catalog);
  const capabilityProfiles = catalog.capabilityProfiles;
  return {
    agentCount: catalog.profiles.length + capabilityProfiles.length,
    activeAgentCount: catalog.profiles.filter(
      (candidate) => candidate.status === 'active',
    ).length + capabilityProfiles.filter(
      (candidate) => candidate.status === 'active',
    ).length,
    proposalAgentCount: catalog.profiles.length,
    capabilityAgentCount: capabilityProfiles.length,
    capabilityCount: capabilityProfiles.reduce(
      (sum, candidate) => sum + candidate.capabilities.length,
      0,
    ),
    externalWriteAgentCount: [...catalog.profiles, ...capabilityProfiles].filter(
      (candidate) => candidate.externalWriteAllowed
        || candidate.dispatchAuthority
        || candidate.approvalAuthority,
    ).length,
  };
}

export function resolveRegisteredAgent(
  agentId,
  catalog = AGENT_WORKFORCE_CATALOG,
) {
  validateAgentWorkforceCatalog(catalog);
  const candidate = catalog.profiles.find((item) => item.agentId === agentId);
  if (!candidate) throw new Error(`Registered agent not found: ${agentId}`);
  return candidate;
}

export function resolveRegisteredCapabilityAgent(
  agentId,
  catalog = AGENT_WORKFORCE_CATALOG,
) {
  validateAgentWorkforceCatalog(catalog);
  const candidate = catalog.capabilityProfiles.find(
    (item) => item.agentId === agentId,
  );
  if (!candidate) {
    throw new Error(`Registered capability agent not found: ${agentId}`);
  }
  return candidate;
}
