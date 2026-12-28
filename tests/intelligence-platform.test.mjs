import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  INTELLIGENCE_POLICY_CATALOG,
  INTELLIGENCE_POLICY_CATALOG_SHA256,
  policyByTrigger,
  validatePolicyCatalog,
} from '../intelligence-platform/policies.mjs';
import {
  scanKnowledgeRegistry,
} from '../intelligence-platform/knowledge-registry.mjs';
import {
  IntelligenceService,
} from '../intelligence-platform/service.mjs';
import {
  IntelligenceWorker,
} from '../intelligence-platform/worker.mjs';
import { sha256Bytes, sha256Json } from '../lib/domain-crypto.mjs';

const FIXED_TIME = '2026-12-28T00:00:00.000Z';

class DatabaseLocalDate extends Date {
  getFullYear() {
    return 2027;
  }

  getMonth() {
    return 0;
  }

  getDate() {
    return 24;
  }

  toISOString() {
    return '2027-01-23T16:00:00.000Z';
  }
}

function policyCatalog(overrides = {}) {
  return {
    schemaVersion: 'intelligence-policy-catalog.v1',
    catalogVersion: '2026-12-28.1',
    policies: [{
      id: 'signal.business-routing.v1',
      version: 1,
      mode: 'deterministic_internal',
      trigger: 'business_signal_received',
      allowedActions: ['business_card.create'],
      externalWrite: false,
      maximumExternalAttempts: 0,
      requiresExactApproval: false,
      requiresOfficialReadback: false,
      humanRole: 'review_business_card',
    }],
    ...overrides,
  };
}

function knowledgeDocument(overrides = {}) {
  const fields = {
    id: 'KB-LOC-001',
    title: 'Fixture knowledge',
    verified_at: '2026-12-25',
    review_by: '2027-02-01',
    status: 'active',
    ...overrides,
  };
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  return `---\n${lines.join('\n')}\n---\n\n# Fixture\n`;
}

async function knowledgeFixture(t, files) {
  const root = await fs.mkdtemp(
    path.join(process.cwd(), '.tmp-intelligence-test-'),
  );
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, 'knowledge', relativePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
  }
  return root;
}

function proposalRow(value) {
  return {
    proposal_id: value.proposalId,
    knowledge_id: value.knowledgeId,
    knowledge_path: value.path,
    content_sha256: value.contentSha256,
    reason_code: value.reasonCode,
    review_by: value.reviewBy,
    evidence: value.evidence,
    status: value.status,
    created_at: value.createdAt,
    updated_at: value.updatedAt,
    decided_at: value.decidedAt,
    decided_by_role: value.decidedByRole,
    decision_reason_sha256: value.decisionReasonSha256,
  };
}

