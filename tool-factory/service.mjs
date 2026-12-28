import crypto from 'node:crypto';
import {
  assertSha256,
  jsonBytes,
  sha256Bytes,
  sha256Json,
} from '../lib/domain-crypto.mjs';
import {
  mappingRequirements,
  toolPlanSha256,
  validateToolName,
  validateToolPlan,
} from '../lib/control-plane-contracts.mjs';

const TERMINAL = new Set([
  'succeeded',
  'rejected',
  'outcome_unknown',
  'failed_readback',
]);

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireUuid(value, label) {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value.toLowerCase();
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original tool-factory error.
    }
    throw error;
  } finally {
    client.release();
  }
}

function encodedPayload(payload) {
  return Buffer.from(JSON.stringify(payload));
}

function decodeFrozenPlan(bytes) {
  const frozen = JSON.parse(Buffer.from(bytes).toString('utf8'));
  const toolName = validateToolName(frozen.toolName);
  const plan = validateToolPlan(toolName, frozen.plan);
  return { toolName, plan };
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  const normalized = value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120);
  return normalized || fallback;
}

function normalizedSenderResult(value) {
  if (!plainObject(value)) {
    return { kind: 'unknown', errorCode: 'SENDER_RESULT_INVALID' };
  }
  if (!['accepted', 'rejected', 'unknown'].includes(value.kind)) {
    return { kind: 'unknown', errorCode: 'SENDER_RESULT_INVALID' };
  }
  return {
    kind: value.kind,
    httpStatus: Number.isInteger(value.httpStatus) ? value.httpStatus : null,
    apiCode: Number.isInteger(value.apiCode) ? value.apiCode : null,
    responseBytes: Buffer.isBuffer(value.responseBytes)
      ? value.responseBytes
      : null,
    errorCode: value.errorCode
      ? safeCode(value.errorCode, 'UNCLASSIFIED')
      : null,
  };
}

export class PostgresWmsMappingVerifier {
  constructor({ pool }) {
    this.pool = pool;
  }

  async verify(toolName, plan) {
    const requirements = mappingRequirements(toolName, plan);
    const missing = [];
    for (const requirement of requirements) {
      const result = await this.pool.query(
        `SELECT 1
           FROM wms.external_record_link
          WHERE shop_id = $1
            AND left_domain = 'wms'
            AND left_record_type = $2
            AND left_record_key = $3
            AND right_domain = 'tiktok'
            AND right_record_type = $4
            AND right_record_key = $5
            AND status = 'approved'
            AND valid_from <= now()
            AND (valid_to IS NULL OR valid_to > now())
          LIMIT 1`,
        [
          plan.shopId,
          requirement.leftRecordType,
          requirement.leftRecordKey,
          requirement.rightRecordType,
          requirement.rightRecordKey,
        ],
      );
      if (result.rows.length !== 1) {
        missing.push(`${requirement.leftRecordType}:${requirement.leftRecordKey}`);
      }
    }
    return { ok: missing.length === 0, missing };
  }
}

export class BusinessDispatchSource {
  constructor({ businessPool, businessStore }) {
    if (!businessPool || typeof businessPool.query !== 'function') {
      throw new Error('Business dispatch source requires PostgreSQL pool');
    }
    if (!businessStore || typeof businessStore.read !== 'function') {
      throw new Error('Business dispatch source requires business store');
    }
    this.businessPool = businessPool;
    this.businessStore = businessStore;
  }

  async listQueued(limit = 50) {
    const queued = await this.businessPool.query(
      `SELECT dispatch_id, card_id, card_sha256, payload_id
         FROM business_platform.dispatch_outbox
        WHERE status = 'queued'
        ORDER BY created_at
        LIMIT $1`,
      [Math.max(1, Math.min(100, Number(limit) || 50))],
    );
    const dispatches = [];
    for (const row of queued.rows) {
      const bytes = await this.businessStore.read(
        this.businessPool,
        row.payload_id,
      );
      const payload = JSON.parse(bytes.toString('utf8'));
      if (
        payload.dispatchId !== String(row.dispatch_id) ||
        payload.cardId !== String(row.card_id) ||
        payload.cardSha256 !== row.card_sha256
      ) {
        throw new Error('Business dispatch row binding mismatch');
      }
      dispatches.push(payload);
    }
    return dispatches;
  }

