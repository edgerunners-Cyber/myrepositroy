import { sha256Json } from '../lib/domain-crypto.mjs';
import { READ_ONLY_RECHECK_POLICY_CODES } from './policies.mjs';

function evidence(code) {
  return sha256Json({ schemaVersion: 'operations-source-evidence.v1', code });
}

const OPERATOR_API_OPERATIONS = Object.freeze([
  'approval.decision',
  'safety_event.action',
  'operator.command',
  'http',
]);
const OPERATOR_REQUEST_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const OPERATOR_ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;

function operatorErrorCode(value) {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 120);
  return OPERATOR_ERROR_CODE.test(normalized)
    ? normalized
    : 'OPERATOR_API_ERROR';
}

function operatorSafeRequestKey(value) {
  return String(value ?? 'none')
    .replace(/[^A-Za-z0-9_.:-]/g, '_')
    .slice(0, 120);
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
    shopId = null,
    code,
    summary,
    observedAt,
    severity,
  }) {
    return this.operations.receiveSignal({
      idempotencyKey,
      category,
      sourceSystem,
      shopId,
      evidence: { code },
      summary,
      observedAt,
      severity,
    });
  }

  async ingestCurrentSignals() {
    const received = [];
    const blocked = (await this.pool.query(
      `SELECT job_id, plan_sha256, created_at, shop_id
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
        shopId: row.shop_id ?? null,
        code: 'MAPPING_NOT_APPROVED',
        summary: 'Tool dispatch blocked by unapproved mapping',
        observedAt: new Date(row.created_at).toISOString(),
      }));
    }

    const failed = (await this.pool.query(
      `SELECT execution_id, outcome, finished_at, shop_id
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
        shopId: row.shop_id ?? null,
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
      `SELECT result_id, delivery_attempts, created_at, shop_id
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
        shopId: row.shop_id ?? null,
        code: 'RESULT_RECEIPT_DELIVERY_FAILED',
        summary: 'Tool result receipt delivery needs retry',
        observedAt: new Date(row.created_at).toISOString(),
      }));
    }

    const workOrderTable = (await this.pool.query(
      `SELECT to_regclass('ops.work_order')::text AS table_name`,
    )).rows[0]?.table_name;
    const workOrders = workOrderTable
      ? (await this.pool.query(
        `SELECT work_order_id::text AS work_order_id,
                dedupe_key, severity, category, title, evidence, detected_at
           FROM ops.work_order
          WHERE status NOT IN ('resolved', 'closed')
            AND category IN (
              'run_failure', 'freshness', 'quality_issue', 'integrity',
              'schema_drift'
            )
          ORDER BY detected_at DESC, work_order_id DESC
          LIMIT 200`,
      )).rows
      : [];
    for (const row of workOrders) {
      const runId = row.evidence?.runId;
      const runStatus = row.evidence?.status;
      const collectionRunKey = (
        /^[0-9a-f-]{36}$/i.test(runId ?? '')
        && ['failed', 'partial'].includes(runStatus)
      )
        ? `collection-run:${runId}:${runStatus}`
        : `collection-work-order:${row.work_order_id}`;
      const runBacked = collectionRunKey.startsWith('collection-run:');
      const workOrderShopId = row.evidence?.shopId ?? row.evidence?.shop_id;
      const shopId = typeof workOrderShopId === 'string'
        && /^\d{1,30}$/.test(workOrderShopId)
        ? workOrderShopId
        : null;
      const severity = runBacked
        ? runStatus === 'partial'
          ? 'warning'
          : 'error'
        : row.severity === 'P0'
          ? 'critical'
          : row.severity === 'P1'
            ? 'error'
            : row.severity === 'P3'
              ? 'info'
              : 'warning';
      received.push(await this.ingestSignal({
        idempotencyKey: collectionRunKey,
        category: 'collection_anomaly',
        sourceSystem: 'data_platform',
        shopId,
        code: runBacked
          ? runStatus === 'partial'
            ? 'COLLECTION_RUN_PARTIAL'
            : 'COLLECTION_RUN_FAILED'
          : `COLLECTION_WORK_ORDER_${row.severity}`,
        summary: runBacked
          ? runStatus === 'partial'
            ? 'Collection run completed partially'
            : 'Collection run failed'
          : `Collection maintenance work order: ${row.category}`,
        observedAt: new Date(
          runBacked
            ? row.evidence?.completedAt
              ?? row.evidence?.startedAt
              ?? row.detected_at
            : row.detected_at,
        ).toISOString(),
        severity,
      }));
    }
    return {
      inspected: blocked.length + failed.length + undelivered.length
        + workOrders.length,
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
           OR (
             status = 'awaiting_human'
             AND policy_code = ANY($2::text[])
           )
        ORDER BY created_at
        LIMIT $1`,
      [
        Math.max(1, Math.min(200, Number(limit) || 100)),
        [...READ_ONLY_RECHECK_POLICY_CODES],
      ],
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
    const workOrderMatch = /^collection-work-order:(\d+)$/.exec(key ?? '');
    if (workOrderMatch) {
      const workOrderTable = (await this.pool.query(
        `SELECT to_regclass('ops.work_order')::text AS table_name`,
      )).rows[0]?.table_name;
      const row = workOrderTable
        ? (await this.pool.query(
          `SELECT status
             FROM ops.work_order
            WHERE work_order_id = $1::bigint`,
          [workOrderMatch[1]],
        )).rows[0]
        : null;
      const healthy = Boolean(
        row && ['resolved', 'closed'].includes(row.status),
      );
      return {
        healthy,
        evidenceSha256: evidence(
          healthy
            ? 'COLLECTION_WORK_ORDER_RESOLVED'
            : 'COLLECTION_WORK_ORDER_STILL_OPEN',
        ),
        externalWritePerformed: false,
      };
    }

    const match = /^collection-run:([0-9a-f-]{36}):(failed|partial)$/.exec(
      key ?? '',
    );
    if (!match) {
      return {
        healthy: false,
        evidenceSha256: evidence('COLLECTION_CASE_KEY_INVALID'),
        externalWritePerformed: false,
      };
    }
    const run = (await this.pool.query(
      `SELECT run_id, status, command, region, started_at, completed_at
         FROM meta.ingestion_run
        WHERE run_id = $1`,
      [match[1]],
    )).rows[0];
    if (run?.status === 'succeeded') {
      return {
        healthy: true,
        evidenceSha256: evidence('COLLECTION_LATER_SUCCEEDED'),
        externalWritePerformed: false,
      };
    }
    const workOrderTable = (await this.pool.query(
      `SELECT to_regclass('ops.work_order')::text AS table_name`,
    )).rows[0]?.table_name;
    if (workOrderTable) {
      const current = (await this.pool.query(
        `SELECT work_order_id::text AS work_order_id
           FROM ops.work_order
          WHERE status NOT IN ('resolved', 'closed')
            AND evidence->>'runId' = $1
          ORDER BY detected_at DESC
          LIMIT 1`,
        [match[1]],
      )).rows[0];
      return {
        healthy: !current,
        evidenceSha256: evidence(
          current
            ? 'COLLECTION_RUN_STILL_HAS_OPEN_WORK_ORDER'
            : 'COLLECTION_WORK_ORDER_SUPERSEDED',
        ),
        externalWritePerformed: false,
      };
    }
    const laterSuccess = (await this.pool.query(
      `SELECT run_id
         FROM meta.ingestion_run
        WHERE status = 'succeeded'
          AND run_id <> $1
          AND command = $2
          AND region = $3
          AND completed_at > $4
        ORDER BY completed_at DESC
        LIMIT 1`,
      [
        match[1],
        run?.command ?? '',
        run?.region ?? '',
        run?.completed_at ?? run?.started_at ?? new Date(0).toISOString(),
      ],
    )).rows[0];
    return {
      healthy: Boolean(laterSuccess),
      evidenceSha256: evidence(
        laterSuccess
          ? 'COLLECTION_LATER_SUCCEEDED'
          : 'COLLECTION_STILL_UNHEALTHY',
      ),
      externalWritePerformed: false,
    };
  }

  async dispatchError({ caseId }) {
    const key = await this.keyFor(caseId);
    if (typeof key !== 'string' || !key.startsWith('operator-api:')) {
      return {
        healthy: false,
        evidenceSha256: evidence('DISPATCH_CASE_KEY_INVALID'),
        externalWritePerformed: false,
      };
    }
    const operation = OPERATOR_API_OPERATIONS.find((candidate) =>
      key.startsWith(`operator-api:${candidate}:`));
    if (!operation) {
      return {
        healthy: false,
        evidenceSha256: evidence('DISPATCH_CASE_OPERATION_INVALID'),
        externalWritePerformed: false,
      };
    }

    const prefix = `operator-api:${operation}:`;
    const candidates = (await this.pool.query(
      `SELECT request_key, status, error_code
         FROM business_platform.operator_request
        WHERE operation = $1
          AND starts_with($2, $3 || request_key || ':')`,
      [operation, key, prefix],
    )).rows;
    const matches = candidates.filter((row) => {
      if (!['processing', 'completed', 'failed'].includes(row.status)) {
        return false;
      }
      if (!OPERATOR_REQUEST_KEY.test(row.request_key ?? '')) return false;
      const safeKey = operatorSafeRequestKey(row.request_key);
      const expectedPrefix = `${prefix}${safeKey}:`;
      if (!key.startsWith(expectedPrefix)) return false;
      const signalCode = key.slice(expectedPrefix.length);
      if (!OPERATOR_ERROR_CODE.test(signalCode)) return false;
      if (row.status === 'failed') {
        return row.error_code === operatorErrorCode(signalCode);
      }
      return row.error_code === null || row.error_code === undefined;
    });

    if (matches.length !== 1) {
      return {
        healthy: false,
        evidenceSha256: evidence(
          matches.length > 1
            ? 'DISPATCH_CASE_BINDING_AMBIGUOUS'
            : 'OPERATOR_REQUEST_BINDING_MISSING',
        ),
        externalWritePerformed: false,
      };
    }
    const request = matches[0];
    if (request.status === 'completed') {
      return {
        healthy: true,
        evidenceSha256: evidence('OPERATOR_REQUEST_COMPLETED'),
        externalWritePerformed: false,
      };
    }
    if (request.status === 'failed') {
      const abandoned = request.error_code === 'OPERATOR_REQUEST_ABANDONED';
      return {
        healthy: !abandoned,
        evidenceSha256: evidence(
          abandoned
            ? 'OPERATOR_REQUEST_ABANDONED_REQUIRES_NEW_KEY'
            : 'OPERATOR_REQUEST_FAILED_TERMINAL',
        ),
        externalWritePerformed: false,
      };
    }
    return {
      healthy: false,
      evidenceSha256: evidence('OPERATOR_REQUEST_STILL_PROCESSING'),
      externalWritePerformed: false,
    };
  }

  handlers() {
    return {
      mapping_blocked: (input) => this.mappingBlocked(input),
      result_delivery_failed: (input) => this.resultDeliveryFailed(input),
      collection_anomaly: (input) => this.collectionAnomaly(input),
      dispatch_error: (input) => this.dispatchError(input),
    };
  }
}
