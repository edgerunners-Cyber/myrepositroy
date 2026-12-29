import crypto from 'node:crypto';

import { canonicalJson, stableHash } from '../wms-provider-contract.mjs';

const CREDENTIAL_KEY =
  /^(?:token|accessToken|refreshToken|apiKey|mcpKey|secret|password|cookie|authorization|credential|credentials)$/i;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/;
const REASON = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function checkedText(value, label, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw codedError('WMS_WRITE_PLAN_INVALID', `${label} invalid`);
  }
  return value.trim();
}

function assertNoCredentials(value, path = 'arguments') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCredentials(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) {
      throw codedError(
        'WMS_WRITE_PLAN_CREDENTIAL_FORBIDDEN',
        `Credential field forbidden: ${path}.${key}`,
      );
    }
    assertNoCredentials(child, `${path}.${key}`);
  }
}

export function jsonPointer(object, pointer) {
  if (pointer === '') return object;
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) {
    throw codedError('WMS_WRITE_READBACK_POINTER_INVALID', 'JSON pointer invalid');
  }
  let current = object;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (
      current === null
      || current === undefined
      || !Object.hasOwn(current, key)
    ) {
      throw codedError(
        'WMS_WRITE_READBACK_POINTER_MISSING',
        'Readback pointer missing',
      );
    }
    current = current[key];
  }
  return current;
}

function resolveReadback(value, responseJson) {
  if (typeof value === 'string') {
    const match = /^\$\{response:(#[^}]*)\}$/.exec(value);
    return match ? jsonPointer(responseJson, match[1]) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveReadback(item, responseJson));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        resolveReadback(child, responseJson),
      ]),
    );
  }
  return value;
}

export function buildControlledWritePlan({
  providerCode,
  sourceAccountId,
  capability,
  targetRef,
  arguments: planArguments,
  readback,
}) {
  if (!capability || typeof capability !== 'object') {
    throw codedError('WMS_WRITE_CAPABILITY_INVALID', 'capability invalid');
  }
  if (!UUID.test(sourceAccountId ?? '')) {
    throw codedError('WMS_WRITE_SOURCE_ACCOUNT_INVALID', 'source account invalid');
  }
  const target = checkedText(targetRef, 'targetRef');
  if (!planArguments || typeof planArguments !== 'object' || Array.isArray(planArguments)) {
    throw codedError('WMS_WRITE_PLAN_INVALID', 'arguments object required');
  }
  assertNoCredentials(planArguments);
  if (
    !readback
    || typeof readback !== 'object'
    || Array.isArray(readback)
    || typeof readback.toolName !== 'string'
    || !readback.params
    || typeof readback.params !== 'object'
    || Array.isArray(readback.params)
    || typeof readback.pointer !== 'string'
    || !Object.hasOwn(readback, 'expected')
  ) {
    throw codedError(
      'WMS_WRITE_READBACK_REQUIRED',
      'exact readback tool, params, pointer and expected value required',
    );
  }
  assertNoCredentials(readback, 'readback');
  const body = {
    provider_code: providerCode,
    source_account_id: sourceAccountId,
    capability_id: capability.id,
    tool_name: capability.toolName,
    target_ref: target,
    arguments: planArguments,
    readback,
  };
  return {
    ...body,
    plan_hash: stableHash(body),
  };
}

