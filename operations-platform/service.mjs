import crypto from 'node:crypto';
import { sha256Json } from '../lib/domain-crypto.mjs';
import { assertNoCredentialFields } from '../lib/control-plane-contracts.mjs';
import {
  operationPolicy,
  READ_ONLY_RECHECK_CATEGORIES,
} from './policies.mjs';

const SOURCE_SYSTEMS = new Set([
  'tiktok',
  'boostware',
  'data_platform',
  'business_platform',
  'tool_factory',
  'operations_platform',
]);
const SEVERITIES = new Set(['info', 'warning', 'error', 'critical']);
const SAFE_SUMMARY = /@|https?:\/\/|signature=|token=|bearer\s|phone\s*[:=]|address\s*[:=]|(?:\+?\d[\s-]?){8,}/i;

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, label, maximum = 300) {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > maximum
    || /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireUuid(value, label) {
  if (
    typeof value !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value.toLowerCase();
}

function requireTime(value, label) {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} invalid`);
  return new Date(value).toISOString();
}

function safeSummary(value) {
  const summary = requireText(value, 'Operations safe summary', 240);
  if (SAFE_SUMMARY.test(summary)) {
    throw new Error('Operations safe summary contains unsafe text');
  }
  return summary;
}

function safeMetadata(value, path = 'metadata') {
  assertNoCredentialFields(value, path);
  if (Buffer.byteLength(JSON.stringify(value)) > 4_096) {
    throw new Error('Operations action metadata too large');
  }
  if (
    /@|https?:\/\/|signature=|token=|bearer\s|(?:\+?\d[\s-]?){8,}/i
      .test(JSON.stringify(value))
  ) {
    throw new Error('Operations action metadata contains unsafe text');
  }
  return value;
}

async function transaction(pool, work) {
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
      // Keep original error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class OperationsPlatformService {
  constructor({
    pool,
    businessPlatform = null,
    handlers = {},
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
  }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Operations platform requires PostgreSQL pool');
    }
    this.pool = pool;
    this.businessPlatform = businessPlatform;
    this.handlers = handlers;
    this.clock = clock;
    this.id = id;
  }

  async action(client, {
    caseId,
    actionCode,
    actorRole = 'operations_worker',
    outcome,
    evidenceSha256 = null,
    metadata = {},
  }) {
    await client.query(
      `INSERT INTO operations.action_log (
           case_id, action_code, actor_role, outcome,
           evidence_sha256, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        caseId,
        actionCode,
        actorRole,
        outcome,
        evidenceSha256,
        safeMetadata(metadata),
      ],
    );
  }

  async receiveSignal({
    idempotencyKey,
    category,
    sourceSystem,
    shopId = null,
    evidence,
    summary,
    observedAt = new Date(this.clock()).toISOString(),
    severity = null,
  }) {
    const policy = operationPolicy(category);
    requireText(idempotencyKey, 'Operations idempotency key');
    requireText(sourceSystem, 'Operations source system', 60);
    if (!SOURCE_SYSTEMS.has(sourceSystem)) {
      throw new Error('Operations source system invalid');
    }
    if (shopId !== null && !/^\d{1,30}$/.test(shopId)) {
      throw new Error('Operations shop id invalid');
    }
    if (!plainObject(evidence)) {
      throw new Error('Operations evidence must be an object');
    }
    safeMetadata(evidence, 'evidence');
    const selectedSeverity = severity ?? policy.severity;
    if (!SEVERITIES.has(selectedSeverity)) {
      throw new Error('Operations severity invalid');
    }
    const normalizedSummary = safeSummary(summary);
    const observed = requireTime(observedAt, 'Operations observedAt');
    const evidenceSha256 = sha256Json({ schemaVersion: 'operations-evidence.v1', evidence });
    const signalId = this.id();
    const caseId = this.id();

    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT signal_id, evidence_sha256
           FROM operations.signal
          WHERE idempotency_key = $1
          FOR UPDATE`,
        [idempotencyKey],
      )).rows[0];
      if (existing) {
        if (existing.evidence_sha256 !== evidenceSha256) {
          throw new Error('Operations idempotency key evidence conflict');
        }
        const existingCase = (await client.query(
          `SELECT case_id, status
             FROM operations.case_file
            WHERE signal_id = $1`,
          [existing.signal_id],
        )).rows[0];
        return {
          signalId: existing.signal_id,
          caseId: existingCase.case_id,
          status: existingCase.status,
          duplicate: true,
        };
      }
      await client.query(
        `INSERT INTO operations.signal (
             signal_id, idempotency_key, category, severity, source_system,
             shop_id, evidence_sha256, safe_summary, observed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          signalId,
          idempotencyKey,
          category,
          selectedSeverity,
          sourceSystem,
          shopId,
          evidenceSha256,
          normalizedSummary,
          observed,
        ],
      );
      await client.query(
        `INSERT INTO operations.case_file (
             case_id, signal_id, policy_code, status, shop_id
         )
         VALUES ($1, $2, $3, 'open', $4)`,
        [caseId, signalId, policy.policyCode, shopId],
      );
      await this.action(client, {
        caseId,
        actionCode: 'signal_received',
        outcome: 'started',
        evidenceSha256,
        metadata: { category, sourceSystem },
      });
      return {
        signalId,
        caseId,
        status: 'open',
        duplicate: false,
        evidenceSha256,
      };
    });
  }

  async addBusinessCard({ caseId, cardId, cardSha256 }) {
    requireUuid(caseId, 'Operations case id');
    requireUuid(cardId, 'Business card id');
    if (typeof cardSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(cardSha256)) {
      throw new Error('Business card sha256 invalid');
    }
    return transaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT case_id, status, business_card_id
           FROM operations.case_file
          WHERE case_id = $1
          FOR UPDATE`,
        [caseId],
      )).rows[0];
      if (!row) throw new Error('Operations case not found');
      if (row.business_card_id && row.business_card_id !== cardId) {
        throw new Error('Operations case already has a different business card');
      }
      await client.query(
        `UPDATE operations.case_file
            SET business_card_id = $2,
                status = 'awaiting_business_card',
                updated_at = now()
          WHERE case_id = $1`,
        [caseId, cardId],
      );
      await this.action(client, {
        caseId,
        actionCode: 'business_card_queued_for_exact_approval',
        outcome: 'blocked',
        metadata: { cardId, cardSha256 },
      });
      return { caseId, status: 'awaiting_business_card', cardId };
    });
  }

  async handleCase(caseId) {
    requireUuid(caseId, 'Operations case id');
    const row = (await this.pool.query(
      `SELECT c.case_id, c.status, c.automatic_attempts,
              s.category, COALESCE(c.shop_id, s.shop_id) AS shop_id,
              s.evidence_sha256
         FROM operations.case_file c
         JOIN operations.signal s ON s.signal_id = c.signal_id
        WHERE c.case_id = $1`,
      [caseId],
    )).rows[0];
    if (!row) throw new Error('Operations case not found');
    if (['resolved', 'closed'].includes(row.status)) {
      return { caseId, status: row.status, duplicate: true };
    }
    if (row.status === 'awaiting_business_card') {
      return { caseId, status: row.status, duplicate: true };
    }
    const policy = operationPolicy(row.category);
    if (!policy.automatic || row.category === 'outcome_unknown') {
      await transaction(this.pool, async (client) => {
        await client.query(
          `UPDATE operations.case_file
              SET status = 'awaiting_human', updated_at = now()
            WHERE case_id = $1 AND status IN ('open', 'recovering')`,
          [caseId],
        );
        await this.action(client, {
          caseId,
          actionCode: policy.actionCode,
          outcome: 'escalated',
          evidenceSha256: row.evidence_sha256,
          metadata: { automaticRetryAllowed: false },
        });
      });
      return { caseId, status: 'awaiting_human', automaticExternalWrite: false };
    }
    const readOnlyRecheck = (
      row.automatic_attempts >= 1
      && READ_ONLY_RECHECK_CATEGORIES.includes(row.category)
      && row.status === 'awaiting_human'
    );
    if (row.automatic_attempts >= 1 && !readOnlyRecheck) {
      await this.escalate(caseId, 'automatic_recovery_already_attempted');
      return { caseId, status: 'awaiting_human', automaticExternalWrite: false };
    }
    if (!readOnlyRecheck) {
      await this.pool.query(
        `UPDATE operations.case_file
            SET status = 'recovering', automatic_attempts = automatic_attempts + 1,
                updated_at = now()
          WHERE case_id = $1 AND automatic_attempts = 0`,
        [caseId],
      );
    }
    const handler = this.handlers[row.category];
    if (typeof handler !== 'function') {
      await this.escalate(caseId, 'read_only_handler_unavailable');
      return { caseId, status: 'awaiting_human', automaticExternalWrite: false };
    }
    let checked;
    try {
      checked = await handler({
        caseId,
        category: row.category,
        shopId: row.shop_id,
        evidenceSha256: row.evidence_sha256,
      });
    } catch {
      await this.escalate(caseId, 'read_only_handler_exception');
      return { caseId, status: 'awaiting_human', automaticExternalWrite: false };
    }
    if (
      !plainObject(checked)
      || typeof checked.healthy !== 'boolean'
      || typeof checked.evidenceSha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(checked.evidenceSha256)
      || checked.externalWritePerformed !== false
    ) {
      await this.escalate(caseId, 'read_only_handler_contract_invalid');
      return { caseId, status: 'awaiting_human', automaticExternalWrite: false };
    }
    return transaction(this.pool, async (client) => {
      if (checked.healthy) {
        await client.query(
          `UPDATE operations.case_file
              SET status = 'resolved', resolution_code = 'verified_healthy',
                  resolved_at = now(), updated_at = now()
            WHERE case_id = $1`,
          [caseId],
        );
        await this.action(client, {
          caseId,
          actionCode: policy.actionCode,
          outcome: 'succeeded',
          evidenceSha256: checked.evidenceSha256,
          metadata: { externalWritePerformed: false },
        });
        return { caseId, status: 'resolved', externalWritePerformed: false };
      }
      if (readOnlyRecheck) {
        return {
          caseId,
          status: 'awaiting_human',
          externalWritePerformed: false,
        };
      }
      await client.query(
        `UPDATE operations.case_file
            SET status = 'awaiting_human',
                resolution_code = 'read_only_recovery_not_sufficient',
                updated_at = now()
          WHERE case_id = $1`,
        [caseId],
      );
      await this.action(client, {
        caseId,
        actionCode: policy.actionCode,
        outcome: 'escalated',
        evidenceSha256: checked.evidenceSha256,
        metadata: { externalWritePerformed: false },
      });
      return { caseId, status: 'awaiting_human', externalWritePerformed: false };
    });
  }

  async escalate(caseId, reasonCode) {
    requireText(reasonCode, 'Operations escalation reason', 120);
    await transaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT status FROM operations.case_file
          WHERE case_id = $1 FOR UPDATE`,
        [caseId],
      )).rows[0];
      if (!row) throw new Error('Operations case not found');
      if (['resolved', 'closed'].includes(row.status)) return;
      await client.query(
        `UPDATE operations.case_file
            SET status = 'awaiting_human', resolution_code = $2,
                updated_at = now()
          WHERE case_id = $1`,
        [caseId, reasonCode],
      );
      await this.action(client, {
        caseId,
        actionCode: 'escalate_human',
        outcome: 'escalated',
        metadata: { reasonCode },
      });
    });
  }

  async resolveHuman({ caseId, decision, actorRole, reasonCode }) {
    requireUuid(caseId, 'Operations case id');
    if (
      !['verified_healthy', 'confirmed_applied', 'confirmed_not_applied'].includes(
        decision,
      )
    ) {
      throw new Error('Operations human resolution invalid');
    }
    requireText(actorRole, 'Operations actor role', 80);
    requireText(reasonCode, 'Operations reason code', 120);
    return transaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT status FROM operations.case_file
          WHERE case_id = $1 FOR UPDATE`,
        [caseId],
      )).rows[0];
      if (!row) throw new Error('Operations case not found');
      if (row.status === 'closed') {
        return { caseId, status: 'closed', duplicate: true };
      }
      await client.query(
        `UPDATE operations.case_file
            SET status = 'closed', resolution_code = $2,
                resolved_at = now(), updated_at = now()
          WHERE case_id = $1`,
        [caseId, decision],
      );
      await this.action(client, {
        caseId,
        actionCode: 'human_resolution_recorded',
        actorRole: 'human_operator',
        outcome: 'succeeded',
        metadata: { decision, operatorRole: actorRole, reasonCode },
      });
      return { caseId, status: 'closed', decision, automaticRetryAllowed: false };
    });
  }

  async listCases({ status = null, limit = 100 } = {}) {
    const bounded = Math.max(1, Math.min(200, Number(limit) || 100));
    const rows = await this.pool.query(
      `SELECT c.case_id, c.status, c.policy_code, c.automatic_attempts,
              c.business_card_id, c.resolution_code, c.created_at, c.updated_at,
              s.category, s.severity, s.source_system,
              COALESCE(c.shop_id, s.shop_id) AS shop_id,
              s.evidence_sha256, s.safe_summary, s.observed_at
         FROM operations.case_file c
         JOIN operations.signal s ON s.signal_id = c.signal_id
        WHERE ($1::text IS NULL OR c.status = $1)
        ORDER BY c.created_at DESC
        LIMIT $2`,
      [status, bounded],
    );
    return rows.rows.map((row) => ({
      caseId: row.case_id,
      status: row.status,
      policyCode: row.policy_code,
      automaticAttempts: row.automatic_attempts,
      businessCardId: row.business_card_id,
      resolutionCode: row.resolution_code,
      category: row.category,
      severity: row.severity,
      sourceSystem: row.source_system,
      shopId: row.shop_id,
      evidenceSha256: row.evidence_sha256,
      safeSummary: row.safe_summary,
      observedAt: new Date(row.observed_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
  }
}
