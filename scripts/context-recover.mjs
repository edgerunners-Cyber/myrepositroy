import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatContextCheckpointRecovery,
  readContextCheckpoint,
} from '../lib/context-system.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

try {
  const recovery = readContextCheckpoint(projectRoot);
  process.stdout.write(
    `${formatContextCheckpointRecovery(recovery)}\n`,
  );
} catch (error) {
  process.stderr.write(
    `context recovery failed: ${String(error.message ?? error)}\n`,
  );
  process.exitCode = 1;
}