function memoryPool() {
  const policyReleases = [];
  const proposals = [];
  const proposalsByDedupe = new Map();
  const actions = [];
  let sequence = 0;

  const client = {
    release() {},
    async query(sql, parameters = []) {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (
        query === 'BEGIN'
        || query === 'COMMIT'
        || query === 'ROLLBACK'
      ) {
        return { rows: [] };
      }
      if (
        query.startsWith('SELECT release_id, catalog_sha256, active')
        && query.includes('FROM intelligence.policy_release')
      ) {
        const release = policyReleases.find(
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
        query.startsWith('UPDATE intelligence.policy_release')
        && query.includes('SET active = false')
      ) {
        for (const release of policyReleases) {
          if (release.active) {
            release.active = false;
            release.superseded_at = FIXED_TIME;
          }
        }
        return { rows: [] };
      }
      if (query.startsWith('INSERT INTO intelligence.policy_release')) {
        policyReleases.push({
          releaseId: parameters[0],
          catalogVersion: parameters[1],
          catalogSha256: parameters[2],
          policyCount: parameters[3],
          catalog: JSON.parse(parameters[4]),
          active: true,
          superseded_at: null,
        });
        return { rows: [] };
      }
      if (
        query.startsWith('INSERT INTO intelligence.knowledge_review_proposal')
      ) {
        if (proposalsByDedupe.has(parameters[1])) return { rows: [] };
        const value = {
          proposalId: parameters[0],
          dedupeKey: parameters[1],
          knowledgeId: parameters[2],
          path: parameters[3],
          contentSha256: parameters[4],
          reasonCode: parameters[5],
          reviewBy: parameters[6],
          evidence: JSON.parse(parameters[7]),
          status: 'open',
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
          decidedAt: null,
          decidedByRole: null,
          decisionReasonSha256: null,
        };
        proposals.push(value);
        proposalsByDedupe.set(value.dedupeKey, value);
        return { rows: [proposalRow(value)] };
      }
      if (
        query.startsWith('INSERT INTO intelligence.knowledge_review_action')
      ) {
        if (query.includes("'proposal_dismissed'")) {
          actions.push({
            proposalId: parameters[0],
            actionCode: 'proposal_dismissed',
            actorRole: parameters[1],
            status: 'dismissed',
            reasonSha256: parameters[2],
          });
        } else if (parameters.length === 1) {
          actions.push({
            proposalId: parameters[0],
            actionCode: 'proposal_created',
            actorRole: 'intelligence_worker',
            status: 'open',
            reasonSha256: null,
          });
        } else {
          actions.push({
            proposalId: parameters[0],
            actionCode: parameters[1],
            actorRole: parameters[2],
            status: parameters[3],
            reasonSha256: parameters[4],
          });
        }
        return { rows: [] };
      }
      if (
        query.startsWith('SELECT proposal_id, dedupe_key')
        && query.includes('FROM intelligence.knowledge_review_proposal')
        && query.includes("WHERE status IN ('open', 'acknowledged')")
      ) {
        return {
          rows: proposals
            .filter(
              (value) => ['open', 'acknowledged'].includes(value.status),
            )
            .map((value) => ({
              proposal_id: value.proposalId,
              dedupe_key: value.dedupeKey,
            })),
        };
      }
      if (
        query.startsWith('SELECT proposal_id, knowledge_id, knowledge_path')
        && query.includes('WHERE dedupe_key = $1')
      ) {
        const value = proposalsByDedupe.get(parameters[0]);
        return { rows: value ? [proposalRow(value)] : [] };
      }
      if (
        query.startsWith('SELECT proposal_id, knowledge_id, knowledge_path')
        && query.includes('WHERE proposal_id = $1')
      ) {
        const value = proposals.find(
          (candidate) => candidate.proposalId === parameters[0],
        );
        return { rows: value ? [proposalRow(value)] : [] };
      }
      if (query.startsWith('UPDATE intelligence.knowledge_review_proposal')) {
        const value = proposals.find(
          (candidate) => candidate.proposalId === parameters[0],
        );
        assert.notEqual(value, undefined);
        if (query.includes("SET status = 'dismissed'")) {
          value.status = 'dismissed';
          value.updatedAt = FIXED_TIME;
          value.decidedAt = FIXED_TIME;
          value.decidedByRole = parameters[1];
          value.decisionReasonSha256 = parameters[2];
          return { rows: [proposalRow(value)] };
        }
        value.status = parameters[1];
        value.updatedAt = FIXED_TIME;
        value.decidedAt = ['completed', 'dismissed'].includes(parameters[1])
          ? FIXED_TIME
          : null;
        value.decidedByRole = value.decidedAt === null ? null : parameters[2];
        value.decisionReasonSha256 = value.decidedAt === null
          ? null
          : parameters[3];
        return { rows: [proposalRow(value)] };
      }
      if (
        query.startsWith('SELECT proposal_id, knowledge_id, knowledge_path')
        && query.includes("WHERE ($1 = 'all' OR status = $1)")
      ) {
        const rows = proposals
          .filter((value) => parameters[0] === 'all'
            || value.status === parameters[0])
          .slice(0, parameters[1])
          .map(proposalRow);
        return { rows };
      }
      if (query.startsWith('SELECT (SELECT count(*)')) {
        const active = policyReleases.filter((release) => release.active);
        const open = proposals.filter(
          (value) => ['open', 'acknowledged'].includes(value.status),
        );
        const overdue = proposals.filter(
          (value) => value.status === 'open'
            && value.reviewBy !== null
            && value.reviewBy < new Date().toISOString().slice(0, 10),
        );
        const oldest = open
          .map((value) => value.reviewBy)
          .filter((value) => value !== null)
          .sort()[0] ?? null;
        return {
          rows: [{
            open_proposals: String(open.length),
            overdue_proposals: String(overdue.length),
            oldest_review_date: oldest,
            active_policy_version: active[0]?.catalogVersion ?? null,
            active_policy_sha256: active[0]?.catalogSha256 ?? null,
            active_policy_releases: String(active.length),
          }],
        };
      }
      throw new Error(`Unexpected memory-pool query: ${query}`);
    },
  };

  const pool = {
    async connect() {
      return client;
    },
    async query(sql, parameters) {
      return client.query(sql, parameters);
    },
  };
  return {
    pool,
    policyReleases,
    proposals,
    actions,
    id() {
      sequence += 1;
      return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    },
  };
}

function proposalInput(overrides = {}) {
  return {
    dedupeKey: 'a'.repeat(64),
    knowledgeId: 'KB-OFF-001',
    path: 'knowledge/official/001.md',
    contentSha256: 'b'.repeat(64),
    reasonCode: 'KNOWLEDGE_REVIEW_OVERDUE',
    reviewBy: '2026-12-27',
    evidence: {
      ruleVersion: 'knowledge-review.v1',
      asOfDate: '2026-12-28',
    },
    ...overrides,
  };
}

test('policy catalog is frozen, stable and enforces external-write boundaries', () => {
  assert.equal(Object.isFrozen(INTELLIGENCE_POLICY_CATALOG), true);
  assert.equal(Object.isFrozen(INTELLIGENCE_POLICY_CATALOG.policies), true);
  assert.equal(
    INTELLIGENCE_POLICY_CATALOG_SHA256,
    sha256Json(INTELLIGENCE_POLICY_CATALOG),
  );
  assert.equal(
    policyByTrigger('approved_business_card').id,
    'external-write.controlled.v1',
  );
  assert.equal(
    validatePolicyCatalog(policyCatalog()).schemaVersion,
    'intelligence-policy-catalog.v1',
  );
  assert.throws(
    () => validatePolicyCatalog(policyCatalog({
      policies: [{
        ...policyCatalog().policies[0],
        externalWrite: 'false',
      }],
    })),
    /externalWrite invalid/,
  );
  assert.throws(
    () => validatePolicyCatalog(policyCatalog({
      policies: [{
        ...policyCatalog().policies[0],
        allowedActions: ['tool_factory.single_send'],
      }],
    })),
    /internal boundary invalid/,
  );
  assert.throws(
    () => validatePolicyCatalog(policyCatalog({
      policies: [{
        ...policyCatalog().policies[0],
        externalWrite: true,
        mode: 'human_approved',
        allowedActions: ['tool_factory.single_send'],
        maximumExternalAttempts: 2,
        requiresExactApproval: true,
        requiresOfficialReadback: true,
      }],
    })),
    /unsafe external write/,
  );
});

test('knowledge scan detects due, overdue, invalid and duplicate records', async (t) => {
  const root = await knowledgeFixture(t, {
    'official/active.md': knowledgeDocument({
      id: 'KB-OFF-001',
      source_type: 'official-help',
      source_url: 'https://example.test/active',
    }),
    'official/due.md': knowledgeDocument({
      id: 'KB-OFF-002',
      review_by: '2027-01-11',
      source_type: 'official-help',
      source_url: 'https://example.test/due',
    }),
    'local/overdue.md': knowledgeDocument({
      id: 'KB-LOC-001',
      review_by: '2026-12-27',
    }),
    'official/no-evidence.md': knowledgeDocument({
      id: 'KB-OFF-003',
      source_type: 'official-help',
    }),
    'local/missing-frontmatter.md': '# No metadata\n',
    'local/bad-date.md': knowledgeDocument({
      id: 'KB-LOC-002',
      review_by: '2026-02-30',
    }),
    'playbooks/duplicate-a.md': knowledgeDocument({
      id: 'KB-PLY-001',
    }),
    'playbooks/duplicate-b.md': knowledgeDocument({
      id: 'KB-PLY-001',
    }),
  });

  const result = await scanKnowledgeRegistry({
    projectRoot: root,
    asOf: '2026-12-28T08:00:00.000Z',
  });
  const byPath = new Map(
    result.proposals.map((candidate) => [candidate.path, candidate]),
  );
  assert.equal(result.discovered, 8);
  assert.equal(byPath.has('knowledge/official/active.md'), false);
  assert.equal(
    byPath.get('knowledge/official/due.md').reasonCode,
    'KNOWLEDGE_REVIEW_DUE_SOON',
  );
  assert.equal(
    byPath.get('knowledge/official/due.md').evidence.remainingDays,
    14,
  );
  assert.equal(
    byPath.get('knowledge/local/overdue.md').reasonCode,
    'KNOWLEDGE_REVIEW_OVERDUE',
  );
  assert.equal(
    byPath.get('knowledge/official/no-evidence.md').reasonCode,
    'KNOWLEDGE_SOURCE_EVIDENCE_MISSING',
  );
  assert.equal(
    byPath.get('knowledge/local/missing-frontmatter.md').reasonCode,
    'KNOWLEDGE_FRONTMATTER_MISSING',
  );
  assert.equal(
    byPath.get('knowledge/local/bad-date.md').reasonCode,
    'KNOWLEDGE_INVALID_REVIEW_BY',
  );
  assert.equal(
    byPath.get('knowledge/playbooks/duplicate-a.md').reasonCode,
    'KNOWLEDGE_ID_DUPLICATE',
  );
  assert.equal(
    byPath.get('knowledge/playbooks/duplicate-b.md').reasonCode,
    'KNOWLEDGE_ID_DUPLICATE',
  );
  for (const candidate of result.proposals) {
    assert.match(candidate.path, /^knowledge\//);
    assert.doesNotMatch(candidate.path, /\\/);
    assert.match(candidate.dedupeKey, /^[0-9a-f]{64}$/);
  }
});

test('knowledge scan accepts CRLF front matter', async (t) => {
  const content = knowledgeDocument({
    source_type: 'official-help',
    source_url: 'https://example.test/crlf',
  }).replaceAll('\n', '\r\n');
  const root = await knowledgeFixture(t, {
    'official/crlf.md': content,
  });
  const result = await scanKnowledgeRegistry({
    projectRoot: root,
    asOf: '2026-12-28T00:00:00.000Z',
  });
  assert.equal(result.discovered, 1);
  assert.deepEqual(result.proposals, []);
});

test('knowledge scan accepts official URL arrays, MCP tool evidence and declared conflicts', async (t) => {
  const common = [
    'source_type: official-help-and-mcp',
    'verified_at: 2026-12-28',
    'review_by: 2027-02-01',
  ];
  const root = await knowledgeFixture(t, {
    'official/url-array.md': [
      '---',
      'id: KB-OFF-101',
      'title: URL array',
      ...common,
      'source_url:',
      '  - https://example.test/one',
      '  - https://example.test/two',
      'status: active',
      '---',
      '',
    ].join('\n'),
    'official/mcp-tool.md': [
      '---',
      'id: KB-OFF-102',
      'title: MCP tool',
      ...common,
      'source_tool: campaign_gmv_max_create',
      'status: active',
      '---',
      '',
    ].join('\n'),
    'official/conflict.md': [
      '---',
      'id: KB-OFF-103',
      'title: Declared conflict',
      ...common,
      'source_url: https://example.test/conflict',
      'source_tools:',
      '  - campaign_gmv_max_session_create',
      '  - campaign_gmv_max_session_update',
      'status: active-with-conflict',
      '---',
      '',
    ].join('\n'),
    'official/invalid-url.md': [
      '---',
      'id: KB-OFF-104',
      'title: Invalid URL',
      ...common,
      'source_url:',
      '  - https://example.test/valid',
      '  - http://example.test/insecure',
      'source_tool: campaign_gmv_max_create',
      'status: active',
      '---',
      '',
    ].join('\n'),
  });
  const result = await scanKnowledgeRegistry({
    projectRoot: root,
    asOf: '2026-12-28T00:00:00.000Z',
  });
  const byPath = new Map(
    result.proposals.map((candidate) => [candidate.path, candidate]),
  );
  assert.equal(byPath.has('knowledge/official/url-array.md'), false);
  assert.equal(byPath.has('knowledge/official/mcp-tool.md'), false);
  assert.equal(byPath.has('knowledge/official/conflict.md'), false);
  assert.equal(
    byPath.get('knowledge/official/invalid-url.md').reasonCode,
    'KNOWLEDGE_SOURCE_EVIDENCE_MISSING',
  );
});

test('intelligence worker creates idempotent proposals without modification', async (t) => {
  const dueContent = knowledgeDocument({
    id: 'KB-LOC-001',
    review_by: '2027-01-05',
  });
  const root = await knowledgeFixture(t, {
    'local/due.md': dueContent,
  });
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  const worker = new IntelligenceWorker({
    service,
    projectRoot: root,
    now: () => new Date('2026-12-28T00:00:00.000Z'),
  });

  const first = await worker.runOnce();
  const second = await worker.runOnce();
  assert.equal(first.policy.created, true);
  assert.equal(second.policy.created, false);
  assert.equal(first.knowledge.created, 1);
  assert.equal(first.knowledge.existing, 0);
  assert.equal(second.knowledge.created, 0);
  assert.equal(second.knowledge.existing, 1);
  assert.equal(first.externalWrites, 0);
  assert.equal(first.knowledgeFilesModified, 0);
  assert.equal(memory.proposals.length, 1);
  assert.equal(memory.actions.length, 1);
  assert.equal(
    await fs.readFile(path.join(root, 'knowledge/local/due.md'), 'utf8'),
    dueContent,
  );
});

test('knowledge review idempotency preserves PostgreSQL date semantics', async () => {
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  const input = proposalInput({ reviewBy: '2027-01-24' });
  const created = await service.proposeKnowledgeReview(input);
  assert.equal(created.reviewBy, '2027-01-24');
  memory.proposals[0].reviewBy = new DatabaseLocalDate(
    '2027-01-23T16:00:00.000Z',
  );
  const duplicate = await service.proposeKnowledgeReview(input);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.proposalId, created.proposalId);
  assert.equal(duplicate.reviewBy, '2027-01-24');
});

test('knowledge worker dismisses proposals that the current deterministic scan no longer detects', async (t) => {
  const root = await knowledgeFixture(t, {
    'local/due.md': knowledgeDocument({
      id: 'KB-LOC-001',
      review_by: '2027-01-05',
    }),
  });
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  const worker = new IntelligenceWorker({
    service,
    projectRoot: root,
    now: () => new Date('2026-12-28T00:00:00.000Z'),
  });
  await worker.runOnce();
  assert.equal(memory.proposals[0].status, 'open');

  await fs.writeFile(
    path.join(root, 'knowledge/local/due.md'),
    knowledgeDocument({
      id: 'KB-LOC-001',
      review_by: '2027-03-01',
    }),
    'utf8',
  );
  const reconciled = await worker.runOnce();
  assert.equal(reconciled.knowledge.reconciled.dismissed, 1);
  assert.equal(memory.proposals[0].status, 'dismissed');
  assert.equal(memory.proposals[0].decidedByRole, 'intelligence_worker');
  assert.equal(
    memory.actions.at(-1).actionCode,
    'proposal_dismissed',
  );
});

test('policy publication is idempotent, immutable and leaves one active release', async () => {
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  const firstCatalog = policyCatalog();
  const first = await service.publishPolicyCatalog(firstCatalog);
  const duplicate = await service.publishPolicyCatalog(firstCatalog);
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.releaseId, first.releaseId);
  assert.equal(duplicate.catalogSha256, sha256Json(firstCatalog));

  const changed = structuredClone(firstCatalog);
  changed.policies[0].humanRole = 'different_reviewer';
  await assert.rejects(
    () => service.publishPolicyCatalog(changed),
    /content changed/,
  );

  const nextCatalog = policyCatalog({
    catalogVersion: '2026-12-29.1',
  });
  const next = await service.publishPolicyCatalog(nextCatalog);
  assert.equal(next.created, true);
  assert.equal(
    memory.policyReleases.filter((release) => release.active).length,
    1,
  );
  assert.equal(
    memory.policyReleases.find((release) => release.active).catalogVersion,
    '2026-12-29.1',
  );
});

