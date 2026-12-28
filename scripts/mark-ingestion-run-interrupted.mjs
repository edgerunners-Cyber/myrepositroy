import { closePool, getPool } from '../lib/postgres.mjs';
import { finishRun } from '../lib/manifest-registry.mjs';

const runId = process.argv[2];

if (!runId) {
  process.stderr.write(
    'Usage: node scripts/mark-ingestion-run-interrupted.mjs <run-id>\n',
  );
  process.exitCode = 2;
} else {
  try {
    const before = await getPool().query(
      `SELECT status, completed_at, error_message
       FROM meta.ingestion_run
       WHERE run_id = $1`,
      [runId],
    );
    if (before.rowCount !== 1) {
      throw new Error(`Ingestion run not found: ${runId}`);
    }

    if (before.rows[0].status === 'running') {
      await finishRun({
        runId,
        status: 'failed',
        errorMessage:
          'Collector interrupted after non-progressing identity pagination run',
        metadata: {
          interrupted_by_operator: true,
          reason: 'non_progressing_identity_cursor',
        },
      });
    }

    const after = await getPool().query(
      `SELECT run_id, status, completed_at, error_message
       FROM meta.ingestion_run
       WHERE run_id = $1`,
      [runId],
    );
    process.stdout.write(`${JSON.stringify(after.rows[0])}\n`);
  } finally {
    await closePool();
  }
}
