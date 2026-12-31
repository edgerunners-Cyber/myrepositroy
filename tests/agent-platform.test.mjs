import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { sha256Json } from '../lib/domain-crypto.mjs';
import {
  AGENT_WORKFORCE_CATALOG,
  AGENT_WORKFORCE_CATALOG_SHA256,
  agentWorkforceSummary,
  validateAgentWorkforceCatalog,
} from '../agent-platform/catalog.mjs';
import { AgentPlatformService } from '../agent-platform/service.mjs';
import { AgentPlatformWorker } from '../agent-platform/worker.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';
const RUN_INPUT = Object.freeze({
  inputManifestSha256: 'a'.repeat(64),
  contextRefs: [{ kind: 'architecture', version: 'v1' }],
  policyVersion: '2026-12-28.1',
  knowledgeSnapshotSha256: 'b'.repeat(64),
});

function mutableCatalog() {
  return structuredClone(AGENT_WORKFORCE_CATALOG);
}

function agentPool() {
  const releases = [];
  const runs = [];
  const proposals = [];
  const capabilityRuns = [];
  const events = [];
  let verificationRow = {
    migration_present: true,
    capability_migration_present: true,
    capability_lease_migration_present: true,
    enabled_guards: 4,
    zero_write_constraint_present: true,
    capability_zero_write_constraint_present: true,
    capability_lease_constraint_present: true,
  };

  async function handleQuery(sql, parameters = []) {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
      events.push(query);
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT release_id, catalog_sha256, active')
      && query.includes('FROM agent_platform.workforce_catalog_release')
    ) {
      const release = releases.find(
        (candidate) => candidate.catalogVersion === parameters[0],
      );
      return {
        rows: release
          ? [{
            release_id: release.releaseId,
            catalog_sha256: release.catalogSha256,
            active: release.active,
          }]
          : [],
      };
    }
    if (
      query.startsWith('UPDATE agent_platform.workforce_catalog_release')
      && query.includes('SET active = false')
    ) {
      for (const release of releases) {
        if (release.active) release.active = false;
      }
      return { rows: [] };
    }
    if (
      query.startsWith('INSERT INTO agent_platform.workforce_catalog_release')
    ) {
      releases.push({
        releaseId: parameters[0],
        catalogVersion: parameters[1],
        catalogSha256: parameters[2],
        agentCount: parameters[3],
        activeAgentCount: parameters[4],
        externalWriteAgentCount: parameters[5],
        catalog: JSON.parse(parameters[6]),
        active: true,
      });
      return { rows: [] };
    }
    if (
      query.startsWith('SELECT catalog_version, catalog_sha256')
      && query.includes('FROM agent_platform.workforce_catalog_release')
      && query.includes('WHERE active = true')
    ) {
      const release = releases.find((candidate) => candidate.active);
      return {
        rows: release
          ? [{
            catalog_version: release.catalogVersion,
            catalog_sha256: release.catalogSha256,
          }]
          : [],
      };
    }
    if (query.startsWith('INSERT INTO agent_platform.agent_run')) {
      const run = {
        run_id: parameters[0],
        agent_id: parameters[1],
        agent_version: parameters[2],
        catalog_version: parameters[3],
        task_kind: parameters[4],
        scope_region: 'SG',
        scope_shop_id: parameters[5],
        status: 'running',
        input_manifest_sha256: parameters[6],
        context_refs: JSON.parse(parameters[7]),
        policy_version: parameters[8],
        knowledge_snapshot_sha256: parameters[9],
        error_code: null,
        output_sha256: null,
        external_writes: 0,
        started_at: parameters[10],
        finished_at: null,
      };
      runs.push(run);
      return { rows: [run] };
    }
    if (query.startsWith('INSERT INTO agent_platform.capability_run')) {
      const run = {
        run_id: parameters[0],
        agent_id: parameters[1],
        agent_version: parameters[2],
        catalog_version: parameters[3],
        capability: parameters[4],
        handler_ref: parameters[5],
        mode: 'deterministic_capability',
        input_sha256: parameters[6],
        status: 'running',
        attempt_count: 1,
        external_writes: 0,
        output_sha256: null,
        error_code: null,
        started_at: parameters[7],
        finished_at: null,
        lease_token: parameters[8],
        heartbeat_at: parameters[9],
        lease_expires_at: parameters[10],
      };
      capabilityRuns.push(run);
      return { rows: [run] };
    }
    if (
      query.startsWith('UPDATE agent_platform.capability_run')
      && query.includes('SET status = $3')
    ) {
      const run = capabilityRuns.find(
        (candidate) => candidate.run_id === parameters[0]
          && candidate.lease_token === parameters[1]
          && candidate.status === 'running',
      );
      if (!run) return { rows: [] };
      Object.assign(run, {
        status: parameters[2],
        output_sha256: parameters[3],
        error_code: parameters[4],
        finished_at: parameters[5],
      });
      return { rows: [run] };
    }
    if (
      query.startsWith('UPDATE agent_platform.capability_run')
      && query.includes('SET heartbeat_at = $3')
    ) {
      const run = capabilityRuns.find(
        (candidate) => candidate.run_id === parameters[0]
          && candidate.lease_token === parameters[1]
          && candidate.status === 'running',
      );
      if (!run) return { rows: [] };
      run.heartbeat_at = parameters[2];
      run.lease_expires_at = parameters[3];
      return { rows: [run] };
    }
    if (query.startsWith('WITH expired AS')) {
      const cutoff = new Date(parameters[0]).getTime();
      const rows = capabilityRuns
        .filter((run) => run.status === 'running'
          && new Date(run.lease_expires_at).getTime() <= cutoff)
        .slice(0, parameters[1]);
      for (const run of rows) {
        run.status = 'failed';
        run.error_code = 'CAPABILITY_LEASE_EXPIRED';
        run.finished_at = parameters[0];
      }
      return { rows: rows.map((run) => ({ run_id: run.run_id })) };
    }
    if (
      query.startsWith('SELECT run_id, agent_id, capability, handler_ref')
      && query.includes('FROM agent_platform.capability_run')
    ) {
      return {
        rows: capabilityRuns
          .filter((run) => parameters[0] === null || run.agent_id === parameters[0])
          .slice(0, parameters[1]),
      };
    }
    if (
      query.startsWith('UPDATE agent_platform.agent_run')
      && query.includes('SET status = $2')
    ) {
      const run = runs.find(
        (candidate) => candidate.run_id === parameters[0]
          && candidate.status === 'running',
      );
      if (!run) return { rows: [] };
      Object.assign(run, {
        status: parameters[1],
        output_sha256: parameters[2],
        error_code: parameters[3],
        finished_at: parameters[4],
      });
      return { rows: [run] };
    }
    if (
      query.startsWith('SELECT r.agent_id, r.catalog_version, r.status')
      && query.includes('FROM agent_platform.agent_run r')
    ) {
      const run = runs.find((candidate) => candidate.run_id === parameters[0]);
      const release = run
        ? releases.find(
          (candidate) => candidate.catalogVersion === run.catalog_version,
        )
        : null;
      return {
        rows: run
          ? [{
            agent_id: run.agent_id,
            catalog_version: run.catalog_version,
            status: run.status,
            catalog_sha256: release?.catalogSha256 ?? null,
          }]
          : [],
      };
    }
    if (query.startsWith('INSERT INTO agent_platform.proposal')) {
      const existing = proposals.find(
        (candidate) => candidate.proposal_key === parameters[1],
      );
      if (existing) return { rows: [] };
      const proposal = {
        proposal_id: parameters[0],
        proposal_key: parameters[1],
        run_id: parameters[2],
        proposal_type: parameters[3],
        target_domain: parameters[4],
        schema_version: 'agent-proposal-envelope.v1',
        evidence_refs: parameters[5],
        payload: JSON.parse(parameters[6]),
        payload_sha256: parameters[7],
        created_at: parameters[8],
      };
      proposals.push(proposal);
      return { rows: [proposal] };
    }
    if (
      query.startsWith('SELECT proposal_id, proposal_key, run_id')
      && query.includes('WHERE proposal_key = $1')
    ) {
      const proposal = proposals.find(
        (candidate) => candidate.proposal_key === parameters[0],
      );
      return { rows: proposal ? [proposal] : [] };
    }
    if (
      query.startsWith('SELECT proposal_id, proposal_key, run_id')
      && query.includes('WHERE ($1::uuid IS NULL OR run_id = $1)')
    ) {
      const rows = proposals
        .filter(
          (candidate) => parameters[0] === null
            || candidate.run_id === parameters[0],
        )
        .sort((left, right) => (
          right.created_at.localeCompare(left.created_at)
          || left.proposal_id.localeCompare(right.proposal_id)
        ))
        .slice(0, parameters[1]);
      return { rows };
    }
    if (query.includes('AS active_catalog_version')) {
      const active = releases.find((release) => release.active) ?? null;
      return {
        rows: [{
          active_catalog_version: active?.catalogVersion ?? null,
          agent_count: active?.agentCount ?? 0,
          active_agent_count: active?.activeAgentCount ?? 0,
          external_write_agent_count: active?.externalWriteAgentCount ?? 0,
          active_catalog_releases:
            releases.filter((release) => release.active).length,
          running_runs: runs.filter((run) => run.status === 'running').length,
          failed_runs_24h: runs.filter(
            (run) => ['failed', 'abstained'].includes(run.status),
          ).length,
          external_write_runs: runs.filter(
            (run) => run.external_writes !== 0,
          ).length,
          proposals_24h: proposals.length,
          capability_running_runs: capabilityRuns.filter(
            (run) => run.status === 'running',
          ).length,
          capability_failed_24h: capabilityRuns.filter(
            (run) => run.status === 'failed',
          ).length,
          capability_external_write_runs: 0,
          capability_runs_24h: capabilityRuns.length,
          capability_expired_running: 0,
          capability_lease_expired_24h: capabilityRuns.filter(
            (run) => run.error_code === 'CAPABILITY_LEASE_EXPIRED',
          ).length,
          capability_longest_ms_24h: 1,
        }],
      };
    }
    if (query.includes('AS migration_present')) {
      return { rows: [verificationRow] };
    }
    throw new Error(`Unexpected agent-platform query: ${query}`);
  }

  const client = {
    release() {},
    async query(sql, parameters) {
      return handleQuery(sql, parameters);
    },
  };
  return {
    pool: {
      async connect() {
        return client;
      },
      async query(sql, parameters) {
        return handleQuery(sql, parameters);
      },
    },
    events,
    proposals,
    capabilityRuns,
    releases,
    runs,
    setVerificationRow(value) {
      verificationRow = value;
    },
  };
}

