import { closePool, getPool } from '../lib/postgres.mjs';
import {
  WMS_FULFILLMENT_RECONCILIATION_KINDS,
  WmsReconciliationService,
} from '../lib/wms/core/reconciliation-service.mjs';
import { findEnabledWmsContext } from '../lib/wms/operations.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const kind = optionValue(argv, 'kind', 'inventory');
  const allowedKinds = [
    'inventory',
    ...WMS_FULFILLMENT_RECONCILIATION_KINDS,
    'all',
  ];
  if (!allowedKinds.includes(kind)) {
    throw new Error(`--kind must be one of: ${allowedKinds.join(', ')}`);
  }
  const maxAgeRaw = optionValue(argv, 'max-age-minutes', null);
  const maxAge = maxAgeRaw === null ? null : Number(maxAgeRaw);
  if (maxAge !== null && (!Number.isSafeInteger(maxAge) || maxAge < 1)) {
    throw new Error('--max-age-minutes must be a positive integer');
  }
  const pool = getPool();
  try {
    const defaults = await findEnabledWmsContext(pool, {
      providerCode: optionValue(argv, 'provider-code', 'boostware'),
      sourceAccountId: optionValue(argv, 'source-account-id', null),
      shopId: optionValue(argv, 'shop-id', null),
    });
    const service = new WmsReconciliationService({ pool });
    const binding = {
      shopId: optionValue(argv, 'shop-id', defaults.shopId),
      sourceAccountId: optionValue(
        argv,
        'source-account-id',
        defaults.sourceAccountId,
      ),
      providerCode: defaults.providerCode,
      maxAgeMinutes: maxAge,
    };
    if (kind === 'inventory') {
      const output = await service.runInventory(binding);
      process.stdout.write(`${JSON.stringify(output)}\n`);
      return;
    }
    const kinds = kind === 'all'
      ? ['inventory', ...WMS_FULFILLMENT_RECONCILIATION_KINDS]
      : [kind];
    const runs = [];
    for (const selectedKind of kinds) {
      const output = selectedKind === 'inventory'
        ? await service.runInventory(binding)
        : await service.runFulfillment({
          ...binding,
          kind: selectedKind,
        });
      runs.push(output);
    }
    const output = runs.length === 1
      ? runs[0]
      : { ok: runs.every((run) => run.ok), runs };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } finally {
    await closePool();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
