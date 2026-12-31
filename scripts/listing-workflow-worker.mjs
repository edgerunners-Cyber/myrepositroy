import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { getAppCredentials, getValidTokenForAccount } from './token-manager.mjs';
import {
  resolveAuthorizedShopProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  TikTokControlPlaneAuthorizer,
} from '../workflow-platform/tiktok-control-plane-authorizer.mjs';
import {
  WorkflowOfficialToolReadback,
  WorkflowOfficialToolSender,
} from '../tool-factory/workflow-official-adapters.mjs';
import {
  FIXED_LISTING_NODE_TOOL_MAP,
  createFixedListingExecutors,
} from '../workflow-platform/fixed-node-executors.mjs';
import {
  GlobalSkuIdentityRegistry,
} from '../workflow-platform/sku-registry.mjs';
import {
  ListingPresaleRegistry,
} from '../workflow-platform/listing-presale-registry.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';
import {
  WorkflowExecutionRuntime,
} from '../workflow-platform/runtime.mjs';

const ARGUMENTS = process.argv.slice(2);
const LIMIT = (() => {
  const argument = ARGUMENTS.find((value) => value.startsWith('--limit='));
  if (!argument) return 100;
  const parsed = Number(argument.slice('--limit='.length));
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw new Error('--limit must be an integer from 1 to 1000');
  }
  return parsed;
})();

function createAuthorizer(pool) {
  const profiles = new Map();
  return new TikTokControlPlaneAuthorizer({
    credentialBroker: {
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
    },
    storeProfileResolver: async ({ storeCode }) => {
      if (profiles.has(storeCode)) return profiles.get(storeCode);
      const profile = await resolveAuthorizedShopProfile(pool, storeCode);
      if (profile) profiles.set(storeCode, profile);
      return profile;
    },
    appCredentialProvider: async () => getAppCredentials(),
    workerId: 'listing-workflow-worker',
  });
}

async function main() {
  const pool = getPool();
  const requests = new WorkflowRequestService({ pool });
  const recovered = await requests.recoverExpiredLeases();
  const authorizer = createAuthorizer(pool);
  const authorizeRequest = authorizer.authorizeRequest.bind(authorizer);
  const vault = new CoreDpapiCredentialVault();
  const encryptedStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'tool_factory.encrypted_payload',
  });
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: createFixedListingExecutors({
      sender: new WorkflowOfficialToolSender({ authorizeRequest }),
      readback: new WorkflowOfficialToolReadback({ authorizeRequest }),
      skuRegistry: new GlobalSkuIdentityRegistry({ pool }),
      presaleRegistry: new ListingPresaleRegistry({ pool }),
      encryptedStore,
      pool,
    }),
  });
  const allNodeCodes = Object.keys(FIXED_LISTING_NODE_TOOL_MAP);
  const toolNames = [...new Set(Object.values(FIXED_LISTING_NODE_TOOL_MAP))];
  const readyTools = new Set((await pool.query(
    `SELECT tool_name
       FROM tool_factory.tool_registry
      WHERE tool_name = ANY($1::text[])
        AND registration_status = 'ready'
        AND enabled = true`,
    [toolNames],
  )).rows.map((row) => row.tool_name));
  const nodeCodes = allNodeCodes.filter(
    (nodeCode) => readyTools.has(FIXED_LISTING_NODE_TOOL_MAP[nodeCode]),
  );
  const outcomes = {
    succeeded: 0,
    blocked: 0,
    outcome_unknown: 0,
  };
  const executed = [];
  for (let index = 0; index < (nodeCodes.length > 0 ? LIMIT : 0); index += 1) {
    const result = await runtime.executeNext({
      workerId: 'listing-workflow-worker',
      nodeCodes,
    });
    if (!result) break;
    const state = ['succeeded', 'blocked', 'outcome_unknown'].includes(
      result.state,
    )
      ? result.state
      : 'outcome_unknown';
    outcomes[state] += 1;
    executed.push({
      requestId: result.requestId,
      state: result.state,
      readbackConfirmed: result.readbackConfirmed === true,
      deliveryQueued: result.deliveryQueued === true,
    });
  }
  process.stdout.write(`${JSON.stringify({
    ok: outcomes.outcome_unknown === 0,
    workerId: 'listing-workflow-worker',
    registeredReadyNodeCodes: nodeCodes,
    skippedNodeCodes: allNodeCodes.filter(
      (nodeCode) => !nodeCodes.includes(nodeCode),
    ),
    expiredLeaseRecovery: recovered,
    executed: executed.length,
    outcomes,
    results: executed,
    automaticRetry: false,
    externalWrites: executed.length === 0 ? 0 : null,
  })}\n`);
  if (outcomes.outcome_unknown > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