test('agent catalog fixes proposal and deterministic capability agents inside zero-write boundaries', () => {
  assert.equal(validateAgentWorkforceCatalog(), AGENT_WORKFORCE_CATALOG);
  assert.equal(
    AGENT_WORKFORCE_CATALOG_SHA256,
    sha256Json(AGENT_WORKFORCE_CATALOG),
  );
  assert.deepEqual(agentWorkforceSummary(), {
    agentCount: 20,
    activeAgentCount: 20,
    proposalAgentCount: 4,
    capabilityAgentCount: 16,
    capabilityCount: 22,
    externalWriteAgentCount: 0,
  });
  assert.equal(
    AGENT_WORKFORCE_CATALOG.profiles.every(
      (profile) => profile.scope.region === 'SG'
        && profile.scope.shopIds.length === 1
        && profile.scope.shopIds[0] === '8647084055408379024'
        && profile.approvalAuthority === false
        && profile.dispatchAuthority === false
        && profile.externalWriteAllowed === false
        && profile.credentialAccess === false
        && profile.forbiddenActions.includes('approve_request')
        && profile.forbiddenActions.includes('dispatch_external_action')
        && profile.forbiddenActions.includes('execute_registered_tool')
        && profile.forbiddenActions.includes('write_external_platform')
        && profile.forbiddenActions.includes('read_credentials'),
    ),
    true,
  );
  assert.equal(
    AGENT_WORKFORCE_CATALOG.capabilityProfiles.every(
      (profile) => profile.mode === 'deterministic_capability'
        && profile.approvalAuthority === false
        && profile.dispatchAuthority === false
        && profile.externalWriteAllowed === false
        && profile.credentialAccess === false
        && profile.arbitraryToolSelectionAllowed === false
        && profile.capabilities.every(
          (item) => item.maximumAttempts === 1
            && item.externalWrites === 0,
        ),
    ),
    true,
  );
});

