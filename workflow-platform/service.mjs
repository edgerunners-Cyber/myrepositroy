import crypto from 'node:crypto';

import { emitAiEvent } from '../ai-platform/event-bus.mjs';
import {
  assertNoCredentialFields,
  normalizeWorkflowRequest,
  sha256Json,
  WORKFLOW_REQUEST_SCHEMA_VERSION,
} from './catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTOR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const FORBIDDEN_RESULT_KEY =
  /^(?:product_?promotion_?link|promotion_?link|tap_?link|access_?token|refresh_?token|app_?secret|customer_?secret|password|cookie|authorization|credential)$/i;
const TERMINAL = new Set(['succeeded', 'blocked', 'outcome_unknown']);
const MAX_REQUESTED_CHANGES_BYTES = 16 * 1024;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value.toLowerCase();
}

function checkedActor(value) {
  if (typeof value !== 'string' || !ACTOR_CODE.test(value)) {
    throw new Error('Workflow actor code invalid');
  }
  return value;
}

function checkedReviewComment(value) {
  if (
    typeof value !== 'string'
    || value.trim().length < 1
    || value.trim().length > 2000
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new Error('Workflow approval review comment invalid');
  }
  return value.trim();
}

function checkedRequestedChanges(value) {
  if (!plainObject(value)) {
    throw new Error('Workflow requested changes must be an object');
  }
  assertNoCredentialFields(value, 'requested_changes');
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes > MAX_REQUESTED_CHANGES_BYTES) {
    throw new Error('Workflow requested changes are too large');
  }
  return value;
}

function assertSafeResult(value) {
  if (Array.isArray(value)) {
    value.forEach(assertSafeResult);
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_RESULT_KEY.test(key)) {
      throw new Error(`Workflow result must use encrypted result_ref: ${key}`);
    }
    assertSafeResult(child);
  }
  assertNoCredentialFields(value, 'result');
}

async function inTransaction(pool, actorId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (actorId) {
      await client.query(
        `SELECT set_config('workflow.actor_id', $1, true)`,
        [checkedUuid(actorId, 'actor id')],
      );
    }
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original workflow error.
    }
    throw error;
  } finally {
    client.release();
  }
}

async function requireActiveActor(client, actorId) {
  const row = (await client.query(
    `SELECT member_id, member_role, active
       FROM workflow_platform.member
      WHERE member_id = $1`,
    [actorId],
  )).rows[0];
  if (!row || row.active !== true) {
    throw new Error('Workflow member is not active');
  }
  return row;
}

function encodePayload(value) {
  return JSON.stringify(value);
}

