import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { TapCredentialProvider } from '../tool-factory/tap-credential-provider.mjs';
import {
  TAP_PROMOTION_LINK_TOOL,
  TapAffiliateResponseVerifier,
  TapAffiliateToolSender,
} from '../tool-factory/tap-affiliate-adapter.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';
import {
  WorkflowExecutionRuntime,
} from '../workflow-platform/runtime.mjs';
import {
  createFixedTapExecutors,
} from '../workflow-platform/fixed-tap-executor.mjs';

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

async function main() {
  const pool = getPool();
  const requests = new WorkflowRequestService({ pool });
  const recovered = await requests.recoverExpiredLeases();
  const vault = new CoreDpapiCredentialVault();
  const encryptedStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'tool_factory.encrypted_payload',
  });
  const credentialProvider = new TapCredentialProvider();
  const runtime = new WorkflowExecutionRuntime({
    requests,
    executors: createFixedTapExecutors({
      sender: new TapAffiliateToolSender({
        credentialProvider,
      }),
      verifier: new TapAffiliateResponseVerifier(),
      encryptedStore,
      pool,
    }),
  });
  const toolReady = (await pool.query(
    `SELECT 1
       FROM tool_factory.tool_registry
      WHERE tool_name = $1
        AND registration_status = 'ready'
        AND enabled = true`,
    [TAP_PROMOTION_LINK_TOOL],
  )).rows.length === 1;
  const outcomes = {
    succeeded: 0,
    blocked: 0,
    outcome_unknown: 0,
  };
  const executed = [];
  for (let index = 0; index < (toolReady ? LIMIT : 0); index += 1) {
    const result = await runtime.executeNext({
      workerId: 'tap-link-worker',
      nodeCodes: ['tap.link.generate'],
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
    workerId: 'tap-link-worker',
    nodeCodes: ['tap.link.generate'],
    registrationReady: toolReady,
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