test('agent catalog rejects authority expansion and credential fields', () => {
  for (const field of [
    'approvalAuthority',
    'dispatchAuthority',
    'externalWriteAllowed',
    'credentialAccess',
  ]) {
    const catalog = mutableCatalog();
    catalog.profiles[0][field] = true;
    assert.throws(
      () => validateAgentWorkforceCatalog(catalog),
      /Agent workforce boundary invalid/,
    );
  }
  const removedAction = mutableCatalog();
  removedAction.profiles[0].forbiddenActions =
    removedAction.profiles[0].forbiddenActions.filter(
      (action) => action !== 'approve_request',
    );
  assert.throws(
    () => validateAgentWorkforceCatalog(removedAction),
    /Agent workforce boundary invalid/,
  );
  const credentials = mutableCatalog();
  credentials.profiles[0].apiKey = 'forbidden';
  assert.throws(
    () => validateAgentWorkforceCatalog(credentials),
    /credential field forbidden/,
  );
});

test('agent migration makes runs and proposals immutable and evidence-bound', async () => {
  const sql = await fs.readFile(
    path.resolve(
      'agent-platform',
      'migrations',
      '001_agent_platform_foundation.sql',
    ),
    'utf8',
  );
  assert.match(sql, /external_write_agent_count integer NOT NULL DEFAULT 0/);
  assert.match(sql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/);
  assert.match(sql, /REFERENCES agent_platform\.workforce_catalog_release/);
  assert.match(sql, /agent workforce catalog releases cannot be deleted/);
  assert.match(sql, /finished agent run is immutable/);
  assert.match(sql, /agent proposals are append-only and immutable/);
  assert.match(sql, /agent proposal requires succeeded run inside registered boundary/);
  assert.match(sql, /BEFORE INSERT OR UPDATE OR DELETE ON agent_platform\.proposal/);
  const capabilitySql = await fs.readFile(
    path.resolve(
      'agent-platform',
      'migrations',
      '002_capability_agent_runs.sql',
    ),
    'utf8',
  );
  assert.match(capabilitySql, /attempt_count integer NOT NULL DEFAULT 1 CHECK \(attempt_count = 1\)/);
  assert.match(capabilitySql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/);
  assert.match(capabilitySql, /capability run outside active registered boundary/);
  assert.match(capabilitySql, /finished capability run is immutable/);
  const leaseSql = await fs.readFile(
    path.resolve(
      'agent-platform',
      'migrations',
      '003_capability_run_leases.sql',
    ),
    'utf8',
  );
  assert.match(leaseSql, /ADD COLUMN IF NOT EXISTS lease_token uuid/);
  assert.match(leaseSql, /capability_run_lease_valid/);
  assert.match(leaseSql, /capability run heartbeat invalid/);
  assert.match(leaseSql, /finished capability run is immutable/);
});

