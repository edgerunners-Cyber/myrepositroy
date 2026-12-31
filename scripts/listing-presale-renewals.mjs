import { closePool, getPool } from '../lib/postgres.mjs';
import {
  ListingPresaleRegistry,
} from '../workflow-platform/listing-presale-registry.mjs';

const ARGUMENTS = process.argv.slice(2);

function value(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

async function main() {
  const registry = new ListingPresaleRegistry({ pool: getPool() });
  const mode = value('mode', 'status');
  const result = mode === 'status'
    ? await registry.list({
      includeStopped: ARGUMENTS.includes('--include-stopped'),
    })
    : mode === 'confirm'
      ? await registry.confirmManualRenewal({
        renewalId: value('renewal-id'),
        actor: value('actor', 'local-owner-27896'),
        reason: value(
          'reason',
          'Manual presale renewal completed in TikTok Shop Seller Center',
        ),
      })
      : null;
  if (!result) throw new Error('mode must be status or confirm');
  const output = mode === 'status'
    ? {
      ok: result.due === 0,
      ...result,
    }
    : result;
  process.stdout.write(`${JSON.stringify(output)}\n`);
  if (output.ok !== true) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
