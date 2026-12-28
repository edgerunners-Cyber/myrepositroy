import crypto from 'node:crypto';
import { sha256Bytes, sha256Json } from '../lib/domain-crypto.mjs';
import {
  INTELLIGENCE_POLICY_CATALOG,
  validatePolicyCatalog,
} from './policies.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const ACTOR_ROLE = /^[a-z][a-z0-9_.-]{2,79}$/;
const KNOWLEDGE_PATH = /^knowledge\/(?:official|local|playbooks)\/[A-Za-z0-9._/-]+\.md$/;
const TERMINAL = new Set(['completed', 'dismissed']);
const DECISIONS = new Map([
  ['acknowledge', 'acknowledged'],
  ['complete', 'completed'],
  ['dismiss', 'dismissed'],
]);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireText(value, label, maximum = 200) {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > maximum
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedDate(value, label) {
  if (
    typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    throw new Error(`${label} invalid`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (
    !Number.isFinite(parsed.getTime())
    || parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function storedDate(value, label) {
  if (value === null) return null;
  if (!(value instanceof Date)) return checkedDate(value, label);
  if (!Number.isFinite(value.getTime())) throw new Error(`${label} invalid`);
  const year = String(value.getFullYear()).padStart(4, '0');
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return checkedDate(`${year}-${month}-${day}`, label);
}

function checkedKnowledgePath(value) {
  if (
    typeof value !== 'string'
    || !KNOWLEDGE_PATH.test(value)
    || value.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('Knowledge review path invalid');
  }
  return value;
}

function safeJson(value, label) {
  if (!plainObject(value)) throw new Error(`${label} must be an object`);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized) > 16_384) {
    throw new Error(`${label} exceeds size limit`);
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
      // Preserve the original operation error.
    }
    throw error;
  } finally {
    client.release();
  }
}

function proposal(row) {
  return {
    proposalId: String(row.proposal_id),
    knowledgeId: row.knowledge_id,
    path: row.knowledge_path,
    contentSha256: row.content_sha256,
    reasonCode: row.reason_code,
    reviewBy: storedDate(row.review_by, 'Knowledge review due date'),
    evidence: row.evidence,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    decidedAt: row.decided_at === null
      ? null
      : new Date(row.decided_at).toISOString(),
    decidedByRole: row.decided_by_role ?? null,
    decisionReasonSha256: row.decision_reason_sha256 ?? null,
  };
}

export class IntelligenceService {
  constructor({ pool, id = () => crypto.randomUUID() }) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
      throw new Error('Intelligence service requires PostgreSQL pool');
    }
    if (typeof id !== 'function') {
      throw new Error('Intelligence service id generator invalid');
    }
    this.pool = pool;
    this.id = id;
  }

  async publishPolicyCatalog(
    catalog = INTELLIGENCE_POLICY_CATALOG,
  ) {
    validatePolicyCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_sha256, active
           FROM intelligence.policy_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error('Intelligence policy version content changed');
        }
        return {
          releaseId: String(existing.release_id),
          catalogVersion: catalog.catalogVersion,
          catalogSha256,
          policyCount: catalog.policies.length,
          created: false,
          active: existing.active === true,
        };
      }
      await client.query(
        `UPDATE intelligence.policy_release
            SET active = false, superseded_at = now()
          WHERE active = true`,
      );
      const releaseId = this.id();
      await client.query(
        `INSERT INTO intelligence.policy_release (
             release_id, catalog_version, catalog_sha256,
             policy_count, catalog, active
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, true)`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          catalog.policies.length,
          JSON.stringify(catalog),
        ],
      );
      return {
        releaseId,
        catalogVersion: catalog.catalogVersion,
        catalogSha256,
        policyCount: catalog.policies.length,
        created: true,
        active: true,
      };
    });
  }

  async proposeKnowledgeReview({
    dedupeKey,
    knowledgeId,
    path,
    contentSha256,
    reasonCode,
    reviewBy = null,
    evidence = {},
  }) {
    if (typeof dedupeKey !== 'string' || !SHA256.test(dedupeKey)) {
      throw new Error('Knowledge review dedupe key invalid');
    }
    requireText(knowledgeId, 'Knowledge review id');
    const checkedPath = checkedKnowledgePath(path);
    if (typeof contentSha256 !== 'string' || !SHA256.test(contentSha256)) {
      throw new Error('Knowledge review content hash invalid');
    }
    if (typeof reasonCode !== 'string' || !REASON_CODE.test(reasonCode)) {
      throw new Error('Knowledge review reason invalid');
    }
    const checkedReviewBy = reviewBy === null
      ? null
      : checkedDate(reviewBy, 'Knowledge review due date');
    safeJson(evidence, 'Knowledge review evidence');
    const proposalId = this.id();
    return transaction(this.pool, async (client) => {
      const inserted = (await client.query(
        `INSERT INTO intelligence.knowledge_review_proposal (
             proposal_id, dedupe_key, knowledge_id, knowledge_path,
             content_sha256, reason_code, review_by, evidence
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::jsonb)
         ON CONFLICT (dedupe_key) DO NOTHING
         RETURNING proposal_id, knowledge_id, knowledge_path,
                   content_sha256, reason_code, review_by, evidence,
                   status, created_at, updated_at, decided_at,
                   decided_by_role, decision_reason_sha256`,
        [
          proposalId,
          dedupeKey,
          knowledgeId,
          checkedPath,
          contentSha256,
          reasonCode,
          checkedReviewBy,
          JSON.stringify(evidence),
        ],
      )).rows[0];
      if (inserted) {
        await client.query(
          `INSERT INTO intelligence.knowledge_review_action (
               proposal_id, action_code, actor_role, result_status
           )
           VALUES ($1, 'proposal_created', 'intelligence_worker', 'open')`,
          [proposalId],
        );
        return { ...proposal(inserted), created: true };
      }
      const existing = (await client.query(
        `SELECT proposal_id, knowledge_id, knowledge_path,
                content_sha256, reason_code, review_by, evidence,
                status, created_at, updated_at, decided_at,
                decided_by_role, decision_reason_sha256
           FROM intelligence.knowledge_review_proposal
          WHERE dedupe_key = $1`,
        [dedupeKey],
      )).rows[0];
      if (!existing) {
        throw new Error('Knowledge review idempotency lookup failed');
      }
      if (
        existing.knowledge_id !== knowledgeId
        || existing.knowledge_path !== path
        || existing.content_sha256 !== contentSha256
        || existing.reason_code !== reasonCode
        || storedDate(existing.review_by, 'Knowledge review due date')
          !== checkedReviewBy
        || sha256Json(existing.evidence) !== sha256Json(evidence)
      ) {
        throw new Error('Knowledge review idempotency conflict');
      }
      return { ...proposal(existing), created: false };
    });
  }

  async decideKnowledgeReview({
    proposalId,
    decision,
    actorRole = 'human_operator',
    reason = null,
  }) {
    const id = requireUuid(proposalId, 'Knowledge review proposal id');
    const targetStatus = DECISIONS.get(decision);
    if (!targetStatus) {
      throw new Error('Knowledge review decision invalid');
    }
    if (typeof actorRole !== 'string' || !ACTOR_ROLE.test(actorRole)) {
      throw new Error('Knowledge review actor role invalid');
    }
    const reasonSha256 = reason === null
      ? null
      : sha256Bytes(Buffer.from(requireText(reason, 'Knowledge review reason', 2000)));
    return transaction(this.pool, async (client) => {
      const current = (await client.query(
        `SELECT proposal_id, knowledge_id, knowledge_path,
                content_sha256, reason_code, review_by, evidence,
                status, created_at, updated_at, decided_at,
                decided_by_role, decision_reason_sha256
           FROM intelligence.knowledge_review_proposal
          WHERE proposal_id = $1
          FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new Error('Knowledge review proposal not found');
      if (current.status === targetStatus) {
        return { ...proposal(current), duplicate: true };
      }
      if (TERMINAL.has(current.status)) {
        throw new Error('Knowledge review proposal already finished');
      }
      if (
        decision === 'acknowledge'
        && current.status === 'acknowledged'
      ) {
        return { ...proposal(current), duplicate: true };
      }
      const updated = (await client.query(
        `UPDATE intelligence.knowledge_review_proposal
            SET status = $2,
                updated_at = now(),
                decided_at = CASE
                    WHEN $2 IN ('completed', 'dismissed') THEN now()
                    ELSE NULL
                END,
                decided_by_role = CASE
                    WHEN $2 IN ('completed', 'dismissed') THEN $3
                    ELSE NULL
                END,
                decision_reason_sha256 = CASE
                    WHEN $2 IN ('completed', 'dismissed') THEN $4
                    ELSE NULL
                END
          WHERE proposal_id = $1
          RETURNING proposal_id, knowledge_id, knowledge_path,
                    content_sha256, reason_code, review_by, evidence,
                    status, created_at, updated_at, decided_at,
                    decided_by_role, decision_reason_sha256`,
        [id, targetStatus, actorRole, reasonSha256],
      )).rows[0];
      await client.query(
        `INSERT INTO intelligence.knowledge_review_action (
             proposal_id, action_code, actor_role,
             result_status, reason_sha256
         )
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id,
          `proposal_${targetStatus}`,
          actorRole,
          targetStatus,
          reasonSha256,
        ],
      );
      return { ...proposal(updated), duplicate: false };
    });
  }

  async reconcileKnowledgeReviews({
    activeDedupeKeys,
    actorRole = 'intelligence_worker',
    reason = 'KNOWLEDGE_RULE_NO_LONGER_APPLIES',
  }) {
    if (
      !Array.isArray(activeDedupeKeys)
      || activeDedupeKeys.length > 5000
      || activeDedupeKeys.some(
        (value) => typeof value !== 'string' || !SHA256.test(value),
      )
    ) {
      throw new Error('Knowledge review active dedupe keys invalid');
    }
    if (typeof actorRole !== 'string' || !ACTOR_ROLE.test(actorRole)) {
      throw new Error('Knowledge review actor role invalid');
    }
    const reasonSha256 = sha256Bytes(
      Buffer.from(requireText(reason, 'Knowledge review reason', 2000)),
    );
    const active = new Set(activeDedupeKeys);
    return transaction(this.pool, async (client) => {
      const current = (await client.query(
        `SELECT proposal_id, dedupe_key
           FROM intelligence.knowledge_review_proposal
          WHERE status IN ('open', 'acknowledged')
          ORDER BY proposal_id
          FOR UPDATE`,
      )).rows;
      const dismissedProposalIds = [];
      for (const row of current) {
        if (active.has(row.dedupe_key)) continue;
        const updated = (await client.query(
          `UPDATE intelligence.knowledge_review_proposal
              SET status = 'dismissed',
                  updated_at = now(),
                  decided_at = now(),
                  decided_by_role = $2,
                  decision_reason_sha256 = $3
            WHERE proposal_id = $1
              AND status IN ('open', 'acknowledged')
            RETURNING proposal_id`,
          [row.proposal_id, actorRole, reasonSha256],
        )).rows[0];
        if (!updated) {
          throw new Error('Knowledge review automatic dismissal failed');
        }
        await client.query(
          `INSERT INTO intelligence.knowledge_review_action (
               proposal_id, action_code, actor_role,
               result_status, reason_sha256
           )
           VALUES ($1, 'proposal_dismissed', $2, 'dismissed', $3)`,
          [row.proposal_id, actorRole, reasonSha256],
        );
        dismissedProposalIds.push(String(row.proposal_id));
      }
      return {
        inspected: current.length,
        dismissed: dismissedProposalIds.length,
        dismissedProposalIds,
        externalWrites: 0,
      };
    });
  }

  async listProposals({ status = 'open', limit = 50 } = {}) {
    if (
      !['all', 'open', 'acknowledged', 'completed', 'dismissed'].includes(status)
    ) {
      throw new Error('Knowledge review status filter invalid');
    }
    const checkedLimit = Number(limit);
    if (
      !Number.isSafeInteger(checkedLimit)
      || checkedLimit < 1
      || checkedLimit > 500
    ) {
      throw new Error('Knowledge review limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT proposal_id, knowledge_id, knowledge_path,
              content_sha256, reason_code, review_by, evidence,
              status, created_at, updated_at, decided_at,
              decided_by_role, decision_reason_sha256
         FROM intelligence.knowledge_review_proposal
        WHERE ($1 = 'all' OR status = $1)
        ORDER BY created_at DESC, proposal_id
        LIMIT $2`,
      [status, checkedLimit],
    )).rows;
    return rows.map(proposal);
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT count(*)
             FROM intelligence.knowledge_review_proposal
            WHERE status IN ('open', 'acknowledged')) AS open_proposals,
          (SELECT count(*)
             FROM intelligence.knowledge_review_proposal
            WHERE status = 'open'
              AND review_by IS NOT NULL
              AND review_by < CURRENT_DATE) AS overdue_proposals,
          (SELECT min(review_by)
             FROM intelligence.knowledge_review_proposal
            WHERE status = 'open') AS oldest_review_date,
          (SELECT catalog_version
             FROM intelligence.policy_release
            WHERE active = true
            LIMIT 1) AS active_policy_version,
          (SELECT catalog_sha256
             FROM intelligence.policy_release
            WHERE active = true
            LIMIT 1) AS active_policy_sha256,
          (SELECT count(*)
             FROM intelligence.policy_release
            WHERE active = true) AS active_policy_releases`,
    )).rows[0];
    return {
      openProposals: Number(row.open_proposals ?? 0),
      overdueProposals: Number(row.overdue_proposals ?? 0),
      oldestReviewDate: row.oldest_review_date === null
        || row.oldest_review_date === undefined
        ? null
        : storedDate(
          row.oldest_review_date,
          'Knowledge review oldest due date',
        ),
      activePolicyVersion: row.active_policy_version ?? null,
      activePolicySha256: row.active_policy_sha256 ?? null,
      activePolicyReleases: Number(row.active_policy_releases ?? 0),
    };
  }
}