test('agent service registers runs and proposals idempotently without writes', async () => {
  const fake = agentPool();
  const ids = [
    '00000000-0000-4000-8000-000000000201',
    '00000000-0000-4000-8000-000000000202',
    '00000000-0000-4000-8000-000000000203',
    '00000000-0000-4000-8000-000000000204',
  ];
  let idIndex = 0;
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => ids[idIndex++],
    now: () => new Date(FIXED_TIME),
  });

  const firstRelease = await service.publishWorkforceCatalog();
  assert.deepEqual(firstRelease, {
    releaseId: ids[0],
    catalogVersion: AGENT_WORKFORCE_CATALOG.catalogVersion,
    catalogSha256: AGENT_WORKFORCE_CATALOG_SHA256,
    agentCount: 20,
    activeAgentCount: 20,
    proposalAgentCount: 4,
    capabilityAgentCount: 16,
    capabilityCount: 22,
    externalWriteAgentCount: 0,
    created: true,
    active: true,
  });
  const secondRelease = await service.publishWorkforceCatalog();
  assert.equal(secondRelease.created, false);
  assert.equal(secondRelease.releaseId, ids[0]);

  const run = await service.startRun({
    agentId: 'sg-data-steward',
    taskKind: 'inspect_data_quality',
    ...RUN_INPUT,
  });
  assert.equal(run.runId, ids[1]);
  assert.equal(run.status, 'running');
  assert.equal(run.externalWrites, 0);

  await assert.rejects(
    () => service.recordProposal({
      runId: run.runId,
      proposalType: 'data_quality_finding',
      targetDomain: 'data_platform',
      evidenceRefs: ['RUN_DATA_QUALITY_001'],
      payload: { findings: 1 },
    }),
    /requires succeeded run/,
  );

  const completed = await service.completeRun({
    runId: run.runId,
    status: 'succeeded',
    outputSha256: 'c'.repeat(64),
  });
  assert.equal(completed.status, 'succeeded');
  await assert.rejects(
    () => service.completeRun({
      runId: run.runId,
      status: 'failed',
      errorCode: 'SECOND_TRANSITION',
    }),
    /Running agent run not found/,
  );

  const proposalInput = {
    runId: run.runId,
    proposalType: 'data_quality_finding',
    targetDomain: 'data_platform',
    evidenceRefs: ['RUN_DATA_QUALITY_001'],
    payload: { findings: 1 },
  };
  const proposal = await service.recordProposal(proposalInput);
  assert.equal(proposal.created, true);
  assert.equal(proposal.proposalId, ids[2]);
  const duplicate = await service.recordProposal(proposalInput);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.proposalId, proposal.proposalId);
  assert.equal(fake.proposals.length, 1);

  const listed = await service.listProposals({ runId: run.runId });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].payloadSha256, sha256Json({ findings: 1 }));

  const failedRun = await service.startRun({
    agentId: 'sg-data-steward',
    taskKind: 'inspect_source_health',
    ...RUN_INPUT,
  });
  assert.equal(failedRun.runId, ids[3]);
  const failed = await service.completeRun({
    runId: failedRun.runId,
    status: 'failed',
    errorCode: 'SOURCE_UNAVAILABLE',
  });
  assert.equal(failed.status, 'failed');

  const snapshot = await service.snapshot();
  assert.equal(
    snapshot.activeCatalogVersion,
    AGENT_WORKFORCE_CATALOG.catalogVersion,
  );
  assert.equal(snapshot.agentCount, 20);
  assert.equal(snapshot.activeAgentCount, 20);
  assert.equal(snapshot.externalWriteAgentCount, 0);
  assert.equal(snapshot.activeCatalogReleases, 1);
  assert.equal(snapshot.runningRuns, 0);
  assert.equal(snapshot.failedRuns24h, 1);
  assert.equal(snapshot.externalWriteRuns, 0);
  assert.equal(snapshot.proposals24h, 1);
  assert.equal(idIndex, 4);
});

