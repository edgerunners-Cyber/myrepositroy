import { sha256Json } from '../lib/domain-crypto.mjs';

function evidence(code) {
  return sha256Json({ schemaVersion: 'operations-source-evidence.v1', code });
}

export class OperationsWorker {
  constructor({ pool, operations }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Operations worker requires PostgreSQL pool');
    }
    if (!operations || typeof operations.receiveSignal !== 'function') {
      throw new Error('Operations worker requires operations service');
    }
    this.pool = pool;
    this.operations = operations;
  }

  async ingestSignal({
    idempotencyKey,
    category,
    sourceSystem,
    code,
    summary,
    observedAt,
    severity,
  }) {
    return this.operations.receiveSignal({
      idempotencyKey,
      category,
      sourceSystem,
      evidence: { code },
      summary,
      observedAt,
      severity,
    });
  }

  async ingestCurrentSignals() {
    const received = [];
    const blocked = (await this.pool.query(
      `SELECT job_id, plan_sha256, created_at
         FROM tool_factory.execution_job
        WHERE status = 'blocked_mapping'
        ORDER BY created_at DESC
        LIMIT 200`,
    )).rows;
    for (const row of blocked) {
      received.push(await this.ingestSignal({
        idempotencyKey: `mapping-blocked:${row.job_id}:${row.plan_sha256}`,
        category: 'mapping_blocked',
        sourceSystem: 'tool_factory',
        code: 'MAPPING_NOT_APPROVED',
        summary: 'Tool dispatch blocked by unapproved mapping',
        observedAt: new Date(row.created_at).toISOString(),
      }));
    }

    const failed = (await this.pool.query(
      `SELECT execution_id, outcome, finished_at
         FROM tool_factory.execution_ledger
        WHERE outcome IN ('outcome_unknown', 'failed_readback')
        ORDER BY finished_at DESC NULLS LAST
        LIMIT 200`,
    )).rows;
    for (const row of failed) {
      const category = row.outcome === 'outcome_unknown'
        ? 'outcome_unknown'
        : 'readback_failed';
      received.push(await this.ingestSignal({
        idempotencyKey: `execution:${row.execution_id}:${row.outcome}`,
        category,
        sourceSystem: 'tool_factory',
        code: row.outcome === 'outcome_unknown'
          ? 'EXTERNAL_WRITE_OUTCOME_UNKNOWN'
          : 'OFFICIAL_READBACK_NOT_CONFIRMED',
        summary: row.outcome === 'outcome_unknown'
          ? 'External write outcome requires safety review'
          : 'Official readback did not confirm external write',
        observedAt: new Date(row.finished_at ?? Date.now()).toISOString(),
        severity: row.outcome === 'outcome_unknown' ? 'critical' : 'error',
      }));
    }

    const undelivered = (await this.pool.query(
      `SELECT result_id, delivery_attempts, created_at
         FROM tool_factory.result_outbox
        WHERE delivered_at IS NULL AND delivery_attempts > 0
        ORDER BY created_at
        LIMIT 200`,
    )).rows;
    for (const row of undelivered) {
      received.push(await this.ingestSignal({
        idempotencyKey: `result-delivery:${row.result_id}`,
        category: 'result_delivery_failed',
        sourceSystem: 'tool_factory',
        code: 'RESULT_RECEIPT_DELIVERY_FAILED',
        summary: 'Tool result receipt delivery needs retry',
        observedAt: new Date(row.created_at).toISOString(),
      }));
    }

    const runs = (await this.pool.query(
      `SELECT run_id, status, started_at, completed_at
         FROM meta.ingestion_run
        WHERE status IN ('failed', 'partial')
          AND started_at > now() - interval '14 days'
        ORDER BY started_at DESC
        LIMIT 200`,
    )).rows;
    for (const row of runs) {
      received.push(await this.ingestSignal({
        idempotencyKey: `collection-run:${row.run_id}:${row.status}`,
        category: 'collection_anomaly',
        sourceSystem: 'data_platform',
        code: row.status === 'partial'
          ? 'COLLECTION_RUN_PARTIAL'
          : 'COLLECTION_RUN_FAILED',
        summary: row.status === 'partial'
          ? 'Collection run completed partially'
          : 'Collection run failed',
        observedAt: new Date(row.completed_at ?? row.started_at).toISOString(),
        severity: row.status === 'partial' ? 'warning' : 'error',
      }));
    }
    return {
      inspected: blocked.length + failed.length + undelivered.length + runs.length,
      signals: received.length,
    };
  }

  async runOnce({ limit = 100, ingest = true } = {}) {
    const ingested = ingest
      ? await this.ingestCurrentSignals()
      : { inspected: 0, signals: 0 };
    const open = (await this.pool.query(
      `SELECT case_id
         FROM operations.case_file
        WHERE status IN ('open', 'recovering')
        ORDER BY created_at
        LIMIT $1`,
      [Math.max(1, Math.min(200, Number(limit) || 100))],
    )).rows;
    const handled = [];
    for (const row of open) {
      handled.push(await this.operations.handleCase(row.case_id));
    }
    return { ingested, handled };
  }
}

