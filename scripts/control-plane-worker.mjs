import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CredentialExpiryWatchdog } from '../lib/core/credential-expiry-watchdog.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { ControlPlaneWorker } from '../lib/control-plane-worker.mjs';
import { ControlPlaneHealth } from '../lib/control-plane-health.mjs';
import { ControlPlaneRunJournal } from '../lib/control-plane-run-journal.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';
import { BusinessPlatformService } from '../business-platform/service.mjs';
import { BusinessPlatformWorker } from '../business-platform/worker.mjs';
import { OperationsPlatformService } from '../operations-platform/service.mjs';
import { IntelligenceService } from '../intelligence-platform/service.mjs';
import { IntelligenceWorker } from '../intelligence-platform/worker.mjs';
import { SourcePlatformService } from '../source-platform/service.mjs';
import { SourcePlatformWorker } from '../source-platform/worker.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { createControlledCollectorRegistry } from '../scheduling-platform/executors.mjs';
import { AgentPlatformService } from '../agent-platform/service.mjs';
import { AgentPlatformWorker } from '../agent-platform/worker.mjs';
import {
  DeterministicChiefOrchestrator,
} from '../agent-platform/chief-orchestrator.mjs';
import {
  DeterministicMaintenanceAgent,
} from '../agent-platform/maintenance-agent.mjs';
import { CollaborationPlatformService } from '../collaboration-platform/service.mjs';
import { CollaborationPlatformWorker } from '../collaboration-platform/worker.mjs';
import { ObservabilityPlatformService } from '../observability-platform/service.mjs';
import { ObservabilityPlatformWorker } from '../observability-platform/worker.mjs';
import {
  LocalReadOnlyRecoveryHandlers,
  OperationsWorker,
} from '../operations-platform/worker.mjs';
import {
  OfficialToolReadback,
  OfficialToolSender,
} from '../tool-factory/official-adapters.mjs';
import {
  BusinessDispatchSource,
  PostgresWmsMappingVerifier,
  ToolFactoryService,
} from '../tool-factory/service.mjs';
import {
  watchConfiguredShopTokens,
  getAppCredentials,
  getValidTokenForAccount,
} from './token-manager.mjs';
import {
  TapCredentialProvider,
} from '../tool-factory/tap-credential-provider.mjs';
import {
  ProductOptimizationApiClient,
} from '../workflow-platform/product-optimization-client.mjs';
import {
  OptimizationReviewService,
  OptimizationReviewWorker,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  resolveAuthorizedShopProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  TikTokControlPlaneAuthorizer,
} from '../workflow-platform/tiktok-control-plane-authorizer.mjs';

const args = new Set(process.argv.slice(2));
const knownArgs = new Set(['--once', '--watch', '--runtime-collectors']);
const unknownArgs = [...args].filter(
  (argument) => !knownArgs.has(argument) && !argument.startsWith('--interval-ms='),
);
if (unknownArgs.length > 0) {
  process.stderr.write(`Unknown argument: ${unknownArgs[0]}\n`);
  process.exit(2);
}

const intervalArg = process.argv
  .slice(2)
  .find((argument) => argument.startsWith('--interval-ms='));
const intervalMs = intervalArg
  ? Number(intervalArg.slice('--interval-ms='.length))
  : 15_000;
if (
  !Number.isSafeInteger(intervalMs)
  || intervalMs < 1_000
  || intervalMs > 3_600_000
) {
  process.stderr.write('--interval-ms must be an integer from 1000 to 3600000\n');
  process.exit(2);
}
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function safeError(error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'CONTROL_PLANE_WORKER_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
    : 'Unknown worker error';
  return { code, message };
}