test('agent service rejects unregistered task, scope and proposal boundaries', async () => {
  const fake = agentPool();
  let next = 1;
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
    now: () => new Date(FIXED_TIME),
  });
  await service.publishWorkforceCatalog();

  await assert.rejects(
    () => service.startRun({
      agentId: 'unregistered-agent',
      taskKind: 'inspect_data_quality',
      ...RUN_INPUT,
    }),
    /Registered agent not found/,
  );
  await assert.rejects(
    () => service.startRun({
      agentId: 'sg-data-steward',
      taskKind: 'draft_business_card',
      ...RUN_INPUT,
    }),
    /task kind unavailable/,
  );
  await assert.rejects(
    () => service.startRun({
      agentId: 'sg-data-steward',
      taskKind: 'inspect_data_quality',
      scopeShopId: '9999999999999999999',
      ...RUN_INPUT,
    }),
    /scope unavailable/,
  );

  const run = await service.startRun({
    agentId: 'sg-data-steward',
    taskKind: 'inspect_data_quality',
    ...RUN_INPUT,
  });
  await service.completeRun({
    runId: run.runId,
    status: 'succeeded',
    outputSha256: 'c'.repeat(64),
  });
  await assert.rejects(
    () => service.recordProposal({
      runId: run.runId,
      proposalType: 'business_signal',
      targetDomain: 'business_platform',
      evidenceRefs: ['BOUNDARY_001'],
      payload: { ok: true },
    }),
    /outside registered boundary/,
  );
  await assert.rejects(
    () => service.recordProposal({
      runId: run.runId,
      proposalType: 'data_quality_finding',
      targetDomain: 'tool_factory',
      evidenceRefs: ['BOUNDARY_001'],
      payload: { ok: true },
    }),
    /outside registered boundary/,
  );
});

