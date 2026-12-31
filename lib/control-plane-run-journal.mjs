import crypto from 'node:crypto';

const STATUSES = new Set(['succeeded', 'degraded', 'failed']);
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;

function safeErrorCode(error, fallback) {
  const candidate = typeof error?.code === 'string'
    ? error.code
    : fallback;
  return ERROR_CODE.test(candidate) ? candidate : fallback;
}

export class ControlPlaneRunJournal {
  constructor({ pool, id = () => crypto.randomUUID() }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Control-plane run journal requires PostgreSQL pool');
    }
    if (typeof id !== 'function') {
      throw new Error('Control-plane run journal id generator invalid');
    }
    this.pool = pool;
    this.id = id;
  }

  async start(startedAt = new Date()) {
    const runId = this.id();
    await this.pool.query(
      `INSERT INTO ops.control_plane_worker_run (
           run_id, started_at, status, stage_ms, stage_failures
       )
       VALUES ($1, $2, 'running', '{}'::jsonb, '[]'::jsonb)`,
      [runId, startedAt],
    );
    return { runId };
  }

  async recoverOrphaned({ recoveredAt = new Date() } = {}) {
    const rows = (await this.pool.query(
      `UPDATE ops.control_plane_worker_run
          SET status = 'failed',
              finished_at = $1,
              stage_failures = stage_failures || jsonb_build_array(
                  jsonb_build_object(
                      'stage', 'runJournal',
                      'code', 'CONTROL_PLANE_RUN_INTERRUPTED'
                  )
              )
        WHERE status = 'running'
        RETURNING run_id`,
      [recoveredAt],
    )).rows;
    return {
      recovered: rows.length,
      errorCode: 'CONTROL_PLANE_RUN_INTERRUPTED',
      automaticRetry: false,
    };
  }

  async finish({
    runId,
    status,
    stageMs,
    stageFailures,
    finishedAt = new Date(),
  }) {
    if (typeof runId !== 'string' || !runId) {
      throw new Error('Control-plane run id invalid');
    }
    if (!STATUSES.has(status)) {
      throw new Error('Control-plane run journal status invalid');
    }
    if (
      stageMs === null
      || typeof stageMs !== 'object'
      || Array.isArray(stageMs)
    ) {
      throw new Error('Control-plane run journal stage timings invalid');
    }
    if (!Array.isArray(stageFailures)) {
      throw new Error('Control-plane run journal failures invalid');
    }
    const safeStageMs = Object.fromEntries(
      Object.entries(stageMs).map(([name, milliseconds]) => [
        name,
        Number.isFinite(milliseconds) && milliseconds >= 0
          ? Math.round(milliseconds * 1000) / 1000
          : 0,
      ]),
    );
    const safeFailures = stageFailures.map((failure) => ({
      stage: typeof failure?.stage === 'string'
        ? failure.stage.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80)
        : 'unknown',
      code: safeErrorCode(
        { code: failure?.code },
        'CONTROL_PLANE_STAGE_FAILED',
      ),
    }));
    await this.pool.query(
      `UPDATE ops.control_plane_worker_run
          SET finished_at = $2,
              status = $3,
              stage_ms = $4::jsonb,
              stage_failures = $5::jsonb
        WHERE run_id = $1
          AND status = 'running'`,
      [
        runId,
        finishedAt,
        status,
        JSON.stringify(safeStageMs),
        JSON.stringify(safeFailures),
      ],
    );
  }
}

export function safeControlPlaneErrorCode(error, fallback = 'CONTROL_PLANE_STAGE_FAILED') {
  return safeErrorCode(error, fallback);
}
