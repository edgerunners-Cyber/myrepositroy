import { CapabilityAgentExecutor } from './capability-executor.mjs';
import { AGENT_WORKFORCE_CATALOG } from './catalog.mjs';
import {
  createModuleSupervisionHandlers,
  MODULE_SUPERVISORS,
  moduleIdForHealthCode,
  moduleIdForStage,
} from './module-supervision.mjs';
import {
  selectMaintenanceRepair,
} from './maintenance-agent.mjs';

const EXTERNAL_SIDE_EFFECT_STAGES = new Set([
  'businessRoute',
  'toolRecover',
  'toolReceive',
  'toolExecute',
  'toolDeliver',
]);
const SAFE_READ_STAGES = new Set([
  'sourceRegistry',
  'scheduleRegistry',
  'agentRegistry',
  'intelligenceReview',
  'collaborationSync',
  'observabilityCapture',
  'optimizationReview',
]);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function superviseOrchestrationCycle(input = {}) {
  if (!plainObject(input)) {
    throw Object.assign(new Error('Orchestration cycle input invalid'), {
      code: 'ORCHESTRATION_INPUT_INVALID',
    });
  }
  const stageFailures = Array.isArray(input.stageFailures)
    ? input.stageFailures.slice(0, 100)
    : [];
  const decisions = [];
  const assignments = [];
  for (const failure of stageFailures) {
    const stage = typeof failure?.stage === 'string' ? failure.stage : 'unknown';
    const code = typeof failure?.code === 'string' ? failure.code : 'UNKNOWN';
    if (EXTERNAL_SIDE_EFFECT_STAGES.has(stage)) {
      decisions.push({
        stage,
        code,
        classification: 'human_safety_review',
        priority: 'critical',
        automaticRetry: false,
        externalRetry: false,
        requiresHuman: true,
      });
    } else if (stage === 'credentialRefresh') {
      decisions.push({
        stage,
        code,
        classification: 'credential_guard',
        priority: 'critical',
        automaticRetry: false,
        externalRetry: false,
        requiresHuman: true,
      });
    } else if (SAFE_READ_STAGES.has(stage) || stage === 'operationsIngest') {
      decisions.push({
        stage,
        code,
        classification: 'safe_next_cycle_recheck',
        priority: 'warning',
        automaticRetry: true,
        externalRetry: false,
        requiresHuman: false,
      });
    } else {
      decisions.push({
        stage,
        code,
        classification: 'human_review',
        priority: 'high',
        automaticRetry: false,
        externalRetry: false,
        requiresHuman: true,
      });
    }
  }
  const execution = plainObject(input.execution) ? input.execution : null;
  if (execution?.outcome === 'outcome_unknown') {
    decisions.push({
      stage: 'toolExecute',
      code: execution.errorCode ?? 'TOOL_OUTCOME_UNKNOWN',
      classification: 'outcome_unknown_human_safety',
      priority: 'critical',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: true,
    });
  }
  const credentials = plainObject(input.credentialWatch)
    ? input.credentialWatch
    : {};
  if (count(credentials.expired) > 0 || credentials.ok === false) {
    decisions.push({
      stage: 'credentialRefresh',
      code: 'CREDENTIAL_EXPIRY_RISK',
      classification: 'credential_guard',
      priority: 'critical',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: true,
    });
  } else if (count(credentials.degraded) > 0) {
    decisions.push({
      stage: 'credentialRefresh',
      code: 'CREDENTIAL_REFRESH_DEGRADED',
      classification: 'credential_watch',
      priority: 'warning',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: false,
    });
  }
  const health = plainObject(input.health) ? input.health : {};
  for (const [field, code] of [
    ['riskyResults', 'RISKY_TOOL_RESULTS_OPEN'],
    ['blockedJobs', 'BLOCKED_TOOL_JOBS_OPEN'],
    ['undeliveredResults', 'UNDELIVERED_TOOL_RESULTS_OPEN'],
    ['scheduleOutcomeUnknownTasks', 'SCHEDULE_OUTCOME_UNKNOWN_OPEN'],
  ]) {
    if (count(health[field]) > 0) {
      decisions.push({
        stage: 'healthSupervision',
        code,
        classification: 'human_operations_review',
        priority: 'critical',
        automaticRetry: false,
        externalRetry: false,
        requiresHuman: true,
      });
    }
  }
  for (const [field, code, priority] of [
    [
      'agentCapabilityExpiredRunning',
      'AGENT_CAPABILITY_LEASES_EXPIRED_OPEN',
      'critical',
    ],
    [
      'agentCapabilityLeaseExpired24h',
      'AGENT_CAPABILITY_LEASE_RECOVERED_24H',
      'high',
    ],
    [
      'agentCapabilityExternalWriteRuns',
      'AGENT_EXTERNAL_WRITE_BOUNDARY_BREACHED',
      'critical',
    ],
  ]) {
    if (count(health[field]) > 0) {
      decisions.push({
        stage: 'healthSupervision',
        code,
        classification: 'human_operations_review',
        priority,
        automaticRetry: false,
        externalRetry: false,
        requiresHuman: true,
      });
    }
  }
  if (
    count(health.shopAuthorizationTotal) > 0
    && count(health.shopAuthorizationPrimary) !== 1
  ) {
    decisions.push({
      stage: 'healthSupervision',
      code: 'SHOP_AUTHORIZATION_PRIMARY_MISSING',
      classification: 'human_operations_review',
      priority: 'critical',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: true,
    });
  }
  if (count(health.shopAuthorizationRevoked) > 0) {
    decisions.push({
      stage: 'healthSupervision',
      code: 'SHOP_AUTHORIZATION_REVOKED',
      classification: 'human_operations_review',
      priority: 'critical',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: true,
    });
  }
  if (count(health.shopAuthorizationStale24h) > 0) {
    decisions.push({
      stage: 'healthSupervision',
      code: 'SHOP_AUTHORIZATION_STALE_24H',
      classification: 'human_operations_review',
      priority: 'high',
      automaticRetry: false,
      externalRetry: false,
      requiresHuman: true,
    });
  }
  const reviews = plainObject(input.optimizationReview)
    ? input.optimizationReview
    : {};
  if (count(reviews.pending) > 0) {
    assignments.push({
      agentId: 'sg-capability-optimization-agent',
      capability: 'optimization.reviews.reconcile',
      reasonCode: 'OPTIMIZATION_REVIEW_PENDING',
      input: {
        workerId: 'chief-orchestrator-review',
      },
      externalWrites: 0,
    });
  }
  const moduleCases = [];
  for (const decision of decisions) {
    const moduleId = decision.stage === 'healthSupervision'
      ? moduleIdForHealthCode(decision.code)
      : moduleIdForStage(decision.stage);
    if (moduleId === null) continue;
    let moduleCase = moduleCases.find((item) => item.moduleId === moduleId);
    if (!moduleCase) {
      moduleCase = { moduleId, signals: [] };
      moduleCases.push(moduleCase);
    }
    moduleCase.signals.push({
      stage: decision.stage,
      code: decision.code,
      classification: decision.classification,
      priority: decision.priority,
      requiresHuman: decision.requiresHuman,
    });
  }
  if (count(reviews.pending) > 0) {
    let moduleCase = moduleCases.find(
      (item) => item.moduleId === 'workflow_platform',
    );
    if (!moduleCase) {
      moduleCase = { moduleId: 'workflow_platform', signals: [] };
      moduleCases.push(moduleCase);
    }
    moduleCase.signals.push({
      stage: 'optimizationReview',
      code: 'OPTIMIZATION_REVIEW_PENDING',
      classification: 'safe_next_cycle_recheck',
      priority: 'warning',
      requiresHuman: false,
    });
  }
  const priorities = new Set(decisions.map((item) => item.priority));
  const status = priorities.has('critical')
    ? 'critical'
    : (priorities.size > 0 ? 'degraded' : 'healthy');
  return {
    status,
    decisions,
    assignments,
    moduleCases,
    automaticExternalRetryAllowed: false,
    approvalPerformed: false,
    dispatchAuthority: false,
    externalWrites: 0,
  };
}

