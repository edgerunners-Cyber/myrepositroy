import crypto from 'node:crypto';

import {
  assertNoCredentialFields,
  canonicalJson,
  sha256Json,
} from './catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECORD_ID = /^[A-Za-z0-9_-]{3,128}$/;
const WORKER_ID = /^[A-Za-z0-9_.:-]{3,120}$/;
const PROJECTION_REF =
  /^projection:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_REQUEST = new Set(['succeeded', 'blocked', 'outcome_unknown']);

const OUTPUT_FIELDS = Object.freeze({
  'Request State': [
    'Request State',
    'request_state',
    '流程状态',
  ],
  'Approved By': [
    'Approved By',
    'approved_by',
    '审批人',
  ],
  'Plan Hash': [
    'Plan Hash',
    'plan_hash',
    'plan_sha256',
    '计划哈希',
  ],
  'Product ID': [
    'Product ID',
    'product_id',
    '商品ID',
  ],
  'Error Code': [
    'Error Code',
    'error_code',
    '错误码',
  ],
  'Updated At': [
    'Updated At',
    'updated_at',
    '更新于',
    '完成时间',
  ],
});

const PROJECTION_ONLY_FIELDS = Object.freeze({
  Tap: ['Tap', 'tap', 'tap_link'],
  'Approval Link': ['Approval Link', 'approval_link'],
});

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

function checkedRecordId(value) {
  if (typeof value !== 'string' || !RECORD_ID.test(value)) {
    throw new Error('Result outbox target record id invalid');
  }
  return value;
}

function checkedProjectionRef(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !PROJECTION_REF.test(value)) {
    throw new Error('Result outbox projection ref invalid');
  }
  return value;
}

function aliasLookup(definitions) {
  const result = new Map();
  for (const [canonical, aliases] of Object.entries(definitions)) {
    for (const alias of aliases) {
      result.set(alias.toLowerCase(), canonical);
    }
  }
  return result;
}

const SAFE_ALIASES = aliasLookup(OUTPUT_FIELDS);
const PROJECTION_ALIASES = aliasLookup({
  ...OUTPUT_FIELDS,
  ...PROJECTION_ONLY_FIELDS,
});

function scalarValue(value, label, maximumLength) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') {
    throw new Error(`Result outbox field value invalid: ${label}`);
  }
  if (
    value.length === 0
    || value.length > maximumLength
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(`Result outbox field value invalid: ${label}`);
  }
  return value;
}

function normalizeFields(input, aliases, {
  projectionOnly = false,
} = {}) {
  if (!plainObject(input)) {
    throw new Error('Result outbox fields must be an object');
  }
  assertNoCredentialFields(input, 'result_outbox');
  const result = {};
  for (const [name, value] of Object.entries(input)) {
    const canonical = aliases.get(name.toLowerCase());
    if (!canonical) {
      throw new Error(`Result outbox field forbidden: ${name}`);
    }
    if (Object.hasOwn(result, canonical)) {
      throw new Error(`Result outbox duplicate field: ${canonical}`);
    }
    const normalized = scalarValue(value, canonical, projectionOnly ? 8192 : 300);
    if (
      !projectionOnly
      && canonical !== 'Tap'
      && canonical !== 'Approval Link'
      && typeof normalized === 'string'
      && /^(?:https?:)?\/\//iu.test(normalized)
    ) {
      throw new Error(`Result outbox persisted URL forbidden: ${canonical}`);
    }
    result[canonical] = normalized;
  }
  return Object.freeze(result);
}

export function normalizeSafeResultFields(fields) {
  return normalizeFields(fields, SAFE_ALIASES);
}

export function normalizeProjectedResultFields(fields) {
  return normalizeFields(fields, PROJECTION_ALIASES, {
    projectionOnly: true,
  });
}

function mergedProjectionFields(safeFields, projectedFields) {
  const safe = normalizeSafeResultFields(safeFields);
  const projected = normalizeProjectedResultFields(projectedFields);
  for (const key of Object.keys(safe)) {
    if (Object.hasOwn(projected, key)) {
      throw new Error(`Result outbox projection field conflict: ${key}`);
    }
  }
  return Object.freeze({ ...safe, ...projected });
}