function delay(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, milliseconds);
    function done() {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      done();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createRuntime(pool, { runtimeCollectors = false } = {}) {
  const vault = new CoreDpapiCredentialVault();
  const coreStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'meta.encrypted_payload',
  });
  const businessStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'business_platform.encrypted_payload',
  });
  const toolStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'tool_factory.encrypted_payload',
  });
  void coreStore;

  const businessPlatform = new BusinessPlatformService({
    pool,
    encryptedStore: businessStore,
  });
  const businessWorker = new BusinessPlatformWorker({
    pool,
    business: businessPlatform,
  });
  const wms = createWmsRuntime({ pool });
  const tapCredentialProvider = new TapCredentialProvider();
  const credentialSources = [{
    name: 'tiktok_shop',
    watch: watchConfiguredShopTokens,
  }];
  if (wms.tokenManager && typeof wms.tokenManager.watchOnce === 'function') {
    credentialSources.push({
      name: 'wms_boostware',
      watch: () => wms.tokenManager.watchOnce(),
    });
  }
  credentialSources.push({
    name: 'tap_affiliate',
    watch: () => tapCredentialProvider.watchOnce(),
  });
  const credentialWatchdog = new CredentialExpiryWatchdog({
    sources: credentialSources,
  });
  const shopProfiles = new Map();
  const storeProfileResolver = async ({ storeCode }) => {
    if (shopProfiles.has(storeCode)) return shopProfiles.get(storeCode);
    const profile = await resolveAuthorizedShopProfile(pool, storeCode);
    if (!profile) return null;
    shopProfiles.set(storeCode, profile);
    return profile;
  };
  const legacyCredentialBroker = {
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
  const optimizationAuthorizer = new TikTokControlPlaneAuthorizer({
    credentialBroker: legacyCredentialBroker,
    storeProfileResolver,
    appCredentialProvider: async () => getAppCredentials(),
    workerId: 'control-plane-optimization-review',
  });
  const optimizationClient = new ProductOptimizationApiClient({
    authorizeRequest: optimizationAuthorizer.authorizeRequest.bind(
      optimizationAuthorizer,
    ),
  });
  const optimizationReviewService = new OptimizationReviewService({ pool });
  const optimizationReviewWorker = new OptimizationReviewWorker({
    service: optimizationReviewService,
    productClient: optimizationClient,
  });
  const prepareBoostwareToken = async () => wms.tokenManager.getAccessToken();
  const sender = new OfficialToolSender({ prepareBoostwareToken });
  const readback = new OfficialToolReadback({ prepareBoostwareToken });
  const toolFactory = new ToolFactoryService({
    pool,
    encryptedStore: toolStore,
    dispatchSource: new BusinessDispatchSource({
      businessPool: pool,
      businessStore,
    }),
    sender,
    readback,
    mappingVerifier: new PostgresWmsMappingVerifier({ pool }),
    resultReceiver: businessPlatform,
  });
  const operations = new OperationsPlatformService({
    pool,
    businessPlatform,
    handlers: new LocalReadOnlyRecoveryHandlers({
      pool,
      redeliverResults: () => toolFactory.deliverResults(),
    }).handlers(),
  });
  const operationsWorker = new OperationsWorker({ pool, operations });
  const sourcePlatform = new SourcePlatformService({ pool });
  const sourceWorker = new SourcePlatformWorker({ service: sourcePlatform });
  const schedulingPlatform = new SchedulingPlatformService({ pool });
  const schedulingRuntime = runtimeCollectors
    ? new SchedulingPlatformRuntimeService({ pool })
    : null;
  const schedulingWorker = new SchedulingPlatformWorker({
    service: schedulingPlatform,
    ...(schedulingRuntime === null
      ? {}
      : {
        runtimeService: schedulingRuntime,
        executors: createControlledCollectorRegistry({ projectRoot }),
      }),
  });
  const agentPlatform = new AgentPlatformService({ pool });
  const agentWorker = new AgentPlatformWorker({ service: agentPlatform });
  const maintenanceAgent = new DeterministicMaintenanceAgent({
    service: agentPlatform,
    repairs: {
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
      async intelligenceReview() {
        await intelligenceWorker.runOnce();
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
      async optimizationReview() {
        await optimizationReviewWorker.runOnce({
          workerId: 'maintenance-optimization-review',
        });
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async operationsIngest() {
        await operationsWorker.ingestCurrentSignals();
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async operationsHandle() {
        await operationsWorker.runOnce({ ingest: false });
        return { ok: true, resolved: true, externalWrites: 0 };
      },
      async redeliverResults() {
        const result = await toolFactory.deliverResults();
        return {
          ok: true,
          resolved: result.inspected === result.delivered,
          reasonCode: result.inspected === result.delivered
            ? 'RESULT_RECEIPT_REDELIVERED'
            : 'RESULT_RECEIPT_STILL_PENDING',
          externalWrites: 0,
        };
      },
    },
  });
  const chiefOrchestrator = new DeterministicChiefOrchestrator({
    service: agentPlatform,
    maintenanceAgent,
  });
  const intelligence = new IntelligenceService({ pool });
  const intelligenceWorker = new IntelligenceWorker({
    service: intelligence,
    projectRoot,
  });
  const collaborationPlatform = new CollaborationPlatformService({ pool });
  const collaborationWorker = new CollaborationPlatformWorker({
    service: collaborationPlatform,
  });
  const observabilityPlatform = new ObservabilityPlatformService({ pool });
  const observabilityWorker = new ObservabilityPlatformWorker({
    service: observabilityPlatform,
  });
  const health = new ControlPlaneHealth({ pool });
  const runJournal = new ControlPlaneRunJournal({ pool });
  return new ControlPlaneWorker({
    pool,
    businessWorker,
    toolFactory,
    operationsWorker,
    sourceWorker,
    schedulingWorker,
    agentWorker,
    intelligenceWorker,
    collaborationWorker,
    observabilityWorker,
    credentialWatchdog,
    optimizationReviewWorker,
    chiefOrchestrator,
    health,
    runJournal,
  });
}

const stopping = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!stopping.signal.aborted) stopping.abort();
  });
}

const watch = args.has('--watch');
const runtimeCollectors = args.has('--runtime-collectors');
let worker;
let firstRun = true;
try {
  const pool = getPool();
  worker = createRuntime(pool, { runtimeCollectors });
  while (!stopping.signal.aborted && (watch || firstRun)) {
    firstRun = false;
    try {
      const result = await worker.runOnce();
      process.exitCode = result.ok === false ? 1 : 0;
      printJson({ ok: result.ok !== false, result });
    } catch (error) {
      process.exitCode = 1;
      printJson({ ok: false, error: safeError(error) });
      if (!watch) break;
    }
    if (watch && !stopping.signal.aborted) {
      await delay(intervalMs, stopping.signal);
    }
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `control-plane worker failed: ${safeError(error).code}: ${safeError(error).message}\n`,
  );
} finally {
  await closePool();
}
