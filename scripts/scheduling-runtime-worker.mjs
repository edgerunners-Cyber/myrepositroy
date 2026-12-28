import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import { createControlledCollectorRegistry } from '../scheduling-platform/executors.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';

const args = new Set(process.argv.slice(2));
const unknownArgs = [...args].filter((argument) => argument !== '--once');
if (unknownArgs.length > 0) {
  process.stderr.write(`Unknown argument: ${unknownArgs[0]}\n`);
  process.exit(2);
}

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function safeError(error) {
  const code = typeof error?.code === 'string'
    ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
    : 'SCHEDULING_RUNTIME_WORKER_FAILED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
    : 'Unknown scheduling runtime error';
  return { code, message };
}

process.exitCode = 0;
try {
  const pool = getPool();
  const service = new SchedulingPlatformService({ pool });
  const runtimeService = new SchedulingPlatformRuntimeService({ pool });
  const worker = new SchedulingPlatformWorker({
    service,
    runtimeService,
    executors: createControlledCollectorRegistry({ projectRoot }),
  });
  const result = await worker.runOnce();
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `scheduling runtime worker failed: ${safeError(error).code}: `
    + `${safeError(error).message}\n`,
  );
} finally {
  await closePool();
}