export class LocalReadOnlyRecoveryHandlers {
  constructor({ pool, redeliverResults = null }) {
    this.pool = pool;
    this.redeliverResults = redeliverResults;
  }

  async keyFor(caseId) {
    return (await this.pool.query(
      `SELECT s.idempotency_key
         FROM operations.case_file c
         JOIN operations.signal s ON s.signal_id = c.signal_id
        WHERE c.case_id = $1`,
      [caseId],
    )).rows[0]?.idempotency_key;
  }

  async mappingBlocked({ caseId }) {
    const key = await this.keyFor(caseId);
    const match = /^mapping-blocked:([0-9a-f-]{36}):[0-9a-f]{64}$/.exec(key ?? '');
    if (!match) return { healthy: false, evidenceSha256: evidence('MAPPING_CASE_KEY_INVALID'), externalWritePerformed: false };
    const row = (await this.pool.query(
      `SELECT r.delivered_at
         FROM tool_factory.execution_job j
         JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
         JOIN tool_factory.result_outbox r ON r.dispatch_id = i.dispatch_id
        WHERE j.job_id = $1
          AND j.status = 'blocked_mapping'
          AND r.outcome = 'blocked'`,
      [match[1]],
    )).rows[0];
    return {
      healthy: Boolean(row?.delivered_at),
      evidenceSha256: evidence(row?.delivered_at ? 'MAPPING_BLOCK_RECEIPT_CONFIRMED' : 'MAPPING_BLOCK_RECEIPT_PENDING'),
      externalWritePerformed: false,
    };
  }

  async resultDeliveryFailed({ caseId }) {
    const key = await this.keyFor(caseId);
    const match = /^result-delivery:([0-9a-f-]{36})$/.exec(key ?? '');
    if (!match) return { healthy: false, evidenceSha256: evidence('RESULT_CASE_KEY_INVALID'), externalWritePerformed: false };
    let row = (await this.pool.query(
      `SELECT delivered_at FROM tool_factory.result_outbox WHERE result_id = $1`,
      [match[1]],
    )).rows[0];
    if (!row?.delivered_at && typeof this.redeliverResults === 'function') {
      await this.redeliverResults();
      row = (await this.pool.query(
        `SELECT delivered_at FROM tool_factory.result_outbox WHERE result_id = $1`,
        [match[1]],
      )).rows[0];
    }
    return {
      healthy: Boolean(row?.delivered_at),
      evidenceSha256: evidence(row?.delivered_at ? 'RESULT_RECEIPT_REDELIVERED' : 'RESULT_RECEIPT_STILL_PENDING'),
      externalWritePerformed: false,
    };
  }

  async collectionAnomaly({ caseId }) {
    const key = await this.keyFor(caseId);
    const match = /^collection-run:([0-9a-f-]{36}):(failed|partial)$/.exec(key ?? '');
    if (!match) return { healthy: false, evidenceSha256: evidence('COLLECTION_CASE_KEY_INVALID'), externalWritePerformed: false };
    const row = (await this.pool.query(
      `SELECT status FROM meta.ingestion_run WHERE run_id = $1`,
      [match[1]],
    )).rows[0];
    return {
      healthy: row?.status === 'succeeded',
      evidenceSha256: evidence(row?.status === 'succeeded' ? 'COLLECTION_LATER_SUCCEEDED' : 'COLLECTION_STILL_UNHEALTHY'),
      externalWritePerformed: false,
    };
  }

  handlers() {
    return {
      mapping_blocked: (input) => this.mappingBlocked(input),
      result_delivery_failed: (input) => this.resultDeliveryFailed(input),
      collection_anomaly: (input) => this.collectionAnomaly(input),
    };
  }
}
