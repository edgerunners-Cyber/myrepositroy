import crypto from 'node:crypto';

import { closePool, getPool } from '../lib/postgres.mjs';
import {
  getWmsCapabilityOverview,
} from '../lib/wms/capability-overview.mjs';

const USAGE =
  'Usage: npm run wms:capabilities -- [--provider=<provider-code>]';

function parseArguments(argv) {
  let providerCode = null;
  for (const argument of argv) {
    if (argument === '--help') return { help: true, providerCode: null };
    if (!argument.startsWith('--provider=')) {
      throw new Error('WMS capability overview received an unsupported argument');
    }
    if (providerCode !== null) {
      throw new Error('WMS capability provider filter supplied more than once');
    }
    providerCode = argument.slice('--provider='.length);
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(providerCode)) {
      throw new Error('WMS capability provider filter invalid');
    }
  }
  return { help: false, providerCode };
}

function fingerprint(error) {
  return crypto
    .createHash('sha256')
    .update(String(error?.message ?? 'unknown error'))
    .digest('hex')
    .slice(0, 16);
}

let pool = null;
try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
  } else {
    pool = getPool();
    const overview = await getWmsCapabilityOverview({
      pool,
      providerCode: options.providerCode,
    });
    process.stdout.write(`${JSON.stringify(overview)}\n`);
  }
} catch (error) {
  const code =
    typeof error?.code === 'string' && /^[A-Z0-9_.:-]{2,64}$/.test(error.code)
      ? error.code
      : 'WMS_CAPABILITY_OVERVIEW_FAILED';
  process.stderr.write(`${code}:${fingerprint(error)}\n`);
  if (!pool) process.stderr.write(`${USAGE}\n`);
  process.exitCode = 1;
} finally {
  if (pool) await closePool();
}