export class DeterministicChiefOrchestrator {
  constructor({
    service,
    catalog = AGENT_WORKFORCE_CATALOG,
    maintenanceAgent = null,
  }) {
    if (
      maintenanceAgent !== null
      && typeof maintenanceAgent?.repair !== 'function'
    ) {
      throw new Error('Chief orchestrator maintenanceAgent.repair is invalid');
    }
    this.maintenanceAgent = maintenanceAgent;
    this.executor = new CapabilityAgentExecutor({
      service,
      catalog,
      handlers: {
        'orchestration.cycle.supervise': async (input) => (
          superviseOrchestrationCycle(input)
        ),
      },
    });
    this.moduleExecutor = new CapabilityAgentExecutor({
      service,
      catalog,
      handlers: createModuleSupervisionHandlers(),
    });
    this.moduleSupervisors = new Map(
      MODULE_SUPERVISORS.map((supervisor) => [
        supervisor.moduleId,
        supervisor,
      ]),
    );
  }

  async supervise(input) {
    const result = await this.executor.execute({
      agentId: 'sg-chief-orchestrator',
      capability: 'orchestration.cycle.supervise',
      input,
    });
    if (!result.ok) {
      return {
        status: 'critical',
        decisions: [{
          stage: 'chiefSupervision',
          code: result.errorCode,
          classification: 'chief_orchestrator_failed',
          priority: 'critical',
          automaticRetry: false,
          externalRetry: false,
          requiresHuman: true,
        }],
        assignments: [],
        moduleReports: [],
        runId: result.runId,
        automaticExternalRetryAllowed: false,
        approvalPerformed: false,
        dispatchAuthority: false,
        externalWrites: 0,
      };
    }
    const moduleReports = [];
    for (const moduleCase of result.output.moduleCases ?? []) {
      const supervisor = this.moduleSupervisors.get(moduleCase.moduleId);
      if (!supervisor) {
        moduleReports.push({
          moduleId: moduleCase.moduleId,
          status: 'critical',
          errorCode: 'MODULE_SUPERVISOR_UNAVAILABLE',
          externalWrites: 0,
        });
        continue;
      }
      try {
        const report = await this.moduleExecutor.execute({
          agentId: supervisor.agentId,
          capability: supervisor.capability,
          input: { signals: moduleCase.signals },
        });
        moduleReports.push(report.ok
          ? {
            ...report.output,
            runId: report.runId,
            outputSha256: report.outputSha256,
          }
          : {
            moduleId: supervisor.moduleId,
            agentId: supervisor.agentId,
            status: 'critical',
            errorCode: report.errorCode,
            runId: report.runId,
            externalWrites: 0,
          });
      } catch (error) {
        moduleReports.push({
          moduleId: supervisor.moduleId,
          agentId: supervisor.agentId,
          status: 'critical',
          errorCode: typeof error?.code === 'string'
            && /^[A-Z0-9_.:-]{3,120}$/.test(error.code)
            ? error.code
            : 'MODULE_SUPERVISOR_FAILED',
          externalWrites: 0,
        });
      }
    }
    const moduleCritical = moduleReports.some(
      (report) => report.status === 'critical',
    );
    let maintenanceReport = null;
    if (this.maintenanceAgent !== null) {
      const maintenanceCases = moduleReports
        .map((report) => ({
          moduleId: report.moduleId,
          signals: (report.signals ?? []).filter(
            (signal) => selectMaintenanceRepair(signal) !== null,
          ),
        }))
        .filter((item) => item.signals.length > 0);
      if (maintenanceCases.length > 0) {
        try {
          maintenanceReport = await this.maintenanceAgent.repair({
            cases: maintenanceCases,
          });
        } catch (error) {
          maintenanceReport = {
            status: 'critical',
            attempted: 0,
            resolved: 0,
            failed: 1,
            escalated: 0,
            results: [{
              outcome: 'unresolved',
              reasonCode: typeof error?.code === 'string'
                && /^[A-Z0-9_.:-]{3,120}$/.test(error.code)
                ? error.code
                : 'MAINTENANCE_AGENT_FAILED',
              externalWrites: 0,
            }],
            automaticExternalRetryAllowed: false,
            approvalPerformed: false,
            dispatchAuthority: false,
            externalWrites: 0,
          };
        }
      }
    }
    const maintenanceCritical = maintenanceReport?.status === 'critical';
    return {
      ...result.output,
      status: moduleCritical || maintenanceCritical
        ? 'critical'
        : result.output.status,
      moduleReports,
      maintenanceReport,
      runId: result.runId,
      outputSha256: result.outputSha256,
    };
  }
}
