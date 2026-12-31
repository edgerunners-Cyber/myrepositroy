import fs from 'node:fs';
import path from 'node:path';

import { AgentPlatformService } from '../agent-platform/service.mjs';
import { AgentPlatformWorker } from '../agent-platform/worker.mjs';
import {
  AGENT_WORKFORCE_CATALOG,
} from '../agent-platform/catalog.mjs';
import {
  CapabilityAgentExecutor,
} from '../agent-platform/capability-executor.mjs';
import {
  superviseOrchestrationCycle,
} from '../agent-platform/chief-orchestrator.mjs';
import {
  createMaintenanceCapabilityHandler,
} from '../agent-platform/maintenance-agent.mjs';
import {
  createDefaultCapabilityHandlers,
} from '../agent-platform/capability-handlers.mjs';
import {
  createModuleSupervisionHandlers,
} from '../agent-platform/module-supervision.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { ControlPlaneHealth } from '../lib/control-plane-health.mjs';
import { SourcePlatformService } from '../source-platform/service.mjs';
import { SourcePlatformWorker } from '../source-platform/worker.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';
import { CollaborationPlatformService } from '../collaboration-platform/service.mjs';
import { CollaborationPlatformWorker } from '../collaboration-platform/worker.mjs';
import { ObservabilityPlatformService } from '../observability-platform/service.mjs';
import { ObservabilityPlatformWorker } from '../observability-platform/worker.mjs';
import {
  runExternalWorkflow,
} from '../tool-factory/external-workflow-runtime.mjs';
import {
  ProductOptimizationApiClient,
} from '../workflow-platform/product-optimization-client.mjs';
import {
  OptimizationReviewService,
  OptimizationReviewWorker,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  TikTokControlPlaneAuthorizer,
} from '../workflow-platform/tiktok-control-plane-authorizer.mjs';
import {
  authorizedStoreRuntimeProfiles,
  resolveAuthorizedShopProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  getAppCredentials,
  getValidTokenForAccount,
} from './token-manager.mjs';

const [command = 'status', ...rawArguments] = process.argv.slice(2);
const argumentsMap = new Map();
for (const argument of rawArguments) {
  if (!argument.startsWith('--') || !argument.includes('=')) {
    process.stderr.write(`Unknown argument: ${argument}\n`);
    process.exit(2);
  }
  const separator = argument.indexOf('=');
  argumentsMap.set(
    argument.slice(2, separator),
    argument.slice(separator + 1),
  );
}

function allowedArguments(names) {
  const unknown = [...argumentsMap.keys()].filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    process.stderr.write(`Unknown argument: --${unknown[0]}\n`);
    process.exit(2);
  }
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readInput(filePath) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size > 1024 * 1024) {
    throw new Error('Capability input file invalid');
  }
  return JSON.parse(fs.readFileSync(resolved, 'utf8'));
}

function optimizationClientFor(pool) {
  const profiles = new Map();
  const broker = {
    async getAccessToken({ accountId }) {
      const result = await getValidTokenForAccount(accountId);
      return {
        accessToken: result.token.access_token,
        expiresAtMs: Date.parse(result.expiresAtUtc),
        version: 1,
        refreshed: result.refreshed,
        degraded: Boolean(result.degraded),
      };
    },
    async handleUnauthorized({ accountId }) {
      const result = await getValidTokenForAccount(accountId, {
        force: true,
      });
      return {
        accessToken: result.token.access_token,
        expiresAtMs: Date.parse(result.expiresAtUtc),
        version: 2,
        refreshed: true,
        degraded: false,
      };
    },
  };
  const authorizer = new TikTokControlPlaneAuthorizer({
    credentialBroker: broker,
    appCredentialProvider: async () => getAppCredentials(),
    storeProfileResolver: async ({ storeCode }) => {
      if (profiles.has(storeCode)) return profiles.get(storeCode);
      const profile = await resolveAuthorizedShopProfile(pool, storeCode);
      if (!profile) return null;
      profiles.set(storeCode, profile);
      return profile;
    },
    workerId: 'capability-optimization-agent',
  });
  return new ProductOptimizationApiClient({
    authorizeRequest: authorizer.authorizeRequest.bind(authorizer),
  });
}