test('agent service rejects credential, URL, mention and oversized payloads', async () => {
  const fake = agentPool();
  let next = 1;
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
    now: () => new Date(FIXED_TIME),
  });
  await service.publishWorkforceCatalog();
  const run = await service.startRun({
    agentId: 'sg-data-steward',
    taskKind: 'draft_daily_data_report',
    ...RUN_INPUT,
  });
  await service.completeRun({
    runId: run.runId,
    status: 'succeeded',
    outputSha256: 'c'.repeat(64),
  });
  const base = {
    runId: run.runId,
    proposalType: 'daily_report',
    targetDomain: 'data_platform',
    evidenceRefs: ['RUN_REPORT_001'],
  };
  await assert.rejects(
    () => service.recordProposal({
      ...base,
      payload: { apiKey: 'forbidden' },
    }),
    /credential/i,
  );
  await assert.rejects(
    () => service.recordProposal({
      ...base,
      payload: { link: 'https://example.invalid/report' },
    }),
    /unsafe text/,
  );
  await assert.rejects(
    () => service.recordProposal({
      ...base,
      payload: { owner: 'person@example.invalid' },
    }),
    /unsafe text/,
  );
  await assert.rejects(
    () => service.recordProposal({
      ...base,
      payload: { report: 'x'.repeat(65_536) },
    }),
    /size invalid/,
  );
});

test('agent service records deterministic capability runs with one attempt and zero writes', async () => {
  const fake = agentPool();
  let next = 1;
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
    now: () => new Date(FIXED_TIME),
  });
  await service.publishWorkforceCatalog();
  const inputSha256 = 'd'.repeat(64);
  const run = await service.startCapabilityRun({
    agentId: 'sg-capability-workflow-agent',
    capability: 'workflow.tap.plan',
    inputSha256,
  });
  assert.equal(run.status, 'running');
  assert.equal(run.attemptCount, 1);
  assert.equal(run.externalWrites, 0);
  assert.equal(run.handlerRef, 'run_external_workflow:tap.plan');
  assert.match(run.leaseToken, /^[0-9a-f-]{36}$/);
  assert.equal(new Date(run.leaseExpiresAt).getTime() > Date.parse(FIXED_TIME), true);
  await assert.rejects(
    () => service.startCapabilityRun({
      agentId: 'sg-capability-workflow-agent',
      capability: 'optimization.evidence.batch.read',
      inputSha256,
    }),
    /Capability unavailable/u,
  );
  const completed = await service.completeCapabilityRun({
    runId: run.runId,
    leaseToken: run.leaseToken,
    status: 'succeeded',
    outputSha256: 'e'.repeat(64),
  });
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.externalWrites, 0);
  assert.equal(completed.attemptCount, 1);
  const listed = await service.listCapabilityRuns({
    agentId: 'sg-capability-workflow-agent',
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].outputSha256, 'e'.repeat(64));
});