  async claim(client, dispatchId, claimedAt) {
    if (!client || typeof client.query !== 'function') {
      throw new Error('Business dispatch claim requires a transaction client');
    }
    const normalizedId = requireUuid(dispatchId, 'dispatchId');
    const at = new Date(claimedAt);
    if (Number.isNaN(at.getTime())) {
      throw new Error('Business dispatch claimedAt invalid');
    }
    const claimed = await client.query(
      `UPDATE business_platform.dispatch_outbox
          SET status = 'claimed',
              claimed_at = COALESCE(claimed_at, $2)
        WHERE dispatch_id = $1
          AND status = 'queued'
        RETURNING status, claimed_at`,
      [normalizedId, at],
    );
    if (claimed.rows.length === 1) {
      return {
        claimed: true,
        status: claimed.rows[0].status,
        claimedAt: new Date(claimed.rows[0].claimed_at).toISOString(),
      };
    }
    const current = await client.query(
      `SELECT status, claimed_at
         FROM business_platform.dispatch_outbox
        WHERE dispatch_id = $1`,
      [normalizedId],
    );
    if (current.rows.length !== 1) {
      throw new Error('Business dispatch not found while claiming');
    }
    return {
      claimed: false,
      status: current.rows[0].status,
      claimedAt: current.rows[0].claimed_at === null
        ? null
        : new Date(current.rows[0].claimed_at).toISOString(),
    };
  }
}

export class ToolFactoryService {
  constructor({
    pool,
    encryptedStore,
    dispatchSource,
    sender,
    readback,
    mappingVerifier,
    resultReceiver,
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Tool factory requires PostgreSQL pool');
    }
    if (!encryptedStore || typeof encryptedStore.save !== 'function') {
      throw new Error('Tool factory requires its encrypted payload store');
    }
    if (
      !dispatchSource
      || typeof dispatchSource.listQueued !== 'function'
      || typeof dispatchSource.claim !== 'function'
    ) {
      throw new Error('Tool factory requires business dispatch source');
    }
    if (!sender || typeof sender.send !== 'function') {
      throw new Error('Tool factory requires single-attempt sender');
    }
    if (!readback || typeof readback.read !== 'function') {
      throw new Error('Tool factory requires official readback adapter');
    }
    if (!mappingVerifier || typeof mappingVerifier.verify !== 'function') {
      throw new Error('Tool factory requires WMS mapping verifier');
    }
    if (!resultReceiver || typeof resultReceiver.receiveToolResult !== 'function') {
      throw new Error('Tool factory requires result receiver');
    }
    this.pool = pool;
    this.encryptedStore = encryptedStore;
    this.dispatchSource = dispatchSource;
    this.sender = sender;
    this.readback = readback;
    this.mappingVerifier = mappingVerifier;
    this.resultReceiver = resultReceiver;
    this.clock = clock;
    this.id = id;
  }

  async audit(client, { entityType, entityId, eventCode, metadata = {} }) {
    await client.query(
      `INSERT INTO tool_factory.audit_event (
           entity_type, entity_id, event_code, actor_role, metadata
       )
       VALUES ($1, $2, $3, 'tool_factory', $4::jsonb)`,
      [entityType, entityId, eventCode, metadata],
    );
  }

