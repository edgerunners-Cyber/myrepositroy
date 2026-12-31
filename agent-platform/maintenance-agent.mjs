import { CapabilityAgentExecutor } from './capability-executor.mjs';
import { AGENT_WORKFORCE_CATALOG } from './catalog.mjs';

const REPAIR_BY_STAGE = Object.freeze({
  sourceRegistry: 'sourceRegistry',
  scheduleRegistry: 'scheduleRegistry',
  agentRegistry: 'agentRegistry',
  intelligenceReview: 'intelligenceReview',
  collaborationSync: 'collaborationSync',
  observabilityCapture: 'observabilityCapture',
  optimizationReview: 'optimizationReview',
  operationsIngest: 'operationsIngest',
  operationsHandle: 'operationsHandle',
});

const REPAIR_BY_CODE = Object.freeze({
  UNDELIVERED_TOOL_RESULTS_OPEN: 'redeliverResults',
});

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeErrorCode(error, fallback) {
  return typeof error?.code === 'string'
    && /^[A-Z0-9_.:-]{3,120}$/.test(error.code)
    ? error.code
    : fallback;
}

export function selectMaintenanceRepair(signal) {
  if (!plainObject(signal)) return null;
  if (typeof signal.code === 'string' && REPAIR_BY_CODE[signal.code]) {
    return REPAIR_BY_CODE[signal.code];
  }
  if (signal.requiresHuman === true || signal.priority === 'critical') {
    return null;
  }
  if (typeof signal.stage === 'string' && REPAIR_BY_STAGE[signal.stage]) {
    return REPAIR_BY_STAGE[signal.stage];
  }
  return null;
}

export async function executeMaintenanceRepairs(input, repairs = {}) {
  if (
    !plainObject(input)
    || !Array.isArray(input.cases)
    || input.cases.length > 20
  ) {
    throw Object.assign(new Error('Maintenance repair input invalid'), {
      code: 'MAINTENANCE_INPUT_INVALID',
    });
  }
  const results = [];
  let attempted = 0;
  let resolved = 0;
  let escalated = 0;
  let failed = 0;
  for (const moduleCase of input.cases) {
    if (
      !plainObject(moduleCase)
      || typeof moduleCase.moduleId !== 'string'
      || !Array.isArray(moduleCase.signals)
    ) {
      throw Object.assign(new Error('Maintenance repair case invalid'), {
        code: 'MAINTENANCE_CASE_INVALID',
      });
    }
    for (const signal of moduleCase.signals.slice(0, 20)) {
      const repair = selectMaintenanceRepair(signal);
      if (repair === null || typeof repairs[repair] !== 'function') {
        escalated += 1;
        results.push({
          moduleId: moduleCase.moduleId,
          code: signal?.code ?? 'MAINTENANCE_SIGNAL_UNCLASSIFIED',
          repair,
          outcome: 'escalated',
          reasonCode: repair === null
            ? 'OUTSIDE_ORDINARY_REPAIR_BOUNDARY'
            : 'REPAIR_HANDLER_UNAVAILABLE',
          externalWrites: 0,
        });
        continue;
      }
      attempted += 1;
      try {
        const result = await repairs[repair]({
          moduleId: moduleCase.moduleId,
          signal: structuredClone(signal),
        });
        if (
          !plainObject(result)
          || (result.externalWrites !== undefined && result.externalWrites !== 0)
        ) {
          const error = new Error('Maintenance repair output invalid');
          error.code = 'MAINTENANCE_OUTPUT_INVALID';
          throw error;
        }
        const healthy = result.ok !== false && result.resolved === true;
        if (healthy) resolved += 1;
        else failed += 1;
        results.push({
          moduleId: moduleCase.moduleId,
          code: signal.code,
          repair,
          outcome: healthy ? 'resolved' : 'unresolved',
          verified: healthy,
          reasonCode: typeof result.reasonCode === 'string'
            ? result.reasonCode
            : (healthy
              ? 'POSTCONDITION_VERIFIED'
              : 'POSTCONDITION_NOT_CONFIRMED'),
          externalWrites: 0,
        });
      } catch (error) {
        failed += 1;
        results.push({
          moduleId: moduleCase.moduleId,
          code: signal.code,
          repair,
          outcome: 'unresolved',
          verified: false,
          reasonCode: safeErrorCode(
            error,
            'MAINTENANCE_REPAIR_FAILED',
          ),
          externalWrites: 0,
        });
      }
    }
  }
  return {
    status: failed > 0
      ? 'critical'
      : (attempted > 0 && resolved === attempted ? 'healthy' : 'degraded'),
    attempted,
    resolved,
    failed,
    escalated,
    results,
    automaticExternalRetryAllowed: false,
    approvalPerformed: false,
    dispatchAuthority: false,
    externalWrites: 0,
  };
}

export function createMaintenanceCapabilityHandler(repairs = {}) {
  return async (input) => executeMaintenanceRepairs(input, repairs);
}

export class DeterministicMaintenanceAgent {
  constructor({
    service,
    repairs = {},
    catalog = AGENT_WORKFORCE_CATALOG,
  }) {
    this.executor = new CapabilityAgentExecutor({
      service,
      catalog,
      handlers: {
        'maintenance.exception.repair':
          createMaintenanceCapabilityHandler(repairs),
      },
    });
  }

  async repair(input) {
    const result = await this.executor.execute({
      agentId: 'sg-maintenance-agent',
      capability: 'maintenance.exception.repair',
      input,
    });
    if (!result.ok) {
      return {
        status: 'critical',
        attempted: 0,
        resolved: 0,
        failed: 1,
        escalated: 0,
        results: [{
          outcome: 'unresolved',
          reasonCode: result.errorCode,
          externalWrites: 0,
        }],
        runId: result.runId,
        automaticExternalRetryAllowed: false,
        approvalPerformed: false,
        dispatchAuthority: false,
        externalWrites: 0,
      };
    }
    return {
      ...result.output,
      runId: result.runId,
      outputSha256: result.outputSha256,
    };
  }
}
