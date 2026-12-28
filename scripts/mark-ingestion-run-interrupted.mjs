import { closePool, getPool } from '../lib/postgres.mjs';
import { finishRun } from '../lib/manifest-registry.mjs';

const runId = process.argv[2];
const reasonArg = process.argv.find((argument) =>
  argument.startsWith('--reason='),
);
const reason = reasonArg ? reasonArg.slice('--reason='.length) : null;
const interruptions = new Map([
  [
    'identity_cursor_no_progress',
    {
      errorMessage:
        'Collector interrupted after non-progressing identity pagination run',
      metadata: {
        interrupted_by_operator: true,
        reason: 'non_progressing_identity_cursor',
      },
    },
  ],
  [
    'process_missing_after_restart',
    {
      errorMessage:
        'Collector marked interrupted: no local process remains after restart',
      metadata: {
        interrupted_by_operator: true,
        reason: 'process_missing_after_restart',
      },
    },
  ],
  [
    'duplicate_run_cancelled',
    {
      errorMessage:
        'Collector cancelled after a duplicate concurrent identity run completed',
      metadata: {
        interrupted_by_operator: true,
        reason: 'duplicate_concurrent_run_cancelled',
      },
    },
  ],
]);

if (!runId || !interruptions.has(reason)) {
  process.stderr.write(
    'Usage: node scripts/mark-ingestion-run-interrupted.mjs <run-id> ' +
      `--reason=<${[...interruptions.keys()].join('|')}>\n`,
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
      const interruption = interruptions.get(reason);
      await finishRun({
        runId,
        status: 'failed',
        errorMessage: interruption.errorMessage,
        metadata: interruption.metadata,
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
