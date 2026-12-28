import { ControlPlaneHealth } from '../lib/control-plane-health.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

let exitCode = 0;
try {
  const health = new ControlPlaneHealth({ pool: getPool() });
  process.stdout.write(`${JSON.stringify(await health.snapshot())}\n`);
} catch (error) {
  exitCode = 1;
  process.stderr.write(
    `control-plane status failed: ${
      typeof error?.code === 'string'
        ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
        : 'CONTROL_PLANE_STATUS_FAILED'
    }\n`,
  );
} finally {
  await closePool();
}
process.exitCode = exitCode;