test('knowledge proposals preserve evidence binding and terminal audit trail', async () => {
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  const input = proposalInput();
  const created = await service.proposeKnowledgeReview(input);
  const duplicate = await service.proposeKnowledgeReview(input);
  assert.equal(created.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.proposalId, created.proposalId);

  await assert.rejects(
    () => service.proposeKnowledgeReview({
      ...input,
      evidence: { ...input.evidence, remainingDays: -1 },
    }),
    /idempotency conflict/,
  );

  const acknowledged = await service.decideKnowledgeReview({
    proposalId: created.proposalId,
    decision: 'acknowledge',
    actorRole: 'human_operator',
  });
  assert.equal(acknowledged.status, 'acknowledged');
  const completed = await service.decideKnowledgeReview({
    proposalId: created.proposalId,
    decision: 'complete',
    actorRole: 'human_operator',
    reason: 'official source rechecked',
  });
  assert.equal(completed.status, 'completed');
  assert.equal(
    completed.decisionReasonSha256,
    sha256Bytes(Buffer.from('official source rechecked')),
  );
  const repeated = await service.decideKnowledgeReview({
    proposalId: created.proposalId,
    decision: 'complete',
    actorRole: 'human_operator',
  });
  assert.equal(repeated.duplicate, true);
  await assert.rejects(
    () => service.decideKnowledgeReview({
      proposalId: created.proposalId,
      decision: 'dismiss',
      actorRole: 'human_operator',
    }),
    /already finished/,
  );
  assert.equal(memory.actions.length, 3);
  assert.deepEqual(
    memory.actions.map((action) => action.status),
    ['open', 'acknowledged', 'completed'],
  );
  assert.doesNotMatch(JSON.stringify(memory.actions), /official source rechecked/);

  const listed = await service.listProposals({ status: 'completed' });
  assert.equal(listed.length, 1);
  const snapshot = await service.snapshot();
  assert.equal(snapshot.openProposals, 0);
});