function handlersForCapability(capability, pool) {
  if (capability === 'orchestration.cycle.supervise') {
    return {
      [capability]: async (input) => superviseOrchestrationCycle(input),
    }[capability];
  }
  if (capability === 'maintenance.exception.repair') {
    const sourceWorker = new SourcePlatformWorker({
      service: new SourcePlatformService({ pool }),
    });
    const schedulingWorker = new SchedulingPlatformWorker({
      service: new SchedulingPlatformService({ pool }),
    });
    const agentWorker = new AgentPlatformWorker({
      service: new AgentPlatformService({ pool }),
    });
    const collaborationWorker = new CollaborationPlatformWorker({
      service: new CollaborationPlatformService({ pool }),
    });
    const observabilityWorker = new ObservabilityPlatformWorker({
      service: new ObservabilityPlatformService({ pool }),
    });
    return createMaintenanceCapabilityHandler({
      async sourceRegistry() {
        await sourceWorker.runOnce();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async scheduleRegistry() {
        await schedulingWorker.runOnce();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async agentRegistry() {
        await agentWorker.runOnce();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async collaborationSync() {
        await collaborationWorker.runOnce();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async observabilityCapture() {
        await observabilityWorker.runOnce();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
    });
  }
  if (capability.startsWith('module.')) {
    return createModuleSupervisionHandlers()[capability];
  }
  if (capability.startsWith('data.')) {
    return createDefaultCapabilityHandlers({
      health: new ControlPlaneHealth({ pool }),
      source: new SourcePlatformService({ pool }),
      scheduling: new SchedulingPlatformService({ pool }),
    })[capability];
  }
  if (capability.startsWith('workflow.')) {
    const externalRuntime = async (command, options) => {
      const runtimeProfiles = command === 'listing.plan'
        ? await authorizedStoreRuntimeProfiles(pool)
        : null;
      return runExternalWorkflow(command, {
        ...options,
        options: {
          ...(options?.options ?? {}),
          ...(runtimeProfiles ? { runtime_profiles: runtimeProfiles } : {}),
        },
      });
    };
    return {
      [capability]: createDefaultCapabilityHandlers({
        externalRuntime,
      })[capability],
    }[capability];
  }
  if (capability === 'optimization.proposals.batch.build') {
    return createDefaultCapabilityHandlers({})[capability];
  }
  const optimizationClient = optimizationClientFor(pool);
  const reviewWorker = new OptimizationReviewWorker({
    service: new OptimizationReviewService({ pool }),
    productClient: optimizationClient,
  });
  return createDefaultCapabilityHandlers({
    optimizationClient,
    optimizationReviewWorker: reviewWorker,
  })[capability];
}

const pool = getPool();
const service = new AgentPlatformService({ pool });
try {
  if (command === 'status') {
    allowedArguments(['run-id', 'limit']);
    output({
      ok: true,
      snapshot: await service.snapshot(),
      proposals: await service.listProposals({
        runId: argumentsMap.get('run-id') ?? null,
        limit: Number(argumentsMap.get('limit') ?? 50),
      }),
    });
  } else if (command === 'verify') {
    allowedArguments([]);
    const result = await service.verify();
    output({
      ok: result.ok,
      verification: result,
      proposals: await service.listProposals({ limit: 10 }),
    });
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'run') {
    allowedArguments([]);
    output({
      ok: true,
      result: await new AgentPlatformWorker({ service }).runOnce(),
    });
  } else if (command === 'capability-list') {
    allowedArguments([]);
    output({
      ok: true,
      agents: AGENT_WORKFORCE_CATALOG.capabilityProfiles,
      externalWrites: 0,
    });
  } else if (command === 'capability-run') {
    allowedArguments(['agent', 'capability', 'input']);
    const agentId = argumentsMap.get('agent');
    const capability = argumentsMap.get('capability');
    const inputFile = argumentsMap.get('input');
    if (!agentId || !capability || !inputFile) {
      throw new Error('capability-run requires --agent, --capability, --input');
    }
    const handler = handlersForCapability(capability, pool);
    if (typeof handler !== 'function') {
      throw new Error('Capability handler unavailable');
    }
    await service.publishWorkforceCatalog();
    const executor = new CapabilityAgentExecutor({
      service,
      handlers: { [capability]: handler },
    });
    const result = await executor.execute({
      agentId,
      capability,
      input: readInput(inputFile),
    });
    output({
      ok: result.ok,
      command,
      result,
      externalWrites: 0,
    });
    if (!result.ok) process.exitCode = 1;
  } else {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.exitCode = 2;
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `${error?.code && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error?.message ?? 'Agent platform command failed'}\n`,
  );
} finally {
  await closePool();
}