  async setRegistrationStatus({ toolName, status, reason }) {
    validateToolName(toolName);
    const allowed = new Set(['proposed', 'ready', 'disabled', 'retired']);
    if (!allowed.has(status)) throw new Error('Tool registration status invalid');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 300) {
      throw new Error('Tool registration reason invalid');
    }
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query(
        `SELECT registration_status
           FROM tool_factory.tool_registry
          WHERE tool_name = $1
          FOR UPDATE`,
        [toolName],
      )).rows[0];
      if (!current) throw new Error('Tool is not registered');
      const validTransitions = {
        proposed: ['ready', 'disabled'],
        ready: ['disabled', 'retired'],
        disabled: ['ready', 'retired'],
        retired: [],
      };
      if (
        current.registration_status !== status &&
        !validTransitions[current.registration_status].includes(status)
      ) {
        throw new Error('Tool registration transition invalid');
      }
      await client.query(
        `UPDATE tool_factory.tool_registry
            SET registration_status = $2,
                enabled = ($2 = 'ready'),
                registration_updated_at = now()
          WHERE tool_name = $1`,
        [toolName, status],
      );
      await this.audit(client, {
        entityType: 'tool_registry',
        entityId: toolName,
        eventCode: `registration_${status}`,
        metadata: {
          previousStatus: current.registration_status,
          reasonSha256: sha256Bytes(Buffer.from(reason)),
        },
      });
      return { toolName, status };
    });
  }

  async receiveDispatch(dispatch) {
    if (!plainObject(dispatch)) throw new Error('Dispatch must be an object');
    const dispatchId = requireUuid(dispatch.dispatchId, 'dispatchId');
    const cardId = requireUuid(dispatch.cardId, 'cardId');
    assertSha256(dispatch.cardSha256, 'dispatch card hash');
    assertSha256(dispatch.planSha256, 'dispatch plan hash');
    if (dispatch.schemaVersion !== 'business-dispatch.v1') {
      throw new Error('Dispatch schema version invalid');
    }
    const toolName = validateToolName(dispatch.toolName);
    const plan = validateToolPlan(toolName, dispatch.plan);
    if (toolPlanSha256(toolName, plan) !== dispatch.planSha256) {
      throw new Error('Dispatch plan hash mismatch');
    }
    if (!plainObject(dispatch.approval)) {
      throw new Error('Dispatch approval missing');
    }
    const approvalId = requireUuid(
      dispatch.approval.approvalId,
      'dispatch approvalId',
    );
    let approvalSha;
    try {
      approvalSha = assertSha256(
        dispatch.approval.approvalSha256,
        'dispatch approval hash',
      );
    } catch (error) {
      throw new Error(
        `Dispatch approval hash invalid: ${error.message}`,
      );
    }

    const receivedAt = new Date(this.clock());
    return inTransaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT inbox_id, status
           FROM tool_factory.dispatch_inbox
          WHERE dispatch_id = $1`,
        [dispatchId],
      )).rows[0];
      if (existing) {
        return { inboxId: existing.inbox_id, duplicate: true };
      }
      const claimState = await this.dispatchSource.claim(
        client,
        dispatchId,
        receivedAt,
      );
      if (claimState.status !== 'claimed') {
        const committed = (await client.query(
          `SELECT inbox_id, status
             FROM tool_factory.dispatch_inbox
            WHERE dispatch_id = $1`,
          [dispatchId],
        )).rows[0];
        if (committed) {
          return { inboxId: committed.inbox_id, duplicate: true };
        }
        throw new Error(
          `Business dispatch is not claimable: ${claimState.status}`,
        );
      }

      const registry = (await client.query(
        `SELECT registration_status
           FROM tool_factory.tool_registry
          WHERE tool_name = $1`,
        [toolName],
      )).rows[0];
      if (!registry || registry.registration_status !== 'ready') {
        throw new Error('Tool is not ready for dispatch');
      }
      const mapping = await this.mappingVerifier.verify(toolName, plan);
      const storedDispatch = await this.encryptedStore.save(client, {
        sourceDomain: 'business_dispatch',
        sourceAccountRef: plan.shopId,
        dataset: 'business.dispatch',
        operationId: 'dispatch.receive',
        sourceRef: dispatchId,
        fetchedAt: receivedAt.toISOString(),
        bytes: jsonBytes(dispatch),
      });
      const storedPlan = await this.encryptedStore.save(client, {
        sourceDomain: 'tool_plan',
        sourceAccountRef: plan.shopId,
        dataset: `tool.plan.${toolName}`,
        operationId: 'tool.plan.freeze',
        sourceRef: dispatch.planSha256,
        fetchedAt: receivedAt.toISOString(),
        bytes: jsonBytes({ toolName, plan }),
      });
      const inboxId = this.id();
      await client.query(
        `INSERT INTO tool_factory.dispatch_inbox (
             inbox_id, dispatch_id, card_id, card_sha256, payload_id,
             status, shop_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          inboxId,
          dispatchId,
          cardId,
          dispatch.cardSha256,
          storedDispatch.payloadId,
          mapping.ok ? 'queued' : 'blocked',
          plan.shopId,
        ],
      );
      const jobId = this.id();
      const status = mapping.ok ? 'approved' : 'blocked_mapping';
      await client.query(
        `INSERT INTO tool_factory.execution_job (
             job_id, inbox_id, tool_name, card_id, card_sha256,
             plan_sha256, plan_payload_id, approval_request_id,
             approval_sha256, status, shop_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          jobId,
          inboxId,
          toolName,
          cardId,
          dispatch.cardSha256,
          dispatch.planSha256,
          storedPlan.payloadId,
          approvalId,
          approvalSha,
          status,
          plan.shopId,
        ],
      );
      await this.audit(client, {
        entityType: 'execution_job',
        entityId: jobId,
        eventCode: mapping.ok ? 'job_approved_for_claim' : 'job_blocked_mapping',
        metadata: {
          dispatchId,
          toolName,
          missingMappingCount: mapping.missing.length,
        },
      });
      if (!mapping.ok) {
        await client.query(
          `INSERT INTO tool_factory.result_outbox (
               result_id, execution_id, dispatch_id, outcome
           )
           VALUES ($1, NULL, $2, 'blocked')`,
          [this.id(), dispatchId],
        );
      }
      return {
        inboxId,
        jobId,
        duplicate: false,
        status,
        missingMappings: mapping.missing,
      };
    });
  }

  async receiveQueuedDispatches(limit = 50) {
    const queued = await this.dispatchSource.listQueued(limit);
    const results = [];
    for (const dispatch of queued) {
      results.push(await this.receiveDispatch(dispatch));
    }
    return results;
  }

  async refreshMappingBlocks(limit = 100) {
    const rows = (await this.pool.query(
      `SELECT job_id
         FROM tool_factory.execution_job
        WHERE status = 'blocked_mapping'
          AND NOT EXISTS (
              SELECT 1
                FROM tool_factory.result_outbox r
                JOIN tool_factory.dispatch_inbox i
                  ON i.dispatch_id = r.dispatch_id
               WHERE i.inbox_id = execution_job.inbox_id
          )
        ORDER BY created_at
        LIMIT $1`,
      [Math.max(1, Math.min(500, Number(limit) || 100))],
    )).rows;
    return { inspected: rows.length, released: 0 };
  }

  async claimNext() {
    return inTransaction(this.pool, async (client) => {
      while (true) {
        const job = (await client.query(
          `SELECT j.*
             FROM tool_factory.execution_job j
             JOIN tool_factory.tool_registry r
               ON r.tool_name = j.tool_name
            WHERE j.status = 'approved'
              AND r.registration_status = 'ready'
            ORDER BY j.created_at
            FOR UPDATE OF j SKIP LOCKED
            LIMIT 1`,
        )).rows[0];
        if (!job) return null;

        const frozen = decodeFrozenPlan(
          await this.encryptedStore.read(client, job.plan_payload_id),
        );
        if (
          frozen.toolName !== job.tool_name
          || toolPlanSha256(frozen.toolName, frozen.plan) !== job.plan_sha256
        ) {
          throw new Error('Claimed tool plan integrity mismatch');
        }
        if (job.shop_id !== null && job.shop_id !== frozen.plan.shopId) {
          throw new Error('Claimed tool plan shop scope mismatch');
        }
        const mapping = await this.mappingVerifier.verify(
          frozen.toolName,
          frozen.plan,
        );
        if (!mapping.ok) {
          await client.query(
            `UPDATE tool_factory.execution_job
                SET status = 'blocked_mapping', updated_at = now()
              WHERE job_id = $1`,
            [job.job_id],
          );
          await client.query(
            `UPDATE tool_factory.dispatch_inbox
                SET status = 'blocked'
              WHERE inbox_id = $1`,
            [job.inbox_id],
          );
          await client.query(
            `INSERT INTO tool_factory.result_outbox (
                 result_id, execution_id, dispatch_id, outcome
             )
             SELECT $1, NULL, dispatch_id, 'blocked'
               FROM tool_factory.dispatch_inbox
              WHERE inbox_id = $2
             ON CONFLICT (dispatch_id) DO NOTHING`,
            [this.id(), job.inbox_id],
          );
          await this.audit(client, {
            entityType: 'execution_job',
            entityId: String(job.job_id),
            eventCode: 'execution_blocked_mapping_at_claim',
            metadata: {
              toolName: job.tool_name,
              missingMappingCount: mapping.missing.length,
              externalWritePerformed: false,
            },
          });
          continue;
        }

        const executionId = this.id();
        const startedAt = new Date(this.clock());
        await client.query(
          `UPDATE tool_factory.execution_job
              SET status = 'dispatching', updated_at = now()
            WHERE job_id = $1`,
          [job.job_id],
        );
        await client.query(
          `INSERT INTO tool_factory.execution_ledger (
               execution_id, job_id, dispatch_started_at, outcome, shop_id
           )
           VALUES ($1, $2, $3, 'dispatching', $4)`,
          [executionId, job.job_id, startedAt, job.shop_id ?? frozen.plan.shopId],
        );
        await this.audit(client, {
          entityType: 'execution_ledger',
          entityId: executionId,
          eventCode: 'execution_claimed',
          metadata: {
            jobId: String(job.job_id),
            toolName: job.tool_name,
            maximumAttempts: 1,
          },
        });
        return {
          executionId,
          jobId: job.job_id,
          inboxId: job.inbox_id,
          toolName: job.tool_name,
          shopId: job.shop_id ?? frozen.plan.shopId,
          planSha256: job.plan_sha256,
          planPayloadId: job.plan_payload_id,
          approvalRequestId: job.approval_request_id,
        };
      }
    });
  }

  async executeClaimed(claim) {
    const frozen = decodeFrozenPlan(
      await this.encryptedStore.read(this.pool, claim.planPayloadId),
    );
    const { toolName, plan } = frozen;
    if (
      toolName !== claim.toolName ||
      toolPlanSha256(toolName, plan) !== claim.planSha256
    ) {
      throw new Error('Claimed tool plan integrity mismatch');
    }
    if (claim.shopId && claim.shopId !== plan.shopId) {
      throw new Error('Claimed tool plan shop scope mismatch');
    }

    let outcome;
    let readbackBytes = null;
    let sent = null;
    let errorCode = null;
    let mapping;
    try {
      mapping = await this.mappingVerifier.verify(toolName, plan);
    } catch (error) {
      mapping = null;
      outcome = 'blocked';
      errorCode = safeCode(error?.code, 'MAPPING_PRECHECK_FAILED');
    }
    if (mapping && !mapping.ok) {
      outcome = 'blocked';
      errorCode = 'MAPPING_NOT_APPROVED_BEFORE_SEND';
    } else if (mapping?.ok) {
      try {
        sent = normalizedSenderResult(await this.sender.send({ toolName, plan }));
      } catch (error) {
        sent = {
          kind: 'unknown',
          errorCode: safeCode(error?.code, 'TRANSPORT_OR_SENDER_EXCEPTION'),
          httpStatus: null,
          apiCode: null,
          responseBytes: null,
        };
      }
      errorCode = sent.errorCode;
      if (sent.kind === 'rejected') {
        outcome = 'rejected';
      } else if (sent.kind === 'unknown') {
        outcome = 'outcome_unknown';
      } else {
        try {
          const checked = await this.readback.read({ toolName, plan, sent });
          if (!plainObject(checked) || checked.confirmed !== true) {
            outcome = 'failed_readback';
            errorCode = 'OFFICIAL_READBACK_NOT_CONFIRMED';
          } else {
            outcome = 'succeeded';
            readbackBytes = checked.rawBytes
              ? Buffer.from(checked.rawBytes)
              : encodedPayload(checked.payload ?? {});
          }
        } catch (error) {
          outcome = 'failed_readback';
          errorCode = safeCode(error?.code, 'OFFICIAL_READBACK_FAILED');
        }
      }
    }

    await inTransaction(this.pool, async (client) => {
      const responseSaved = sent?.responseBytes
        ? await this.encryptedStore.save(client, {
          sourceDomain: 'tool_response',
          sourceAccountRef: plan.shopId,
          dataset: `tool.response.${toolName}`,
          operationId: 'external.write.response',
          sourceRef: claim.executionId,
          fetchedAt: new Date(this.clock()).toISOString(),
          bytes: sent.responseBytes,
        })
        : null;
      const readbackSaved = readbackBytes
        ? await this.encryptedStore.save(client, {
          sourceDomain: 'tool_readback',
          sourceAccountRef: plan.shopId,
          dataset: `tool.readback.${toolName}`,
          operationId: 'official.readback',
          sourceRef: claim.executionId,
          fetchedAt: new Date(this.clock()).toISOString(),
          bytes: readbackBytes,
        })
        : null;
      const responseSha = responseSaved?.payloadSha256 ?? null;
      const jobStatus = outcome === 'blocked' ? 'blocked_mapping' : outcome;
      const inboxStatus = outcome === 'succeeded'
        ? 'completed'
        : outcome === 'blocked'
          ? 'blocked'
          : 'failed';
      await client.query(
        `UPDATE tool_factory.execution_ledger
            SET finished_at = now(),
                outcome = $2,
                http_status = $3,
                api_code = $4,
                response_payload_id = $5,
                readback_payload_id = $6,
                error_code = $7
          WHERE execution_id = $1 AND outcome = 'dispatching'`,
        [
          claim.executionId,
          outcome,
          sent?.httpStatus ?? null,
          sent?.apiCode === null || sent?.apiCode === undefined
            ? null
            : String(sent.apiCode),
          responseSaved?.payloadId ?? null,
          readbackSaved?.payloadId ?? null,
          errorCode,
        ],
      );
      await client.query(
        `UPDATE tool_factory.execution_job
            SET status = $2, updated_at = now()
          WHERE job_id = $1`,
        [claim.jobId, jobStatus],
      );
      await client.query(
        `UPDATE tool_factory.dispatch_inbox
            SET status = $2
          WHERE inbox_id = $1`,
        [claim.inboxId, inboxStatus],
      );
      await client.query(
        `INSERT INTO tool_factory.result_outbox (
             result_id, execution_id, dispatch_id, outcome,
             response_sha256
         )
         VALUES (
             $1, $2,
             (SELECT dispatch_id FROM tool_factory.dispatch_inbox
               WHERE inbox_id = $3),
             $4, $5
         )`,
        [
          this.id(),
          claim.executionId,
          claim.inboxId,
          outcome,
          responseSha,
        ],
      );
      await this.audit(client, {
        entityType: 'execution_ledger',
        entityId: claim.executionId,
        eventCode: `execution_${outcome}`,
        metadata: {
          toolName,
          httpStatus: sent?.httpStatus ?? null,
          apiCode: sent?.apiCode ?? null,
          errorCode,
          externalWritePerformed: sent !== null,
          readbackRequired:
            outcome !== 'rejected'
            && outcome !== 'outcome_unknown'
            && outcome !== 'blocked',
        },
      });
    });
    return { executionId: claim.executionId, outcome };
  }

  async executeOne() {
    const claim = await this.claimNext();
    if (!claim) return null;
    return this.executeClaimed(claim);
  }

  async recoverInterrupted() {
    return inTransaction(this.pool, async (client) => {
      const rows = (await client.query(
        `SELECT l.execution_id, l.job_id, j.inbox_id, i.dispatch_id,
                COALESCE(l.shop_id, j.shop_id, i.shop_id) AS shop_id
           FROM tool_factory.execution_ledger l
           JOIN tool_factory.execution_job j ON j.job_id = l.job_id
           JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
          WHERE l.outcome = 'dispatching'
          FOR UPDATE OF l SKIP LOCKED`,
      )).rows;
      for (const row of rows) {
        await client.query(
          `UPDATE tool_factory.execution_ledger
              SET finished_at = now(),
                  outcome = 'outcome_unknown',
                  error_code = 'PROCESS_INTERRUPTED_AFTER_DISPATCH_CLAIM'
            WHERE execution_id = $1 AND outcome = 'dispatching'`,
          [row.execution_id],
        );
        await client.query(
          `UPDATE tool_factory.execution_job
              SET status = 'outcome_unknown', updated_at = now()
            WHERE job_id = $1`,
          [row.job_id],
        );
        await client.query(
          `UPDATE tool_factory.dispatch_inbox
              SET status = 'failed'
            WHERE inbox_id = $1`,
          [row.inbox_id],
        );
        await client.query(
          `INSERT INTO tool_factory.result_outbox (
               result_id, execution_id, dispatch_id, outcome
           )
           VALUES ($1, $2, $3, 'outcome_unknown')
           ON CONFLICT (execution_id) DO NOTHING`,
          [this.id(), row.execution_id, row.dispatch_id],
        );
        await this.audit(client, {
          entityType: 'execution_ledger',
          entityId: String(row.execution_id),
          eventCode: 'execution_recovered_as_outcome_unknown',
          metadata: {
            shopId: row.shop_id,
            automaticRetryAllowed: false,
          },
        });
      }
      return { recoveredUnknown: rows.length };
    });
  }

  async deliverResults(limit = 50) {
    const rows = (await this.pool.query(
      `SELECT r.result_id, r.execution_id, r.dispatch_id, r.outcome,
              r.response_sha256
         FROM tool_factory.result_outbox r
        WHERE r.delivered_at IS NULL
        ORDER BY r.created_at
        LIMIT $1`,
      [Math.max(1, Math.min(200, Number(limit) || 50))],
    )).rows;
    let delivered = 0;
    for (const row of rows) {
      try {
        await this.resultReceiver.receiveToolResult({
          resultId: String(row.result_id),
          dispatchId: String(row.dispatch_id),
          executionId: row.execution_id === null
            ? null
            : String(row.execution_id),
          outcome: row.outcome,
          responseSha256: row.response_sha256,
          safeSummary: `tool_result:${row.outcome}`,
        });
        await this.pool.query(
          `UPDATE tool_factory.result_outbox
              SET delivered_at = now(),
                  delivery_attempts = delivery_attempts + 1
            WHERE result_id = $1 AND delivered_at IS NULL`,
          [row.result_id],
        );
        delivered += 1;
      } catch {
        await this.pool.query(
          `UPDATE tool_factory.result_outbox
              SET delivery_attempts = LEAST(delivery_attempts + 1, 100)
            WHERE result_id = $1 AND delivered_at IS NULL`,
          [row.result_id],
        );
      }
    }
    return { inspected: rows.length, delivered };
  }

  async runOnce() {
    const recovered = await this.recoverInterrupted();
    const received = await this.receiveQueuedDispatches();
    const mapping = await this.refreshMappingBlocks();
    const execution = await this.executeOne();
    const delivery = await this.deliverResults();
    return { recovered, received: received.length, mapping, execution, delivery };
  }
}

export function dispatchExecutionFingerprint({ toolName, plan }) {
  return sha256Json({
    toolName: validateToolName(toolName),
    plan: validateToolPlan(toolName, plan),
  });
}