function mapPlan(row) {
  return {
    plan_id: String(row.plan_id),
    provider_code: row.provider_code,
    source_account_id: String(row.source_account_id),
    capability_id: row.capability_id,
    tool_name: row.tool_name,
    target_ref: row.target_ref,
    arguments: row.arguments,
    readback: row.readback,
    plan_hash: row.plan_hash,
    status: row.status,
    requested_by: row.requested_by,
    approved_by: row.approved_by,
    approved_at: row.approved_at,
    expires_at: row.expires_at,
    execution_attempted_at: row.execution_attempted_at,
    response_sha256: row.response_sha256,
    readback_response_sha256: row.readback_response_sha256,
    outcome_code: row.outcome_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class ControlledWriteWorkflow {
  constructor({ pool, client, catalog, allowedReadTools, now = () => new Date() }) {
    this.pool = pool;
    this.client = client;
    this.catalog = catalog;
    this.allowedReadTools = new Set(allowedReadTools);
    this.now = now;
  }

  async event(client, { planId, type, actor, reason, details = {} }) {
    await client.query(
      `INSERT INTO wms.controlled_write_event (
         event_id, plan_id, event_type, actor_ref, reason_code, details, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        crypto.randomUUID(),
        planId,
        type,
        actor,
        reason,
        JSON.stringify(details),
        this.now(),
      ],
    );
  }

  async createPlan({
    sourceAccountId,
    capabilityId,
    targetRef,
    arguments: planArguments,
    readback,
    actor,
    reasonCode = 'EXACT_WRITE_PLAN_CREATED',
  }) {
    if (!ACTOR.test(actor ?? '') || !REASON.test(reasonCode)) {
      throw codedError('WMS_WRITE_PLAN_ACTOR_INVALID', 'actor or reason invalid');
    }
    const capability = this.catalog.capabilities.find(
      (item) => item.id === capabilityId,
    );
    if (!capability) {
      throw codedError('WMS_WRITE_CAPABILITY_NOT_FOUND', 'capability not found');
    }
    if (!this.allowedReadTools.has(readback?.toolName)) {
      throw codedError(
        'WMS_WRITE_READBACK_TOOL_NOT_ALLOWED',
        'readback tool is not read-only allowlisted',
      );
    }
    const plan = buildControlledWritePlan({
      providerCode: 'miaoshou_erp',
      sourceAccountId,
      capability,
      targetRef,
      arguments: planArguments,
      readback,
    });
    const planId = crypto.randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO wms.controlled_write_plan (
           plan_id, provider_code, source_account_id, capability_id, tool_name,
           target_ref, arguments, readback, plan_hash, status, requested_by,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, 'proposed',
           $10, $11, $11
         )`,
        [
          planId,
          plan.provider_code,
          plan.source_account_id,
          plan.capability_id,
          plan.tool_name,
          plan.target_ref,
          JSON.stringify(plan.arguments),
          JSON.stringify(plan.readback),
          plan.plan_hash,
          actor,
          this.now(),
        ],
      );
      await this.event(client, {
        planId,
        type: 'plan_created',
        actor,
        reason: reasonCode,
        details: { plan_hash: plan.plan_hash, target_ref: plan.target_ref },
      });
      await client.query('COMMIT');
      return this.getPlan(planId);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getPlan(planId) {
    const result = await this.pool.query(
      `SELECT * FROM wms.controlled_write_plan WHERE plan_id = $1`,
      [planId],
    );
    if (!result.rows[0]) {
      throw codedError('WMS_WRITE_PLAN_NOT_FOUND', 'plan not found');
    }
    return mapPlan(result.rows[0]);
  }

  async approvePlan({
    planId,
    actor,
    reasonCode = 'INDEPENDENT_WRITE_APPROVAL',
    ttlMinutes = 60,
  }) {
    if (!ACTOR.test(actor ?? '') || !REASON.test(reasonCode)) {
      throw codedError('WMS_WRITE_PLAN_ACTOR_INVALID', 'actor or reason invalid');
    }
    if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
      throw codedError('WMS_WRITE_PLAN_TTL_INVALID', 'approval TTL invalid');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT * FROM wms.controlled_write_plan
          WHERE plan_id = $1 FOR UPDATE`,
        [planId],
      );
      const plan = current.rows[0];
      if (!plan || plan.status !== 'proposed') {
        throw codedError('WMS_WRITE_PLAN_TRANSITION_INVALID', 'plan not proposed');
      }
      if (plan.requested_by === actor) {
        throw codedError(
          'WMS_WRITE_PLAN_SELF_APPROVAL_FORBIDDEN',
          'requesting actor cannot approve plan',
        );
      }
      const now = this.now();
      const expires = new Date(now.getTime() + ttlMinutes * 60_000);
      await client.query(
        `UPDATE wms.controlled_write_plan
            SET status = 'approved', approved_by = $2, approved_at = $3,
                expires_at = $4, updated_at = $3
          WHERE plan_id = $1`,
        [planId, actor, now, expires],
      );
      await this.event(client, {
        planId,
        type: 'plan_approved',
        actor,
        reason: reasonCode,
        details: { plan_hash: plan.plan_hash, expires_at: expires.toISOString() },
      });
      await client.query('COMMIT');
      return this.getPlan(planId);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async executePlan({ planId, actor, reasonCode = 'APPROVED_SINGLE_SEND' }) {
    if (!ACTOR.test(actor ?? '') || !REASON.test(reasonCode)) {
      throw codedError('WMS_WRITE_PLAN_ACTOR_INVALID', 'actor or reason invalid');
    }
    const client = await this.pool.connect();
    let plan;
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT * FROM wms.controlled_write_plan
          WHERE plan_id = $1 FOR UPDATE`,
        [planId],
      );
      plan = current.rows[0];
      const now = this.now();
      if (
        !plan
        || plan.status !== 'approved'
        || !plan.approved_by
        || plan.approved_by === plan.requested_by
        || !plan.expires_at
        || new Date(plan.expires_at).getTime() <= now.getTime()
      ) {
        throw codedError(
          'WMS_WRITE_PLAN_NOT_EXECUTABLE',
          'approved, unexpired, independently approved plan required',
        );
      }
      const catalogItem = this.catalog.capabilities.find(
        (item) => item.id === plan.capability_id
          && item.toolName === plan.tool_name,
      );
      if (!catalogItem) {
        throw codedError('WMS_WRITE_CAPABILITY_NOT_FOUND', 'capability missing');
      }
      await client.query(
        `UPDATE wms.controlled_write_plan
            SET status = 'dispatching', execution_attempted_at = $2,
                updated_at = $2
          WHERE plan_id = $1`,
        [planId, now],
      );
      await this.event(client, {
        planId,
        type: 'write_dispatched',
        actor,
        reason: reasonCode,
        details: { plan_hash: plan.plan_hash },
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    let writeResult;
    try {
      writeResult = await this.client.callControlledWriteTool(
        plan.tool_name,
        plan.arguments,
        { planHash: plan.plan_hash, approvedBy: plan.approved_by },
      );
    } catch (error) {
      await this.pool.query(
        `UPDATE wms.controlled_write_plan
            SET status = 'outcome_unknown', outcome_code = $2, updated_at = $3
          WHERE plan_id = $1`,
        [planId, error?.code ?? 'WMS_WRITE_OUTCOME_UNKNOWN', this.now()],
      );
      return this.getPlan(planId);
    }

    const responseText = writeResult.text;
    const responseSha = crypto.createHash('sha256').update(responseText).digest('hex');
    try {
      const params = resolveReadback(plan.readback.params, writeResult.json);
      const readback = await this.client.callReadTool(
        plan.readback.toolName,
        params,
      );
      const observed = jsonPointer(readback.json, plan.readback.pointer);
      const matches = canonicalJson(observed) === canonicalJson(plan.readback.expected);
      const readbackSha = crypto.createHash('sha256').update(readback.text).digest('hex');
      await this.pool.query(
        `UPDATE wms.controlled_write_plan
            SET status = $2, response_sha256 = $3,
                readback_response_sha256 = $4, outcome_code = $5,
                updated_at = $6
          WHERE plan_id = $1`,
        [
          planId,
          matches ? 'succeeded' : 'readback_mismatch',
          responseSha,
          readbackSha,
          matches ? 'READBACK_CONFIRMED' : 'READBACK_MISMATCH',
          this.now(),
        ],
      );
    } catch (error) {
      await this.pool.query(
        `UPDATE wms.controlled_write_plan
            SET status = 'outcome_unknown', response_sha256 = $2,
                outcome_code = $3, updated_at = $4
          WHERE plan_id = $1`,
        [planId, responseSha, error?.code ?? 'WMS_READBACK_UNKNOWN', this.now()],
      );
    }
    return this.getPlan(planId);
  }
}