export class WorkflowRequestService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
    leaseSeconds = 900,
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Workflow request service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.id = id;
    this.clock = clock;
    this.leaseSeconds = leaseSeconds;
  }

  async createRequest({
    request,
    actorId,
    plan = null,
    predecessorRequestId = null,
  }) {
    const normalized = normalizeWorkflowRequest(request);
    const normalizedActorId = checkedUuid(actorId, 'requested_by');
    let planSha256 = null;
    if (plan !== null) {
      if (!plainObject(plan)) throw new Error('Workflow plan must be an object');
      assertNoCredentialFields(plan, 'plan');
      planSha256 = sha256Json(plan);
    }
    if (
      normalized.approval_policy === 'one_active_member'
      && planSha256 === null
    ) {
      throw new Error('Approval-controlled workflow request requires frozen plan');
    }
    const now = new Date(this.clock());
    const requestId = this.id();
    const predecessorId = predecessorRequestId === null
      ? null
      : checkedUuid(predecessorRequestId, 'predecessor_request_id');
    if (predecessorId !== null && predecessorId === requestId) {
      throw new Error('Workflow request cannot precede itself');
    }
    return inTransaction(this.pool, normalizedActorId, async (client) => {
      await requireActiveActor(client, normalizedActorId);
      const existing = (await client.query(
        `SELECT request_id
           FROM workflow_platform.request
          WHERE idempotency_key = $1`,
        [normalized.idempotency_key],
      )).rows[0];
      if (existing) {
        return {
          requestId: existing.request_id,
          duplicate: true,
          state: null,
          externalWrites: 0,
        };
      }
      if (predecessorId !== null) {
        const predecessor = (await client.query(
          `SELECT state, error_code
             FROM workflow_platform.request
            WHERE request_id = $1
            FOR SHARE`,
          [predecessorId],
        )).rows[0];
        if (
          !predecessor
          || predecessor.state !== 'blocked'
          || predecessor.error_code !== 'WORKFLOW_CHANGES_REQUESTED'
        ) {
          throw new Error(
            'Workflow predecessor must be blocked by requested changes',
          );
        }
      }
      await client.query(
        `INSERT INTO workflow_platform.request (
             request_id, idempotency_key, schema_version, workflow_code,
             node_code, risk_kind, approval_policy, source_kind, source_ref,
             row_sha256, mapping_version, rule_version, shop_code,
             payload, payload_sha256, plan, plan_sha256, state,
             requested_by, created_at, updated_at, predecessor_request_id
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             $13, $14::jsonb, $15, $16::jsonb, $17, 'draft',
             $18, $19, $19, $20
         )`,
        [
          requestId,
          normalized.idempotency_key,
          WORKFLOW_REQUEST_SCHEMA_VERSION,
          normalized.workflow_code,
          normalized.node_code,
          normalized.risk_kind,
          normalized.approval_policy,
          normalized.source.kind,
          normalized.source.source_ref,
          normalized.source.row_sha256,
          normalized.source.mapping_version,
          normalized.rule_version,
          normalized.shop_code,
          encodePayload(normalized.payload),
          normalized.payload_sha256,
          plan === null ? null : encodePayload(plan),
          planSha256,
          normalizedActorId,
          now,
          predecessorId,
        ],
      );
      if (predecessorId !== null) {
        const linked = await client.query(
          `UPDATE workflow_platform.approval_review
              SET replacement_request_id = $2
            WHERE request_id = $1
              AND replacement_request_id IS NULL
            RETURNING review_id`,
          [predecessorId, requestId],
        );
        if (linked.rowCount !== 1) {
          throw new Error('Workflow predecessor review linkage failed');
        }
      }
      return {
        requestId,
        duplicate: false,
        state: 'draft',
        approvalPolicy: normalized.approval_policy,
        externalWrites: 0,
      };
    });
  }

  async submitRequest({ requestId, actorId }) {
    const id = checkedUuid(requestId, 'request_id');
    const actor = checkedUuid(actorId, 'actor_id');
    const now = new Date(this.clock());
    return inTransaction(this.pool, actor, async (client) => {
      await requireActiveActor(client, actor);
      const current = (await client.query(
        `SELECT state, approval_policy, plan_sha256
           FROM workflow_platform.request
          WHERE request_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new Error('Workflow request not found');
      if (current.state !== 'draft') {
        throw new Error('Only draft workflow request can be submitted');
      }
      const nextState = current.approval_policy === 'none'
        ? 'queued'
        : 'awaiting_approval';
      if (nextState === 'awaiting_approval' && !current.plan_sha256) {
        throw new Error('Approval workflow plan missing');
      }
      await client.query(
        `UPDATE workflow_platform.request
            SET state = $2, updated_at = $3
          WHERE request_id = $1`,
        [id, nextState, now],
      );
      return {
        requestId: id,
        state: nextState,
        approvalRequired: nextState === 'awaiting_approval',
        externalWrites: 0,
      };
    });
  }

  async approveAndQueue({ requestId, approverId }) {
    const id = checkedUuid(requestId, 'request_id');
    const approver = checkedUuid(approverId, 'approver_id');
    const now = new Date(this.clock());
    return inTransaction(this.pool, approver, async (client) => {
      await requireActiveActor(client, approver);
      const current = (await client.query(
        `SELECT state, approval_policy, plan_sha256
           FROM workflow_platform.request
          WHERE request_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new Error('Workflow request not found');
      if (
        current.state !== 'awaiting_approval'
        || current.approval_policy !== 'one_active_member'
        || !current.plan_sha256
      ) {
        throw new Error('Workflow request is not awaiting one-person approval');
      }
      await client.query(
        `INSERT INTO workflow_platform.approval (
             approval_id, request_id, plan_sha256, approved_by,
             decision, created_at
         )
         VALUES ($1, $2, $3, $4, 'approved', $5)`,
        [this.id(), id, current.plan_sha256, approver, now],
      );
      await client.query(
        `UPDATE workflow_platform.request
            SET state = 'approved',
                approved_by = $2,
                approved_at = $3,
                updated_at = $3
          WHERE request_id = $1`,
        [id, approver, now],
      );
      await client.query(
        `UPDATE workflow_platform.request
            SET state = 'queued', updated_at = $2
          WHERE request_id = $1`,
        [id, now],
      );
      return {
        requestId: id,
        state: 'queued',
        approvedBy: approver,
        planSha256: current.plan_sha256,
        externalWrites: 0,
      };
    });
  }

  async requestChanges({
    requestId,
    reviewerId,
    comment,
    requestedChanges = {},
    replacementRequestId = null,
  }) {
    return this.recordApprovalReview({
      requestId,
      reviewerId,
      decision: 'changes_requested',
      comment,
      requestedChanges,
      replacementRequestId,
    });
  }

  async rejectRequest({
    requestId,
    reviewerId,
    comment,
    requestedChanges = {},
  }) {
    return this.recordApprovalReview({
      requestId,
      reviewerId,
      decision: 'rejected',
      comment,
      requestedChanges,
      replacementRequestId: null,
    });
  }

  async recordApprovalReview({
    requestId,
    reviewerId,
    decision,
    comment,
    requestedChanges,
    replacementRequestId,
  }) {
    if (!['changes_requested', 'rejected'].includes(decision)) {
      throw new Error('Workflow approval review decision invalid');
    }
    const id = checkedUuid(requestId, 'request_id');
    const reviewer = checkedUuid(reviewerId, 'reviewer_id');
    const normalizedComment = checkedReviewComment(comment);
    const normalizedChanges = checkedRequestedChanges(requestedChanges);
    const replacementId = replacementRequestId === null
      ? null
      : checkedUuid(replacementRequestId, 'replacement_request_id');
    if (decision === 'rejected' && replacementId !== null) {
      throw new Error('Rejected workflow request cannot link a replacement');
    }
    if (replacementId !== null && replacementId === id) {
      throw new Error('Workflow replacement request cannot replace itself');
    }
    const now = new Date(this.clock());
    const errorCode = decision === 'changes_requested'
      ? 'WORKFLOW_CHANGES_REQUESTED'
      : 'WORKFLOW_APPROVAL_REJECTED';
    return inTransaction(this.pool, reviewer, async (client) => {
      await requireActiveActor(client, reviewer);
      const current = (await client.query(
        `SELECT state, approval_policy, plan_sha256
           FROM workflow_platform.request
          WHERE request_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new Error('Workflow request not found');
      if (
        current.state !== 'awaiting_approval'
        || current.approval_policy !== 'one_active_member'
        || !current.plan_sha256
      ) {
        throw new Error('Workflow request is not awaiting one-person approval');
      }
      if (replacementId !== null) {
        const replacement = (await client.query(
          `SELECT predecessor_request_id, state
             FROM workflow_platform.request
            WHERE request_id = $1
            FOR SHARE`,
          [replacementId],
        )).rows[0];
        if (
          !replacement
          || replacement.predecessor_request_id !== id
          || replacement.state !== 'draft'
        ) {
          throw new Error(
            'Workflow replacement must be a draft linked to this request',
          );
        }
      }
      const reviewId = checkedUuid(this.id(), 'review_id');
      await client.query(
        `INSERT INTO workflow_platform.approval_review (
             review_id, request_id, plan_sha256, decision, reviewer_id,
             comment, requested_changes, replacement_request_id, created_at
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9
         )`,
        [
          reviewId,
          id,
          current.plan_sha256,
          decision,
          reviewer,
          normalizedComment,
          encodePayload(normalizedChanges),
          replacementId,
          now,
        ],
      );
      await client.query(
        `UPDATE workflow_platform.request
            SET state = 'blocked',
                error_code = $2,
                finished_at = $3,
                updated_at = $3
          WHERE request_id = $1`,
        [id, errorCode, now],
      );
      return {
        reviewId,
        requestId: id,
        decision,
        state: 'blocked',
        errorCode,
        replacementRequestId: replacementId,
        externalWrites: 0,
      };
    });
  }

  async claimNext({
    workerId,
    leaseSeconds = this.leaseSeconds,
    nodeCodes = null,
  } = {}) {
    if (
      typeof workerId !== 'string'
      || !/^[A-Za-z0-9_.:-]{3,120}$/.test(workerId)
    ) {
      throw new Error('Workflow worker id invalid');
    }
    if (
      !Number.isSafeInteger(leaseSeconds)
      || leaseSeconds < 30
      || leaseSeconds > 7200
    ) {
      throw new Error('Workflow lease seconds invalid');
    }
    if (
      nodeCodes !== null
      && (
        !Array.isArray(nodeCodes)
        || nodeCodes.length < 1
        || nodeCodes.length > 50
        || nodeCodes.some((nodeCode) => (
          typeof nodeCode !== 'string'
          || !/^[a-z][a-z0-9_.-]{2,119}$/.test(nodeCode)
        ))
      )
    ) {
      throw new Error('Workflow worker node filter invalid');
    }
    const nodeFilter = nodeCodes === null
      ? null
      : [...new Set(nodeCodes)];
    const now = new Date(this.clock());
    const expiresAt = new Date(now.getTime() + leaseSeconds * 1000);
    const leaseToken = this.id();
    return inTransaction(this.pool, null, async (client) => {
      const row = (await client.query(
        `SELECT *
           FROM workflow_platform.request
          WHERE state = 'queued'
            AND ($1::text[] IS NULL OR node_code = ANY($1::text[]))
          ORDER BY created_at, request_id
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
        [nodeFilter],
      )).rows[0];
      if (!row) return null;
      await client.query(
        `UPDATE workflow_platform.request
            SET state = 'running',
                lease_token = $2,
                lease_owner = $3,
                lease_expires_at = $4,
                updated_at = $1
          WHERE request_id = $5`,
        [now, leaseToken, workerId, expiresAt, row.request_id],
      );
      return {
        requestId: row.request_id,
        workflowCode: row.workflow_code,
        nodeCode: row.node_code,
        riskKind: row.risk_kind,
        approvalPolicy: row.approval_policy,
        sourceKind: row.source_kind,
        sourceRef: row.source_ref,
        shopCode: row.shop_code,
        payload: row.payload,
        plan: row.plan,
        planSha256: row.plan_sha256,
        leaseToken,
        leaseExpiresAt: expiresAt.toISOString(),
      };
    });
  }

  async finishRequest({
    requestId,
    leaseToken,
    outcome,
    result = {},
    errorCode = null,
  }) {
    const id = checkedUuid(requestId, 'request_id');
    const token = checkedUuid(leaseToken, 'lease_token');
    if (!['succeeded', 'blocked', 'outcome_unknown'].includes(outcome)) {
      throw new Error('Workflow terminal outcome invalid');
    }
    if (!plainObject(result)) throw new Error('Workflow result must be an object');
    assertSafeResult(result);
    const normalizedError = errorCode === null
      ? null
      : checkedActor(errorCode);
    const now = new Date(this.clock());
    return inTransaction(this.pool, null, async (client) => {
      const current = (await client.query(
        `SELECT state, lease_token, workflow_code, node_code, shop_code
           FROM workflow_platform.request
          WHERE request_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new Error('Workflow request not found');
      if (
        current.state !== 'running'
        || current.lease_token !== token
      ) {
        throw new Error('Workflow request lease is not active');
      }
      await client.query(
        `UPDATE workflow_platform.request
            SET state = $2,
                lease_token = NULL,
                lease_owner = NULL,
                lease_expires_at = NULL,
                result = $3::jsonb,
                error_code = $4,
                finished_at = $5,
                updated_at = $5
          WHERE request_id = $1`,
        [id, outcome, encodePayload(result), normalizedError, now],
      );
      if (outcome !== 'succeeded') {
        await emitAiEvent(
          this.pool,
          {
            eventType: 'workflow.result.review',
            domain: 'workflow',
            entityType: 'request',
            entityId: id,
            dedupeKey: `workflow:${id}:${outcome}`,
            payload: {
              workflowCode: current.workflow_code,
              nodeCode: current.node_code,
              shopCode: current.shop_code,
              state: outcome,
              errorCode: normalizedError,
            },
          },
          client,
        );
      }
      return {
        requestId: id,
        state: outcome,
        automaticRetry: false,
        externalWrites: 0,
      };
    });
  }

  async recoverExpiredLeases() {
    const now = new Date(this.clock());
    return inTransaction(this.pool, null, async (client) => {
      const rows = (await client.query(
        `SELECT request_id, workflow_code, node_code, shop_code
           FROM workflow_platform.request
          WHERE state = 'running'
            AND lease_expires_at <= $1
          FOR UPDATE SKIP LOCKED`,
        [now],
      )).rows;
      for (const row of rows) {
        await client.query(
          `UPDATE workflow_platform.request
              SET state = 'outcome_unknown',
                  lease_token = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  error_code = 'WORKER_LEASE_EXPIRED_OUTCOME_UNKNOWN',
                  finished_at = $2,
                  updated_at = $2
            WHERE request_id = $1`,
          [row.request_id, now],
        );
        await emitAiEvent(
          this.pool,
          {
            eventType: 'workflow.result.review',
            domain: 'workflow',
            entityType: 'request',
            entityId: row.request_id,
            dedupeKey: `workflow:${row.request_id}:lease-expired:${now.toISOString()}`,
            payload: {
              workflowCode: row.workflow_code,
              nodeCode: row.node_code,
              shopCode: row.shop_code,
              state: 'outcome_unknown',
              errorCode: 'WORKER_LEASE_EXPIRED_OUTCOME_UNKNOWN',
            },
          },
          client,
        );
      }
      return {
        recovered: rows.length,
        automaticRetry: false,
        externalWrites: 0,
      };
    });
  }

  async getRequest(requestId) {
    const id = checkedUuid(requestId, 'request_id');
    const row = (await this.pool.query(
      `SELECT r.*, m.external_subject AS approved_subject
         FROM workflow_platform.request r
         LEFT JOIN workflow_platform.member m
           ON m.member_id = r.approved_by
        WHERE r.request_id = $1`,
      [id],
    )).rows[0];
    if (!row) return null;
    return row;
  }

  async listRequests({ state = null, limit = 100 } = {}) {
    if (state !== null && ![
      'draft', 'awaiting_approval', 'approved', 'queued',
      'running', 'succeeded', 'blocked', 'outcome_unknown',
    ].includes(state)) {
      throw new Error('Workflow request state filter invalid');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('Workflow request list limit invalid');
    }
    return (await this.pool.query(
      `SELECT * FROM workflow_platform.request
        WHERE ($1::text IS NULL OR state = $1)
        ORDER BY created_at DESC
        LIMIT $2`,
      [state, limit],
    )).rows;
  }
}

export function workflowRequestFingerprint({
  workflowCode,
  nodeCode,
  source,
  payload,
}) {
  return sha256Json({ workflowCode, nodeCode, source, payload });
}
