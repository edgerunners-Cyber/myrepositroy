import { closePool } from '../lib/postgres.mjs';
import { runWmsMaintenance } from '../lib/wms/maintenance.mjs';

function optionValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const triggerSource = optionValue(argv, 'trigger', 'manual');
  const providerCode = optionValue(argv, 'provider', null);
  const maxAgeRaw = optionValue(argv, 'max-age-minutes', null);
  const maxAgeMinutes = maxAgeRaw === null ? null : Number(maxAgeRaw);
  if (
    maxAgeMinutes !== null
    && (!Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes < 1)
  ) {
    throw new Error('--max-age-minutes must be a positive integer');
  }
  const result = await runWmsMaintenance({
    providerCode,
    triggerSource,
    maxAgeMinutes,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  await closePool();
}