test('knowledge service validates real dates and scoped paths', async () => {
  const memory = memoryPool();
  const service = new IntelligenceService({
    pool: memory.pool,
    id: memory.id,
  });
  await assert.rejects(
    () => service.proposeKnowledgeReview(proposalInput({
      reviewBy: '2026-02-30',
    })),
    /due date invalid/,
  );
  await assert.rejects(
    () => service.proposeKnowledgeReview(proposalInput({
      path: 'knowledge/../../secret.md',
    })),
    /path invalid/,
  );
  await assert.rejects(
    () => service.proposeKnowledgeReview(proposalInput({
      path: 'knowledge/official/../secret.md',
    })),
    /path invalid/,
  );
});

test('intelligence migration declares immutable audit guards and idempotent schema', async () => {
  const migration = await fs.readFile(
    path.join(
      process.cwd(),
      'intelligence-platform',
      'migrations',
      '001_intelligence_foundation.sql',
    ),
    'utf8',
  );
  assert.match(migration, /CREATE SCHEMA IF NOT EXISTS intelligence/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS intelligence_policy_one_active_idx/);
  assert.match(migration, /intelligence policy releases cannot be deleted/);
  assert.match(migration, /NEW\.review_by IS DISTINCT FROM OLD\.review_by/);
  assert.match(migration, /intelligence knowledge proposal transition invalid/);
  assert.match(migration, /intelligence knowledge review actions are append-only/);
  assert.match(migration, /ON CONFLICT \(version\) DO NOTHING/);
});
