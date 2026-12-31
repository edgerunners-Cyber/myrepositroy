const MODULES = Object.freeze([
  {
    moduleId: 'data_platform',
    agentId: 'sg-module-data-supervisor',
    role: 'data_module_supervisor',
    capability: 'module.data_platform.supervise',
    handlerRef: 'module.data_platform.supervise',
  },
  {
    moduleId: 'business_platform',
    agentId: 'sg-module-business-supervisor',
    role: 'business_module_supervisor',
    capability: 'module.business_platform.supervise',
    handlerRef: 'module.business_platform.supervise',
  },
  {
    moduleId: 'tool_factory',
    agentId: 'sg-module-tool-factory-supervisor',
    role: 'tool_factory_module_supervisor',
    capability: 'module.tool_factory.supervise',
    handlerRef: 'module.tool_factory.supervise',
  },
  {
    moduleId: 'operations_platform',
    agentId: 'sg-module-operations-supervisor',
    role: 'operations_module_supervisor',
    capability: 'module.operations_platform.supervise',
    handlerRef: 'module.operations_platform.supervise',
  },
  {
    moduleId: 'source_platform',
    agentId: 'sg-module-source-supervisor',
    role: 'source_module_supervisor',
    capability: 'module.source_platform.supervise',
    handlerRef: 'module.source_platform.supervise',
  },
  {
    moduleId: 'scheduling_platform',
    agentId: 'sg-module-scheduling-supervisor',
    role: 'scheduling_module_supervisor',
    capability: 'module.scheduling_platform.supervise',
    handlerRef: 'module.scheduling_platform.supervise',
  },
  {
    moduleId: 'workflow_platform',
    agentId: 'sg-module-workflow-supervisor',
    role: 'workflow_module_supervisor',
    capability: 'module.workflow_platform.supervise',
    handlerRef: 'module.workflow_platform.supervise',
  },
  {
    moduleId: 'agent_platform',
    agentId: 'sg-module-agent-supervisor',
    role: 'agent_module_supervisor',
    capability: 'module.agent_platform.supervise',
    handlerRef: 'module.agent_platform.supervise',
  },
  {
    moduleId: 'intelligence_platform',
    agentId: 'sg-module-intelligence-supervisor',
    role: 'intelligence_module_supervisor',
    capability: 'module.intelligence_platform.supervise',
    handlerRef: 'module.intelligence_platform.supervise',
  },
  {
    moduleId: 'collaboration_platform',
    agentId: 'sg-module-collaboration-supervisor',
    role: 'collaboration_module_supervisor',
    capability: 'module.collaboration_platform.supervise',
    handlerRef: 'module.collaboration_platform.supervise',
  },
  {
    moduleId: 'observability_platform',
    agentId: 'sg-module-observability-supervisor',
    role: 'observability_module_supervisor',
    capability: 'module.observability_platform.supervise',
    handlerRef: 'module.observability_platform.supervise',
  },
]);

export const MODULE_SUPERVISORS = MODULES;

const BY_MODULE = new Map(MODULES.map((item) => [item.moduleId, item]));
const BY_CAPABILITY = new Map(MODULES.map((item) => [item.capability, item]));

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeSignal(signal) {
  if (!plainObject(signal)) return null;
  const code = typeof signal.code === 'string' && /^[A-Z0-9_.:-]{3,120}$/.test(
    signal.code,
  )
    ? signal.code
    : 'MODULE_SIGNAL_UNCLASSIFIED';
  const classification = typeof signal.classification === 'string'
    && /^[a-z0-9_]{3,80}$/.test(signal.classification)
    ? signal.classification
    : 'module_review';
  const priority = ['info', 'warning', 'high', 'critical'].includes(
    signal.priority,
  )
    ? signal.priority
    : 'warning';
  const stage = typeof signal.stage === 'string'
    && /^[A-Za-z][A-Za-z0-9_.:-]{2,80}$/.test(signal.stage)
    ? signal.stage
    : null;
  return {
    stage,
    code,
    classification,
    priority,
    requiresHuman: signal.requiresHuman === true,
    automaticExternalRetry: false,
  };
}

export function superviseModule(moduleId, input = {}) {
  const supervisor = BY_MODULE.get(moduleId);
  if (!supervisor) {
    throw Object.assign(new Error('Module supervisor unavailable'), {
      code: 'MODULE_SUPERVISOR_UNAVAILABLE',
    });
  }
  if (!plainObject(input) || !Array.isArray(input.signals)) {
    throw Object.assign(new Error('Module supervision input invalid'), {
      code: 'MODULE_SUPERVISION_INPUT_INVALID',
    });
  }
  const signals = input.signals
    .slice(0, 100)
    .map(safeSignal)
    .filter(Boolean);
  const critical = signals.some((signal) => signal.priority === 'critical');
  const degraded = signals.length > 0;
  return {
    moduleId,
    agentId: supervisor.agentId,
    status: critical ? 'critical' : (degraded ? 'degraded' : 'healthy'),
    signals,
    requiresHuman: signals.some((signal) => signal.requiresHuman),
    automaticExternalRetryAllowed: false,
    approvalPerformed: false,
    dispatchAuthority: false,
    externalWrites: 0,
  };
}

export function createModuleSupervisionHandlers() {
  return Object.fromEntries(
    MODULES.map((item) => [
      item.capability,
      async (input) => superviseModule(item.moduleId, input),
    ]),
  );
}

export function resolveModuleSupervisorForCapability(capability) {
  return BY_CAPABILITY.get(capability) ?? null;
}

export function moduleIdForStage(stage) {
  if (stage === 'sourceRegistry') return 'source_platform';
  if (stage === 'scheduleRegistry') return 'scheduling_platform';
  if (stage === 'agentRegistry') return 'agent_platform';
  if (stage === 'businessRoute') return 'business_platform';
  if (String(stage).startsWith('tool')) return 'tool_factory';
  if (String(stage).startsWith('operations')) return 'operations_platform';
  if (stage === 'optimizationReview') return 'workflow_platform';
  if (stage === 'intelligenceReview') return 'intelligence_platform';
  if (stage === 'collaborationSync') return 'collaboration_platform';
  if (stage === 'observabilityCapture' || stage === 'healthSnapshot') {
    return 'observability_platform';
  }
  return null;
}

export function moduleIdForHealthCode(code) {
  if ([
    'RISKY_TOOL_RESULTS_OPEN',
    'BLOCKED_TOOL_JOBS_OPEN',
    'UNDELIVERED_TOOL_RESULTS_OPEN',
  ].includes(code)) {
    return 'tool_factory';
  }
  if (code === 'SCHEDULE_OUTCOME_UNKNOWN_OPEN') {
    return 'scheduling_platform';
  }
  if ([
    'AGENT_CAPABILITY_LEASES_EXPIRED_OPEN',
    'AGENT_CAPABILITY_LEASE_RECOVERED_24H',
    'AGENT_EXTERNAL_WRITE_BOUNDARY_BREACHED',
  ].includes(code)) {
    return 'agent_platform';
  }
  if ([
    'SHOP_AUTHORIZATION_PRIMARY_MISSING',
    'SHOP_AUTHORIZATION_REVOKED',
    'SHOP_AUTHORIZATION_STALE_24H',
  ].includes(code)) {
    return 'workflow_platform';
  }
  return null;
}
