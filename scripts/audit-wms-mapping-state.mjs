import { closePool, getPool } from '../lib/postgres.mjs';
import { auditWmsMappingState } from '../lib/wms/core/mapping-audit.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const result = await auditWmsMappingState({
    pool: getPool(),
    providerCode: optionValue(argv, 'provider-code', 'boostware'),
    sourceAccountId: optionValue(argv, 'source-account-id', null),
    shopId: optionValue(argv, 'shop-id', null),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.stack ?? error?.message ?? String(error)}\n`);
  process.exitCode = 1;
} finally {
  await closePool();
}