function definiteRejection(error) {
  return error?.code === 'FEISHU_WRITE_REJECTED'
    || /request rejected: HTTP (?:400|401|403|404|409|422)/u
      .test(String(error?.message ?? ''));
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
      // Preserve original outbox failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class WorkflowResultOutboxService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
    leaseSeconds = 180,
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Workflow result outbox requires PostgreSQL pool');
    }
    this.pool = pool;
    this.id = id;
    this.clock = clock;
    this.leaseSeconds = leaseSeconds;
  }

  async enqueueDelivery({
    requestId,
    targetRecordId,
    safeFields = {},
    projectionRef = null,
  }) {
    const id = checkedUuid(requestId, 'request_id');
    const recordId = checkedRecordId(targetRecordId);
    const fields = normalizeSafeResultFields(safeFields);
    const checkedProjection = checkedProjectionRef(projectionRef);
    const deliveryKey = sha256Json({
      requestId: id,
      targetKind: 'feishu_bitable',
      targetRecordId: recordId,
    });
    const now = new Date(this.clock());
    const deliveryId = this.id();
    return inTransaction(this.pool, async (client) => {
      const request = (await client.query(
        `SELECT state
           FROM workflow_platform.request
          WHERE request_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!request) throw new Error('Workflow result outbox request not found');
      if (!TERMINAL_REQUEST.has(request.state)) {
        throw new Error('Workflow result outbox requires finished request');
      }
      const existing = (await client.query(
        `SELECT delivery_id, state
           FROM workflow_platform.result_outbox
          WHERE delivery_key = $1`,
        [deliveryKey],
      )).rows[0];
      if (existing) {
        return {
          deliveryId: existing.delivery_id,
          duplicate: true,
          state: existing.state,
          externalWrites: 0,
        };
      }
      await client.query(
        `INSERT INTO workflow_platform.result_outbox (
             delivery_id, request_id, target_record_id, delivery_key,
             safe_fields, projection_ref, state, created_at, updated_at
         )
         VALUES (
             $1, $2, $3, $4, $5::jsonb, $6, 'pending', $7, $7
         )`,
        [
          deliveryId,
          id,
          recordId,
          deliveryKey,
          JSON.stringify(fields),
          checkedProjection,
          now,
        ],
      );
      return {
        deliveryId,
        duplicate: false,
        state: 'pending',
        externalWrites: 0,
      };
    });
  }

  async claimNext({ workerId, leaseSeconds = this.leaseSeconds } = {}) {
    if (typeof workerId !== 'string' || !WORKER_ID.test(workerId)) {
      throw new Error('Workflow result outbox worker id invalid');
    }
    if (
      !Number.isSafeInteger(leaseSeconds)
      || leaseSeconds < 30
      || leaseSeconds > 1800
    ) {
      throw new Error('Workflow result outbox lease seconds invalid');
    }
    const now = new Date(this.clock());
    const expiresAt = new Date(now.getTime() + leaseSeconds * 1000);
    const leaseToken = this.id();
    return inTransaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT delivery_id, request_id, target_record_id, safe_fields,
                projection_ref
           FROM workflow_platform.result_outbox
          WHERE state = 'pending'
          ORDER BY created_at, delivery_id
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
      )).rows[0];
      if (!row) return null;
      await client.query(
        `UPDATE workflow_platform.result_outbox
            SET state = 'sending',
                attempt_count = attempt_count + 1,
                lease_token = $2,
                lease_owner = $3,
                lease_expires_at = $4,
                updated_at = $1
          WHERE delivery_id = $5`,
        [now, leaseToken, workerId, expiresAt, row.delivery_id],
      );
      return {
        deliveryId: row.delivery_id,
        requestId: row.request_id,
        targetRecordId: row.target_record_id,
        safeFields: row.safe_fields,
        projectionRef: row.projection_ref,
        leaseToken,
        leaseExpiresAt: expiresAt.toISOString(),
      };
    });
  }

  async finishClaim({
    deliveryId,
    leaseToken,
    state,
    errorCode = null,
  }) {
    const id = checkedUuid(deliveryId, 'delivery_id');
    const token = checkedUuid(leaseToken, 'lease_token');
    if (!['delivered', 'outcome_unknown', 'blocked'].includes(state)) {
      throw new Error('Workflow result outbox finish state invalid');
    }
    if (
      errorCode !== null
      && (
        typeof errorCode !== 'string'
        || !/^[A-Z][A-Z0-9_.:-]{2,119}$/.test(errorCode)
      )
    ) {
      throw new Error('Workflow result outbox error code invalid');
    }
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.result_outbox
          SET state = $2,
              lease_token = NULL,
              lease_owner = NULL,
              lease_expires_at = NULL,
              error_code = $3,
              delivered_at = CASE WHEN $2 = 'delivered' THEN $4 ELSE NULL END,
              finished_at = $4,
              updated_at = $4
        WHERE delivery_id = $1
          AND state = 'sending'
          AND lease_token = $5`,
      [id, state, errorCode, now, token],
    );
    if (result.rowCount !== 1) {
      throw new Error('Workflow result outbox lease is not active');
    }
    return {
      deliveryId: id,
      state,
      automaticRetry: false,
      externalWrites: 0,
    };
  }

  async resolveProjectionFields({
    safeFields,
    projectionRef,
    projectionLoader,
  }) {
    const projected = projectionRef === null
      ? {}
      : await projectionLoader(projectionRef);
    return mergedProjectionFields(safeFields, projected);
  }

  async deliverNext({
    workerId,
    leaseSeconds = this.leaseSeconds,
    sender,
    projectionLoader = async () => ({}),
  } = {}) {
    if (typeof sender !== 'function') {
      throw new Error('Workflow result outbox sender required');
    }
    if (typeof projectionLoader !== 'function') {
      throw new Error('Workflow result outbox projection loader invalid');
    }
    const claim = await this.claimNext({ workerId, leaseSeconds });
    if (!claim) return null;
    let fields;
    try {
      fields = await this.resolveProjectionFields({
        safeFields: claim.safeFields,
        projectionRef: claim.projectionRef,
        projectionLoader,
      });
    } catch {
      return this.finishClaim({
        deliveryId: claim.deliveryId,
        leaseToken: claim.leaseToken,
        state: 'blocked',
        errorCode: 'RESULT_PROJECTION_UNAVAILABLE',
      });
    }
    try {
      await sender({
        recordId: claim.targetRecordId,
        fields,
      });
      return this.finishClaim({
        deliveryId: claim.deliveryId,
        leaseToken: claim.leaseToken,
        state: 'delivered',
      });
    } catch (error) {
      const rejected = definiteRejection(error);
      return this.finishClaim({
        deliveryId: claim.deliveryId,
        leaseToken: claim.leaseToken,
        state: rejected ? 'blocked' : 'outcome_unknown',
        errorCode: rejected
          ? 'FEISHU_WRITE_REJECTED'
          : 'FEISHU_WRITE_OUTCOME_UNKNOWN',
      });
    }
  }

  async recoverExpiredLeases() {
    const now = new Date(this.clock());
    return inTransaction(this.pool, async (client) => {
      const rows = (await client.query(
        `SELECT delivery_id
           FROM workflow_platform.result_outbox
          WHERE state = 'sending'
            AND lease_expires_at <= $1
          FOR UPDATE SKIP LOCKED`,
        [now],
      )).rows;
      for (const row of rows) {
        await client.query(
          `UPDATE workflow_platform.result_outbox
              SET state = 'outcome_unknown',
                  lease_token = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  error_code = 'RESULT_DELIVERY_LEASE_EXPIRED_OUTCOME_UNKNOWN',
                  finished_at = $2,
                  updated_at = $2
            WHERE delivery_id = $1`,
          [row.delivery_id, now],
        );
      }
      return {
        recovered: rows.length,
        automaticRetry: false,
        externalWrites: 0,
      };
    });
  }

  async confirmOutcomeByReadback({
    deliveryId,
    reader,
    projectionLoader = async () => ({}),
  }) {
    const id = checkedUuid(deliveryId, 'delivery_id');
    if (typeof reader !== 'function') {
      throw new Error('Workflow result outbox reader required');
    }
    if (typeof projectionLoader !== 'function') {
      throw new Error('Workflow result outbox projection loader invalid');
    }
    const row = (await this.pool.query(
      `SELECT delivery_id, request_id, target_record_id, safe_fields,
              projection_ref, state
         FROM workflow_platform.result_outbox
        WHERE delivery_id = $1`,
      [id],
    )).rows[0];
    if (!row) throw new Error('Workflow result outbox delivery not found');
    if (row.state !== 'outcome_unknown') {
      return {
        deliveryId: id,
        confirmed: false,
        state: row.state,
        reason: 'not_outcome_unknown',
        automaticRetry: false,
      };
    }
    const expected = await this.resolveProjectionFields({
      safeFields: row.safe_fields,
      projectionRef: row.projection_ref,
      projectionLoader,
    });
    const actual = await reader(row.target_record_id);
    const matched = plainObject(actual)
      && Object.entries(expected).every(
        ([key, value]) => canonicalJson(actual[key]) === canonicalJson(value),
      );
    if (!matched) {
      return {
        deliveryId: id,
        confirmed: false,
        state: 'outcome_unknown',
        reason: 'readback_does_not_match',
        automaticRetry: false,
      };
    }
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.result_outbox
          SET state = 'delivered',
              error_code = NULL,
              delivered_at = $2,
              updated_at = $2
        WHERE delivery_id = $1
          AND state = 'outcome_unknown'`,
      [id, now],
    );
    if (result.rowCount !== 1) {
      throw new Error('Workflow result outbox confirmation race');
    }
    return {
      deliveryId: id,
      confirmed: true,
      state: 'delivered',
      automaticRetry: false,
      externalWrites: 0,
    };
  }
}