test('capability run leases heartbeat and recover expired work without retry', async () => {
  const fake = agentPool();
  let current = new Date(FIXED_TIME);
  let next = 1;
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
    now: () => new Date(current),
  });
  await service.publishWorkforceCatalog();
  const run = await service.startCapabilityRun({
    agentId: 'sg-capability-data-agent',
    capability: 'data.control_plane.health.snapshot',
    inputSha256: 'f'.repeat(64),
  });
  current = new Date(Date.parse(FIXED_TIME) + 90_000);
  const heartbeat = await service.heartbeatCapabilityRun({
    runId: run.runId,
    leaseToken: run.leaseToken,
  });
  assert.equal(
    Date.parse(heartbeat.leaseExpiresAt),
    Date.parse(FIXED_TIME) + 90_000 + 120_000,
  );
  current = new Date(Date.parse(FIXED_TIME) + 150_000);
  assert.equal(
    (await service.recoverExpiredCapabilityRuns()).recovered,
    0,
  );
  current = new Date(Date.parse(FIXED_TIME) + 211_000);
  const recovery = await service.recoverExpiredCapabilityRuns();
  assert.equal(recovery.recovered, 1);
  assert.equal(recovery.attemptCountRemains, 1);
  assert.equal(recovery.externalWrites, 0);
  const listed = await service.listCapabilityRuns({
    agentId: 'sg-capability-data-agent',
  });
  assert.equal(listed[0].status, 'failed');
  assert.equal(listed[0].errorCode, 'CAPABILITY_LEASE_EXPIRED');
  assert.equal(listed[0].attemptCount, 1);
});

test('agent worker publishes only the governed catalog', async () => {
  let calls = 0;
  const worker = new AgentPlatformWorker({
    service: {
      async recoverExpiredCapabilityRuns() {
        return {
          recovered: 0,
          errorCode: 'CAPABILITY_LEASE_EXPIRED',
          attemptCountRemains: 1,
          externalWrites: 0,
        };
      },
      async publishWorkforceCatalog() {
        calls += 1;
        return {
          releaseId: '00000000-0000-4000-8000-000000000301',
          catalogVersion: AGENT_WORKFORCE_CATALOG.catalogVersion,
          catalogSha256: AGENT_WORKFORCE_CATALOG_SHA256,
          created: calls === 1,
          active: true,
        };
      },
      async snapshot() {
        return {};
      },
    },
  });
  const result = await worker.runOnce();
  assert.equal(result.schemaVersion, 'agent-platform-worker-result.v1');
  assert.equal(result.catalog.agentCount, 20);
  assert.equal(result.catalog.externalWriteAgentCount, 0);
  assert.equal(result.approvalAuthority, false);
  assert.equal(result.dispatchAuthority, false);
  assert.equal(result.leaseRecovery.recovered, 0);
  assert.equal(result.externalWrites, 0);
});

test('agent verification fails closed without guards or zero-write storage', async () => {
  const fake = agentPool();
  const service = new AgentPlatformService({
    pool: fake.pool,
    id: () => '00000000-0000-4000-8000-000000000401',
  });
  await service.publishWorkforceCatalog();
  const passed = await service.verify();
  assert.equal(passed.ok, true);
  assert.equal(passed.schemaVersion, 'agent-platform-verification.v1');
  assert.equal(passed.checks.migrationPresent, true);
  assert.equal(passed.checks.workforceCatalogGuardPresent, true);
  assert.equal(passed.checks.runGuardPresent, true);
  assert.equal(passed.checks.proposalAppendOnlyGuardPresent, true);
  assert.equal(passed.checks.zeroExternalWriteConstraintPresent, true);
  assert.equal(passed.checks.singleActiveCatalog, true);
  assert.equal(passed.checks.noExternalWriteAgents, true);
  assert.equal(passed.checks.noExternalWriteRuns, true);

  fake.setVerificationRow({
    migration_present: false,
    enabled_guards: 1,
    zero_write_constraint_present: false,
  });
  const failed = await service.verify();
  assert.equal(failed.ok, false);
  assert.equal(failed.checks.migrationPresent, false);
  assert.equal(failed.checks.runGuardPresent, false);
  assert.equal(failed.checks.proposalAppendOnlyGuardPresent, false);
  assert.equal(failed.checks.zeroExternalWriteConstraintPresent, false);
});
