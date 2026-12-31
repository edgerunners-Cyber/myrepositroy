import crypto from 'node:crypto';
import {
  assertNoCredentialFields,
} from '../lib/control-plane-contracts.mjs';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  AGENT_WORKFORCE_CATALOG,
  PROPOSAL_TYPES,
  agentWorkforceSummary,
  resolveRegisteredAgent,
  resolveRegisteredCapabilityAgent,
  validateAgentWorkforceCatalog,
} from './catalog.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const TOKEN = /^[a-z][a-z0-9_.-]{2,79}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const EVIDENCE_ID = /^[A-Z][A-Z0-9_.:-]{2,127}$/;
const CONTEXT_KIND = /^[a-z][a-z0-9_.-]{2,79}$/;
const CONTEXT_VERSION = /^[A-Za-z0-9_.:-]{1,120}$/;
const PROPOSAL_TYPE_SET = new Set(PROPOSAL_TYPES);
const UNSAFE_PAYLOAD_TEXT =
  /@|https?:\/\/|(?:^|[^a-z0-9])(?:signature|token)\s*=|bearer\s+/i;

function requireUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedTimestamp(value, label) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${label} invalid`);
  }
  return parsed.toISOString();
}

function storedTimestamp(value) {
  return value === null || value === undefined
    ? null
    : new Date(value).toISOString();
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && (
      Object.getPrototypeOf(value) === Object.prototype
      || Object.getPrototypeOf(value) === null
    );
}

function assertJsonValue(value, path, seen) {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${path} must contain finite numbers only`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${path} contains a circular value`);
    seen.add(value);
    value.forEach((item, index) => {
      assertJsonValue(item, `${path}[${index}]`, seen);
    });
    seen.delete(value);
    return;
  }
  if (!plainObject(value)) {
    throw new Error(`${path} must contain JSON values only`);
  }
  if (seen.has(value)) throw new Error(`${path} contains a circular value`);
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    assertJsonValue(child, `${path}.${key}`, seen);
  }
  seen.delete(value);
}

function safeProposalPayload(payload) {
  if (!plainObject(payload)) throw new Error('Agent proposal payload must be an object');
  assertJsonValue(payload, 'agentProposal.payload', new WeakSet());
  assertNoCredentialFields(payload, 'agentProposal.payload');
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new Error('Agent proposal payload must be JSON serializable');
  }
  if (
    Buffer.byteLength(serialized, 'utf8') < 2
    || Buffer.byteLength(serialized, 'utf8') > 65_536
  ) {
    throw new Error('Agent proposal payload size invalid');
  }
  if (
    UNSAFE_PAYLOAD_TEXT.test(serialized)
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(serialized)
  ) {
    throw new Error('Agent proposal payload contains unsafe text');
  }
  return payload;
}

function normalizedContextRefs(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new Error('Agent context refs invalid');
  }
  const seen = new Set();
  const normalized = value.map((entry) => {
    if (
      !plainObject(entry)
      || Object.keys(entry).length !== 2
      || typeof entry.kind !== 'string'
      || !CONTEXT_KIND.test(entry.kind)
      || typeof entry.version !== 'string'
      || !CONTEXT_VERSION.test(entry.version)
    ) {
      throw new Error('Agent context ref invalid');
    }
    const key = `${entry.kind}:${entry.version}`;
    if (seen.has(key)) throw new Error('Agent context ref duplicate');
    seen.add(key);
    return { kind: entry.kind, version: entry.version };
  });
  return normalized.sort((left, right) => (
    left.kind.localeCompare(right.kind)
    || left.version.localeCompare(right.version)
  ));
}

function normalizedEvidenceRefs(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new Error('Agent evidence refs invalid');
  }
  if (value.some((item) => typeof item !== 'string' || !EVIDENCE_ID.test(item))) {
    throw new Error('Agent evidence ref invalid');
  }
  const normalized = [...new Set(value)].sort();
  if (normalized.length !== value.length) {
    throw new Error('Agent evidence ref duplicate');
  }
  return normalized;
}

function runRecord(row) {
  return {
    runId: String(row.run_id),
    agentId: row.agent_id,
    agentVersion: row.agent_version,
    catalogVersion: row.catalog_version,
    taskKind: row.task_kind,
    scope: {
      region: row.scope_region,
      shopId: row.scope_shop_id,
    },
    status: row.status,
    inputManifestSha256: row.input_manifest_sha256,
    contextRefs: row.context_refs,
    policyVersion: row.policy_version,
    knowledgeSnapshotSha256: row.knowledge_snapshot_sha256,
    errorCode: row.error_code ?? null,
    outputSha256: row.output_sha256 ?? null,
    externalWrites: Number(row.external_writes),
    startedAt: storedTimestamp(row.started_at),
    finishedAt: storedTimestamp(row.finished_at),
  };
}

function proposalRecord(row) {
  return {
    proposalId: String(row.proposal_id),
    proposalKey: row.proposal_key,
    runId: String(row.run_id),
    proposalType: row.proposal_type,
    targetDomain: row.target_domain,
    schemaVersion: row.schema_version,
    evidenceRefs: row.evidence_refs,
    payloadSha256: row.payload_sha256,
    createdAt: storedTimestamp(row.created_at),
  };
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
export class AgentPlatformService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    now = () => new Date(),
    capabilityLeaseMs = 120_000,
  }) {
    if (
      !pool
      || typeof pool.query !== 'function'
      || typeof pool.connect !== 'function'
    ) {
      throw new Error('Agent platform service requires PostgreSQL pool');
    }
    if (typeof id !== 'function' || typeof now !== 'function') {
      throw new Error('Agent platform service dependency invalid');
    }
    if (
      !Number.isSafeInteger(capabilityLeaseMs)
      || capabilityLeaseMs < 5_000
      || capabilityLeaseMs > 1_800_000
    ) {
      throw new Error('Agent platform capability lease invalid');
    }
    this.pool = pool;
    this.id = id;
    this.now = now;
    this.capabilityLeaseMs = capabilityLeaseMs;
  }

  async publishWorkforceCatalog(catalog = AGENT_WORKFORCE_CATALOG) {
    validateAgentWorkforceCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const summary = agentWorkforceSummary(catalog);
    return transaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT release_id, catalog_sha256, active
           FROM agent_platform.workforce_catalog_release
          WHERE catalog_version = $1
          FOR UPDATE`,
        [catalog.catalogVersion],
      )).rows[0];
      if (existing) {
        if (existing.catalog_sha256 !== catalogSha256) {
          throw new Error('Agent workforce catalog version content changed');
        }
        return {
          releaseId: String(existing.release_id),
          catalogVersion: catalog.catalogVersion,
          catalogSha256,
          ...summary,
          created: false,
          active: existing.active === true,
        };
      }
      await client.query(
        `UPDATE agent_platform.workforce_catalog_release
            SET active = false, superseded_at = now()
          WHERE active = true`,
      );
      const releaseId = this.id();
      await client.query(
        `INSERT INTO agent_platform.workforce_catalog_release (
             release_id, catalog_version, catalog_sha256,
             agent_count, active_agent_count, external_write_agent_count,
             catalog, active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, true)`,
        [
          releaseId,
          catalog.catalogVersion,
          catalogSha256,
          summary.agentCount,
          summary.activeAgentCount,
          summary.externalWriteAgentCount,
          JSON.stringify(catalog),
        ],
      );
      return {
        releaseId,
        catalogVersion: catalog.catalogVersion,
        catalogSha256,
        ...summary,
        created: true,
        active: true,
      };
    });
  }

  async startRun({
    agentId,
    taskKind,
    scopeShopId = '8647084055408379024',
    inputManifestSha256,
    contextRefs,
    policyVersion,
    knowledgeSnapshotSha256,
    catalog = AGENT_WORKFORCE_CATALOG,
    startedAt = this.now(),
  }) {
    validateAgentWorkforceCatalog(catalog);
    const candidate = resolveRegisteredAgent(agentId, catalog);
    if (candidate.status !== 'active') {
      throw new Error(`Registered agent inactive: ${agentId}`);
    }
    if (typeof taskKind !== 'string' || !TOKEN.test(taskKind)
        || !candidate.allowedTaskKinds.includes(taskKind)) {
      throw new Error('Agent task kind unavailable');
    }
    if (
      candidate.scope.region !== 'SG'
      || !candidate.scope.shopIds.includes(scopeShopId)
    ) {
      throw new Error('Agent scope unavailable');
    }
    requireSha256(inputManifestSha256, 'Agent input manifest');
    const checkedContextRefs = normalizedContextRefs(contextRefs);
    if (typeof policyVersion !== 'string' || !VERSION.test(policyVersion)) {
      throw new Error('Agent policy version invalid');
    }
    requireSha256(knowledgeSnapshotSha256, 'Agent knowledge snapshot');
    const runId = this.id();
    const catalogSha256 = sha256Json(catalog);
    return transaction(this.pool, async (client) => {
      const activeCatalog = (await client.query(
        `SELECT catalog_version, catalog_sha256
           FROM agent_platform.workforce_catalog_release
          WHERE active = true
          LIMIT 1
          FOR SHARE`,
      )).rows[0];
      if (
        !activeCatalog
        || activeCatalog.catalog_version !== catalog.catalogVersion
        || activeCatalog.catalog_sha256 !== catalogSha256
      ) {
        throw new Error('Agent workforce catalog not active');
      }
      const inserted = (await client.query(
        `INSERT INTO agent_platform.agent_run (
             run_id, agent_id, agent_version, catalog_version, task_kind,
             scope_region, scope_shop_id, status, input_manifest_sha256,
             context_refs, policy_version, knowledge_snapshot_sha256,
             external_writes, started_at
         )
         VALUES (
             $1, $2, $3, $4, $5, 'SG', $6, 'running', $7,
             $8::jsonb, $9, $10, 0, $11
         )
         RETURNING run_id, agent_id, agent_version, catalog_version, task_kind,
                   scope_region, scope_shop_id, status, input_manifest_sha256,
                   context_refs, policy_version, knowledge_snapshot_sha256,
                   error_code, output_sha256, external_writes, started_at,
                   finished_at`,
        [
          runId,
          candidate.agentId,
          candidate.version,
          catalog.catalogVersion,
          taskKind,
          scopeShopId,
          inputManifestSha256,
          JSON.stringify(checkedContextRefs),
          policyVersion,
          knowledgeSnapshotSha256,
          checkedTimestamp(startedAt, 'Agent run start time'),
        ],
      )).rows[0];
      return runRecord(inserted);
    });
  }

  async completeRun({
    runId,
    status,
    outputSha256 = null,
    errorCode = null,
    finishedAt = this.now(),
  }) {
    const id = requireUuid(runId, 'Agent run id');
    if (!['succeeded', 'failed', 'abstained'].includes(status)) {
      throw new Error('Agent run terminal status invalid');
    }
    if (status === 'succeeded') {
      if (errorCode !== null) throw new Error('Agent run error code conflict');
      requireSha256(outputSha256, 'Agent run output');
    } else {
      if (outputSha256 !== null) throw new Error('Agent run output conflict');
      if (typeof errorCode !== 'string' || !ERROR_CODE.test(errorCode)) {
        throw new Error('Agent run error code invalid');
      }
    }
    const updated = (await this.pool.query(
      `UPDATE agent_platform.agent_run
          SET status = $2, output_sha256 = $3, error_code = $4,
              finished_at = $5
        WHERE run_id = $1
          AND status = 'running'
        RETURNING run_id, agent_id, agent_version, catalog_version, task_kind,
                  scope_region, scope_shop_id, status, input_manifest_sha256,
                  context_refs, policy_version, knowledge_snapshot_sha256,
                  error_code, output_sha256, external_writes, started_at,
                  finished_at`,
      [
        id,
        status,
        outputSha256,
        errorCode,
        checkedTimestamp(finishedAt, 'Agent run finish time'),
      ],
    )).rows[0];
    if (!updated) throw new Error('Running agent run not found');
    return runRecord(updated);
  }

  async recordProposal({
    runId,
    proposalType,
    targetDomain,
    evidenceRefs,
    payload,
    catalog = AGENT_WORKFORCE_CATALOG,
    createdAt = this.now(),
  }) {
    validateAgentWorkforceCatalog(catalog);
    const catalogSha256 = sha256Json(catalog);
    const id = requireUuid(runId, 'Agent run id');
    if (!PROPOSAL_TYPE_SET.has(proposalType)) {
      throw new Error('Agent proposal type invalid');
    }
    if (typeof targetDomain !== 'string' || !TOKEN.test(targetDomain)) {
      throw new Error('Agent proposal target domain invalid');
    }
    const checkedEvidenceRefs = normalizedEvidenceRefs(evidenceRefs);
    const checkedPayload = safeProposalPayload(payload);
    const payloadSha256 = sha256Json(checkedPayload);
    const proposalKey = sha256Json({
      runId: id,
      proposalType,
      targetDomain,
      evidenceRefs: checkedEvidenceRefs,
      payloadSha256,
    });
    return transaction(this.pool, async (client) => {
      const run = (await client.query(
        `SELECT r.agent_id, r.catalog_version, r.status,
                release.catalog_sha256
           FROM agent_platform.agent_run r
           LEFT JOIN agent_platform.workforce_catalog_release release
             ON release.catalog_version = r.catalog_version
          WHERE r.run_id = $1`,
        [id],
      )).rows[0];
      if (!run) throw new Error('Agent run not found');
      if (run.status !== 'succeeded') {
        throw new Error('Agent proposal requires succeeded run');
      }
      if (
        run.catalog_version !== catalog.catalogVersion
        || run.catalog_sha256 !== catalogSha256
      ) {
        throw new Error('Agent run catalog version mismatch');
      }
      const candidate = resolveRegisteredAgent(run.agent_id, catalog);
      if (
        !candidate.proposalTypes.includes(proposalType)
        || !candidate.targetDomains.includes(targetDomain)
      ) {
        throw new Error('Agent proposal outside registered boundary');
      }
      const existingProposal = (await client.query(
        `SELECT proposal_id, proposal_key, run_id, proposal_type,
                target_domain, schema_version, evidence_refs,
                payload_sha256, created_at
           FROM agent_platform.proposal
          WHERE proposal_key = $1`,
        [proposalKey],
      )).rows[0];
      if (existingProposal) {
        return {
          ...proposalRecord(existingProposal),
          created: false,
        };
      }
      const proposalId = this.id();
      const inserted = (await client.query(
        `INSERT INTO agent_platform.proposal (
             proposal_id, proposal_key, run_id, proposal_type, target_domain,
             schema_version, evidence_refs, payload, payload_sha256, created_at
         )
         VALUES (
             $1, $2, $3, $4, $5, 'agent-proposal-envelope.v1',
             $6::text[], $7::jsonb, $8, $9
         )
         ON CONFLICT (proposal_key) DO NOTHING
         RETURNING proposal_id, proposal_key, run_id, proposal_type,
                   target_domain, schema_version, evidence_refs,
                   payload_sha256, created_at`,
        [
          proposalId,
          proposalKey,
          id,
          proposalType,
          targetDomain,
          checkedEvidenceRefs,
          JSON.stringify(checkedPayload),
          payloadSha256,
          checkedTimestamp(createdAt, 'Agent proposal creation time'),
        ],
      )).rows[0];
      if (inserted) {
        return {
          ...proposalRecord(inserted),
          created: true,
        };
      }
      const existing = (await client.query(
        `SELECT proposal_id, proposal_key, run_id, proposal_type,
                target_domain, schema_version, evidence_refs,
                payload_sha256, created_at
           FROM agent_platform.proposal
          WHERE proposal_key = $1`,
        [proposalKey],
      )).rows[0];
      if (!existing) throw new Error('Agent proposal idempotency record missing');
      return {
        ...proposalRecord(existing),
        created: false,
      };
    });
  }

  async listProposals({ runId = null, limit = 50 } = {}) {
    if (runId !== null) requireUuid(runId, 'Agent run id');
    const checkedLimit = Number(limit);
    if (!Number.isSafeInteger(checkedLimit) || checkedLimit < 1 || checkedLimit > 500) {
      throw new Error('Agent proposal limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT proposal_id, proposal_key, run_id, proposal_type,
              target_domain, schema_version, evidence_refs,
              payload_sha256, created_at
         FROM agent_platform.proposal
        WHERE ($1::uuid IS NULL OR run_id = $1)
        ORDER BY created_at DESC, proposal_id
        LIMIT $2`,
      [runId, checkedLimit],
    )).rows;
    return rows.map(proposalRecord);
  }

  async startCapabilityRun({
    agentId,
    capability,
    inputSha256,
    catalog = AGENT_WORKFORCE_CATALOG,
    startedAt = this.now(),
  }) {
    validateAgentWorkforceCatalog(catalog);
    const candidate = resolveRegisteredCapabilityAgent(agentId, catalog);
    if (candidate.status !== 'active') {
      throw new Error(`Capability agent inactive: ${agentId}`);
    }
    const definition = candidate.capabilities.find(
      (item) => item.capability === capability,
    );
    if (!definition) throw new Error('Capability unavailable for agent');
    requireSha256(inputSha256, 'Capability input');
    const runId = this.id();
    const leaseToken = crypto.randomUUID();
    const startedAtChecked = checkedTimestamp(
      startedAt,
      'Capability run start time',
    );
    const heartbeatAt = new Date(startedAtChecked).toISOString();
    const leaseExpiresAt = new Date(
      new Date(startedAtChecked).getTime() + this.capabilityLeaseMs,
    ).toISOString();
    const catalogSha256 = sha256Json(catalog);
    return transaction(this.pool, async (client) => {
      const activeCatalog = (await client.query(
        `SELECT catalog_version, catalog_sha256
           FROM agent_platform.workforce_catalog_release
          WHERE active = true
          LIMIT 1
          FOR SHARE`,
      )).rows[0];
      if (
        !activeCatalog
        || activeCatalog.catalog_version !== catalog.catalogVersion
        || activeCatalog.catalog_sha256 !== catalogSha256
      ) {
        throw new Error('Agent workforce catalog not active');
      }
      const row = (await client.query(
        `INSERT INTO agent_platform.capability_run (
             run_id, agent_id, agent_version, catalog_version, capability,
             handler_ref, mode, input_sha256, status, attempt_count,
             external_writes, started_at, lease_token, heartbeat_at,
             lease_expires_at
         )
         VALUES (
             $1, $2, $3, $4, $5, $6, 'deterministic_capability',
             $7, 'running', 1, 0, $8, $9, $10, $11
         )
         RETURNING run_id, agent_id, agent_version, catalog_version,
                   capability, handler_ref, mode, input_sha256, status,
                   attempt_count, external_writes, output_sha256,
                   error_code, started_at, finished_at`,
        [
          runId,
          candidate.agentId,
          candidate.version,
          catalog.catalogVersion,
          capability,
          definition.handlerRef,
          inputSha256,
          startedAtChecked,
          leaseToken,
          heartbeatAt,
          leaseExpiresAt,
        ],
      )).rows[0];
      return {
        runId: String(row.run_id),
        leaseToken,
        agentId: row.agent_id,
        capability: row.capability,
        handlerRef: row.handler_ref,
        status: row.status,
        attemptCount: Number(row.attempt_count),
        externalWrites: 0,
        inputSha256: row.input_sha256,
        startedAt: new Date(row.started_at).toISOString(),
        leaseExpiresAt,
      };
    });
  }

  async heartbeatCapabilityRun({
    runId,
    leaseToken,
    heartbeatAt = this.now(),
  }) {
    const id = requireUuid(runId, 'Capability run id');
    const token = requireUuid(leaseToken, 'Capability lease token');
    const heartbeat = checkedTimestamp(
      heartbeatAt,
      'Capability heartbeat time',
    );
    const leaseExpiresAt = new Date(
      new Date(heartbeat).getTime() + this.capabilityLeaseMs,
    ).toISOString();
    const row = (await this.pool.query(
      `UPDATE agent_platform.capability_run
          SET heartbeat_at = $3,
              lease_expires_at = $4
        WHERE run_id = $1
          AND lease_token = $2
          AND status = 'running'
        RETURNING run_id, heartbeat_at, lease_expires_at`,
      [id, token, heartbeat, leaseExpiresAt],
    )).rows[0];
    if (!row) throw new Error('Running capability run lease not found');
    return {
      runId: String(row.run_id),
      heartbeatAt: new Date(row.heartbeat_at).toISOString(),
      leaseExpiresAt: new Date(row.lease_expires_at).toISOString(),
    };
  }

  async completeCapabilityRun({
    runId,
    leaseToken,
    status,
    outputSha256 = null,
    errorCode = null,
    finishedAt = this.now(),
  }) {
    const id = requireUuid(runId, 'Capability run id');
    const token = requireUuid(leaseToken, 'Capability lease token');
    if (!['succeeded', 'failed', 'blocked'].includes(status)) {
      throw new Error('Capability run terminal status invalid');
    }
    if (status === 'succeeded') {
      if (errorCode !== null) throw new Error('Capability run error conflict');
      requireSha256(outputSha256, 'Capability output');
    } else {
      if (outputSha256 !== null) throw new Error('Capability run output conflict');
      if (typeof errorCode !== 'string' || !ERROR_CODE.test(errorCode)) {
        throw new Error('Capability run error code invalid');
      }
    }
    const row = (await this.pool.query(
      `UPDATE agent_platform.capability_run
          SET status = $3,
              output_sha256 = $4,
              error_code = $5,
              finished_at = $6
        WHERE run_id = $1
          AND lease_token = $2
          AND status = 'running'
        RETURNING run_id, agent_id, capability, handler_ref, status,
                  attempt_count, external_writes, input_sha256,
                  output_sha256, error_code, started_at, finished_at`,
      [
        id,
        token,
        status,
        outputSha256,
        errorCode,
        checkedTimestamp(finishedAt, 'Capability run finish time'),
      ],
    )).rows[0];
    if (!row) throw new Error('Running capability run not found');
    return {
      runId: String(row.run_id),
      agentId: row.agent_id,
      capability: row.capability,
      handlerRef: row.handler_ref,
      status: row.status,
      attemptCount: Number(row.attempt_count),
      externalWrites: 0,
      inputSha256: row.input_sha256,
      outputSha256: row.output_sha256,
      errorCode: row.error_code,
      startedAt: new Date(row.started_at).toISOString(),
      finishedAt: new Date(row.finished_at).toISOString(),
    };
  }

  async recoverExpiredCapabilityRuns({
    limit = 100,
    recoveredAt = this.now(),
  } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('Capability recovery limit invalid');
    }
    const finishedAt = checkedTimestamp(
      recoveredAt,
      'Capability recovery time',
    );
    const rows = (await this.pool.query(
      `WITH expired AS (
         SELECT run_id
           FROM agent_platform.capability_run
          WHERE status = 'running'
            AND lease_expires_at <= $1
          ORDER BY lease_expires_at, run_id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE agent_platform.capability_run run
          SET status = 'failed',
              error_code = 'CAPABILITY_LEASE_EXPIRED',
              finished_at = $1
         FROM expired
        WHERE run.run_id = expired.run_id
          AND run.status = 'running'
       RETURNING run.run_id`,
      [finishedAt, limit],
    )).rows;
    return {
      recovered: rows.length,
      errorCode: 'CAPABILITY_LEASE_EXPIRED',
      attemptCountRemains: 1,
      externalWrites: 0,
    };
  }

  async listCapabilityRuns({ agentId = null, limit = 50 } = {}) {
    if (
      agentId !== null
      && (typeof agentId !== 'string' || !/^[a-z][a-z0-9-]{2,119}$/.test(agentId))
    ) {
      throw new Error('Capability run agent filter invalid');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error('Capability run limit invalid');
    }
    const rows = (await this.pool.query(
      `SELECT run_id, agent_id, capability, handler_ref, status,
              attempt_count, external_writes, input_sha256,
              output_sha256, error_code, started_at, finished_at
         FROM agent_platform.capability_run
        WHERE ($1::text IS NULL OR agent_id = $1)
        ORDER BY started_at DESC, run_id
        LIMIT $2`,
      [agentId, limit],
    )).rows;
    return rows.map((row) => ({
      runId: String(row.run_id),
      agentId: row.agent_id,
      capability: row.capability,
      handlerRef: row.handler_ref,
      status: row.status,
      attemptCount: Number(row.attempt_count),
      externalWrites: 0,
      inputSha256: row.input_sha256,
      outputSha256: row.output_sha256,
      errorCode: row.error_code,
      startedAt: new Date(row.started_at).toISOString(),
      finishedAt: row.finished_at === null
        ? null
        : new Date(row.finished_at).toISOString(),
    }));
  }

  async snapshot() {
    const row = (await this.pool.query(
      `SELECT
          (SELECT catalog_version
             FROM agent_platform.workforce_catalog_release
            WHERE active = true
            LIMIT 1) AS active_catalog_version,
          (SELECT agent_count
             FROM agent_platform.workforce_catalog_release
            WHERE active = true
            LIMIT 1) AS agent_count,
          (SELECT active_agent_count
             FROM agent_platform.workforce_catalog_release
            WHERE active = true
            LIMIT 1) AS active_agent_count,
          (SELECT external_write_agent_count
             FROM agent_platform.workforce_catalog_release
            WHERE active = true
            LIMIT 1) AS external_write_agent_count,
          (SELECT count(*)
             FROM agent_platform.workforce_catalog_release
            WHERE active = true) AS active_catalog_releases,
          (SELECT count(*)
             FROM agent_platform.agent_run
            WHERE status = 'running') AS running_runs,
          (SELECT count(*)
             FROM agent_platform.agent_run
            WHERE status IN ('failed', 'abstained')
              AND finished_at > now() - interval '24 hours') AS failed_runs_24h,
          (SELECT count(*)
             FROM agent_platform.agent_run
            WHERE external_writes <> 0) AS external_write_runs,
          (SELECT count(*)
             FROM agent_platform.proposal
            WHERE created_at > now() - interval '24 hours') AS proposals_24h,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE status = 'running') AS capability_running_runs,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE status = 'failed'
              AND finished_at > now() - interval '24 hours') AS capability_failed_24h,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE external_writes <> 0) AS capability_external_write_runs,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE started_at > now() - interval '24 hours') AS capability_runs_24h,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE status = 'running'
              AND lease_expires_at <= now()) AS capability_expired_running,
          (SELECT count(*)
             FROM agent_platform.capability_run
            WHERE error_code = 'CAPABILITY_LEASE_EXPIRED'
              AND finished_at > now() - interval '24 hours')
             AS capability_lease_expired_24h,
          (SELECT COALESCE(
                    MAX(
                        EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000
                    ),
                    0
                  )::bigint
             FROM agent_platform.capability_run
            WHERE finished_at > now() - interval '24 hours')
             AS capability_longest_ms_24h`,
    )).rows[0];
    return {
      activeCatalogVersion: row.active_catalog_version ?? null,
      agentCount: Number(row.agent_count ?? 0),
      activeAgentCount: Number(row.active_agent_count ?? 0),
      externalWriteAgentCount: Number(row.external_write_agent_count ?? 0),
      activeCatalogReleases: Number(row.active_catalog_releases ?? 0),
      runningRuns: Number(row.running_runs ?? 0),
      failedRuns24h: Number(row.failed_runs_24h ?? 0),
      externalWriteRuns: Number(row.external_write_runs ?? 0),
      proposals24h: Number(row.proposals_24h ?? 0),
      capabilityRunsRunning: Number(row.capability_running_runs ?? 0),
      capabilityFailed24h: Number(row.capability_failed_24h ?? 0),
      capabilityExternalWriteRuns: Number(
        row.capability_external_write_runs ?? 0,
      ),
      capabilityRuns24h: Number(row.capability_runs_24h ?? 0),
      capabilityExpiredRunning: Number(
        row.capability_expired_running ?? 0,
      ),
      capabilityLeaseExpired24h: Number(
        row.capability_lease_expired_24h ?? 0,
      ),
      capabilityLongestMs24h: Number(
        row.capability_longest_ms_24h ?? 0,
      ),
    };
  }

  async verify() {
    const row = (await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'agent_platform_001_foundation'
          ) AS migration_present,
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'agent_platform_002_capability_runs'
          ) AS capability_migration_present,
          EXISTS (
            SELECT 1
              FROM meta.schema_migration
             WHERE version = 'agent_platform_003_capability_run_leases'
          ) AS capability_lease_migration_present,
          (SELECT count(*)::int
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'agent_platform'
              AND t.tgname = ANY($1::text[])
              AND t.tgisinternal = false
              AND t.tgenabled <> 'D') AS enabled_guards,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'agent_platform'
               AND c.relname = 'agent_run'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%external_writes = 0%'
          ) AS zero_write_constraint_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'agent_platform'
               AND c.relname = 'capability_run'
               AND con.contype = 'c'
               AND pg_get_constraintdef(con.oid) LIKE '%external_writes = 0%'
          ) AS capability_zero_write_constraint_present,
          EXISTS (
            SELECT 1
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'agent_platform'
               AND c.relname = 'capability_run'
               AND con.contype = 'c'
               AND con.conname = 'capability_run_lease_valid'
          ) AS capability_lease_constraint_present`,
      [[
        'agent_workforce_catalog_guard',
        'agent_run_guard',
        'agent_proposal_guard',
        'agent_capability_run_guard',
      ]],
    )).rows[0];
    const snapshot = await this.snapshot();
    const checks = {
      migrationPresent: row.migration_present === true,
      capabilityMigrationPresent: row.capability_migration_present === true,
      capabilityLeaseMigrationPresent:
        row.capability_lease_migration_present === true,
      workforceCatalogGuardPresent: Number(row.enabled_guards) >= 1,
      runGuardPresent: Number(row.enabled_guards) >= 2,
      proposalAppendOnlyGuardPresent: Number(row.enabled_guards) >= 3,
      capabilityRunGuardPresent: Number(row.enabled_guards) >= 4,
      zeroExternalWriteConstraintPresent:
        row.zero_write_constraint_present === true,
      capabilityZeroExternalWriteConstraintPresent:
        row.capability_zero_write_constraint_present === true,
      capabilityLeaseConstraintPresent:
        row.capability_lease_constraint_present === true,
      singleActiveCatalog: snapshot.activeCatalogReleases === 1,
      noExternalWriteAgents: snapshot.externalWriteAgentCount === 0,
      noExternalWriteRuns: snapshot.externalWriteRuns === 0,
      noExternalWriteCapabilityRuns:
        snapshot.capabilityExternalWriteRuns === 0,
    };
    return {
      ok: Object.values(checks).every(Boolean),
      schemaVersion: 'agent-platform-verification.v1',
      checks,
      snapshot,
    };
  }
}
