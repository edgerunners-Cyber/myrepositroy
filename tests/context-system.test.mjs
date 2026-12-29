import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  auditContext,
  buildContextPack,
  canonicalCheckpointJson,
  computeContextCheckpointIntegrity,
  contextCheckpointBudgets,
  contextCheckpointPath,
  contextBudgetWarning,
  coreContextFiles,
  formatContextCheckpointRecovery,
  inactiveDecisionReason,
  readContextCheckpoint,
  summarizeEvidenceStatuses,
  validateContextCheckpointDocument,
  validateContextCheckpointSchema,
  writeContextCheckpoint,
} from '../lib/context-system.mjs';
import {
  buildEvidenceHotSummary,
  diffEvidenceHotSummary,
  queryEvidenceIndex,
  writeEvidenceHotSummary,
} from '../lib/context-evidence.mjs';

function fixtureEvidenceIndex() {
  return {
    schema_version: 1,
    updated_at: '2026-12-28T08:00:00.000Z',
    policy: {
      active_evidence_must_match_hash: true,
      superseded_evidence_is_never_deleted: true,
    },
    evidence: [
      {
        id: 'EV-TEST-REPORT-001',
        kind: 'report',
        status: 'active',
        source: 'tiktok_shop.report',
        path: 'reports/test-report.json',
        sha256: 'a'.repeat(64),
        generated_at: '2026-12-22T10:00:00.000Z',
        data_as_of: { orders: '2026-12-22T09:00:00.000Z' },
        validation: {
          status: 'passed',
          assertion_count: 3,
          command: 'npm run test:context',
        },
        summary: '测试报告证据',
      },
      {
        id: 'EV-TEST-DESIGN-001',
        kind: 'design',
        status: 'active',
        source: 'project.design',
        path: 'docs/test-design.md',
        sha256: 'b'.repeat(64),
        generated_at: '2026-12-23T10:00:00.000Z',
        validation: { status: 'not_applicable' },
        summary: '测试设计证据',
      },
    ],
  };
}

test('context budget warns only in the final ten percent', () => {
  assert.equal(contextBudgetWarning(900, 1000), null);
  assert.equal(
    contextBudgetWarning(901, 1000),
    'budget near limit: 901/1000 bytes (91%)',
  );
  assert.equal(
    contextBudgetWarning(1000, 1000),
    'budget near limit: 1000/1000 bytes (100%)',
  );
  assert.equal(contextBudgetWarning(1001, 1000), null);
});

test('evidence snapshot summarizes passed items and keeps exceptions', () => {
  const lines = summarizeEvidenceStatuses([
    { id: 'EV-1', status: 'fresh', validation: 'passed' },
    { id: 'EV-2', status: 'fresh', validation: 'passed_with_limits' },
    { id: 'EV-3', status: 'stale', validation: 'passed' },
    { id: 'EV-4', status: 'missing', validation: 'unknown' },
  ]);
  assert.deepEqual(lines, [
    'summary: fresh=2; stale=1; missing=1',
    '- EV-2: fresh; validation=passed_with_limits',
    '- EV-3: stale; validation=passed',
    '- EV-4: missing; validation=unknown',
  ]);
});

test('empty evidence snapshot uses a stable compact marker', () => {
  assert.deepEqual(
    summarizeEvidenceStatuses([]),
    ['No evidence status available.'],
  );
});

test('inactive decisions cannot return to the hot context pack', () => {
  assert.equal(
    inactiveDecisionReason({ status: 'approved' }),
    null,
  );
  assert.equal(
    inactiveDecisionReason({ status: 'accepted' }),
    null,
  );
  assert.equal(
    inactiveDecisionReason({ status: 'superseded' }),
    'decision is not current: status=superseded',
  );
  assert.equal(
    inactiveDecisionReason({ status: 'approved', current_effective: 'false' }),
    'decision is not current: current_effective=false',
  );
});

test('task context pack keeps startup layer and task references only', () => {
  const projectRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.context-pack-test-'),
  );
  try {
    const files = {
      'AGENTS.md': '# Rules\n',
      'context/index.md': '# Index\n',
      'context/current-state.md': '# State\n',
      'context/architecture.md': '# Stable architecture\n',
      'context/tasks/TASK-TEST-001.md': [
        '---',
        'id: TASK-TEST-001',
        'status: active',
        'decision_files:',
        '  - context/decisions/DEC-TEST-001.md',
        'handoff_files:',
        '  - context/handoffs/test.md',
        '---',
        '# Task',
      ].join('\n'),
      'context/decisions/DEC-TEST-001.md': '# Decision\n',
      'context/handoffs/test.md': '# Handoff\n',
    };
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(projectRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, content, 'utf8');
    }

    const pack = buildContextPack({
      projectRoot,
      taskId: 'TASK-TEST-001',
    });
    assert.deepEqual(pack.contentFiles, [
      'AGENTS.md',
      'context/index.md',
      'context/current-state.md',
      'context/tasks/TASK-TEST-001.md',
      'context/decisions/DEC-TEST-001.md',
      'context/handoffs/test.md',
    ]);
    assert.equal(
      pack.content.includes('<!-- BEGIN FILE context/architecture.md -->'),
      false,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

function writeFixtureProject(index = fixtureEvidenceIndex()) {
  const projectRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.context-evidence-test-'),
  );
  fs.mkdirSync(path.join(projectRoot, 'context'), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, 'context', 'evidence-index.json'),
    `${JSON.stringify(index, null, 2)}\n`,
    'utf8',
  );
  return projectRoot;
}

test('hot evidence summary keeps compact ids, counts, recent items, and queries', () => {
  const index = fixtureEvidenceIndex();
  const hot = buildEvidenceHotSummary(index);
  const serialized = JSON.stringify(hot);

  assert.equal(hot.source_index, 'context/evidence-index.json');
  assert.equal(hot.counts.total, 2);
  assert.deepEqual(hot.counts.by_status, { active: 2 });
  assert.deepEqual(hot.counts.by_kind, { design: 1, report: 1 });
  assert.deepEqual(hot.ids.active, [
    'EV-TEST-DESIGN-001',
    'EV-TEST-REPORT-001',
  ]);
  assert.equal(hot.recent_active.length, 2);
  assert.equal(
    hot.recent_active[0].id,
    'EV-TEST-DESIGN-001',
  );
  assert.equal(
    hot.query.content,
    'npm run context:evidence -- --id=<evidence-id> --content',
  );
  assert.equal(serialized.includes('data_as_of'), false);
  assert.equal(serialized.includes('a'.repeat(64)), false);
  assert.deepEqual(
    diffEvidenceHotSummary(hot, hot),
    [],
  );

  const changed = structuredClone(index);
  changed.evidence[0].summary = '发生变化';
  assert.deepEqual(
    diffEvidenceHotSummary(
      buildEvidenceHotSummary(changed),
      hot,
    ),
    ['recent_active'],
  );
});

test('evidence query returns summaries and supports all common filters', () => {
  const projectRoot = writeFixtureProject();
  try {
    const summary = queryEvidenceIndex(projectRoot, {
      source: 'report',
      kind: 'report',
      status: 'active',
      hash: 'aaaa',
      from: '2026-12-22',
      to: '2026-12-22',
    });

    assert.equal(summary.filters.detail, false);
    assert.equal(summary.total_matched, 1);
    assert.equal(summary.returned, 1);
    assert.equal(summary.evidence[0].id, 'EV-TEST-REPORT-001');
    assert.equal(
      Object.hasOwn(summary.evidence[0], 'data_as_of'),
      false,
    );
    assert.equal(
      Object.hasOwn(summary.evidence[0], 'sha256'),
      true,
    );

    const detail = queryEvidenceIndex(projectRoot, {
      id: 'EV-TEST-REPORT-001',
      detail: true,
    });
    assert.equal(detail.filters.detail, true);
    assert.deepEqual(
      detail.evidence[0],
      fixtureEvidenceIndex().evidence[0],
    );

    const limited = queryEvidenceIndex(projectRoot, { limit: 1 });
    assert.equal(limited.returned, 1);
    assert.equal(limited.result_truncated, true);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('evidence content is read on demand with hash and size guards', () => {
  const projectRoot = writeFixtureProject();
  try {
    const reportBytes = Buffer.from('{"ok":true}\n', 'utf8');
    const reportPath = path.join(projectRoot, 'reports', 'test-report.json');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, reportBytes);
    const index = fixtureEvidenceIndex();
    index.evidence[0].sha256 = crypto
      .createHash('sha256')
      .update(reportBytes)
      .digest('hex');
    fs.writeFileSync(
      path.join(projectRoot, 'context', 'evidence-index.json'),
      `${JSON.stringify(index, null, 2)}\n`,
      'utf8',
    );

    const result = queryEvidenceIndex(projectRoot, {
      id: 'EV-TEST-REPORT-001',
      content: true,
      maxBytes: 5,
    });
    assert.equal(result.filters.content, true);
    assert.equal(result.evidence[0].content, '{"ok"');
    assert.equal(result.evidence[0].file.size_bytes, reportBytes.length);
    assert.equal(result.evidence[0].file.hash_matches_index, true);
    assert.equal(result.evidence[0].file.content_truncated, true);
    assert.equal(result.evidence[0].file.content_bytes_returned, 5);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('evidence query rejects malformed filters and unsafe content requests', () => {
  const projectRoot = writeFixtureProject();
  try {
    assert.throws(
      () => queryEvidenceIndex(projectRoot, { hash: 'xyz' }),
      /hash must be/,
    );
    assert.throws(
      () => queryEvidenceIndex(projectRoot, { from: 'not-a-time' }),
      /from must be an ISO date or timestamp/,
    );
    assert.throws(
      () =>
        queryEvidenceIndex(projectRoot, {
          from: '2026-12-23',
          to: '2026-12-22',
        }),
      /from must not be later than to/,
    );
    assert.throws(
      () => queryEvidenceIndex(projectRoot, { limit: 0 }),
      /limit must be/,
    );
    assert.throws(
      () => queryEvidenceIndex(projectRoot, { content: true }),
      /content query requires --id/,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('hot evidence layer is written atomically from the full index', () => {
  const projectRoot = writeFixtureProject();
  try {
    const writtenResult = writeEvidenceHotSummary(projectRoot);
    const written = JSON.parse(
      fs.readFileSync(
        path.join(projectRoot, 'context', 'evidence-hot.json'),
        'utf8',
      ),
    );

    assert.equal(writtenResult.bytes > 0, true);
    assert.deepEqual(
      diffEvidenceHotSummary(
        buildEvidenceHotSummary(fixtureEvidenceIndex()),
        written,
      ),
      [],
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

function runTempGit(projectRoot, args) {
  return execFileSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createCheckpointProject() {
  const projectRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.context-checkpoint-test-'),
  );
  runTempGit(projectRoot, ['init']);
  runTempGit(projectRoot, ['config', 'user.email', 'test@example.invalid']);
  runTempGit(projectRoot, ['config', 'user.name', 'Checkpoint Test']);
  fs.writeFileSync(path.join(projectRoot, 'fixture.txt'), 'one\n', 'utf8');
  runTempGit(projectRoot, ['add', 'fixture.txt']);
  runTempGit(projectRoot, ['commit', '-m', 'fixture one']);
  return projectRoot;
}

function checkpointDraft(overrides = {}) {
  return {
    schema_version: 1,
    task_id: 'TASK-CONTEXT-001',
    status: 'in_progress',
    objective: 'Verify compact context recovery.',
    phase: 'verification',
    latest_commit: 'ignored',
    completed: ['checkpoint implementation'],
    pending: ['run regression'],
    verification: ['10 existing context tests passed'],
    agent_status: ['main active'],
    blockers: [],
    updated_at: 'ignored',
    next_action: 'Run the checkpoint regression suite.',
    integrity_sha256: 'ignored',
    ...overrides,
  };
}

function writeRawCheckpoint(projectRoot, document) {
  const complete = {
    ...document,
    latest_commit: runTempGit(projectRoot, ['rev-parse', 'HEAD']),
    updated_at: '2026-12-29T03:30:00.000Z',
    integrity_sha256: '0'.repeat(64),
  };
  complete.integrity_sha256 =
    computeContextCheckpointIntegrity(complete);
  const target = path.join(projectRoot, contextCheckpointPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${JSON.stringify(complete, null, 2)}\n`,
    'utf8',
  );
  return complete;
}

function createAuditProject(document = checkpointDraft()) {
  const projectRoot = createCheckpointProject();
  for (const relativePath of coreContextFiles) {
    const absolutePath = path.join(projectRoot, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, '# Fixture\n', 'utf8');
  }
  const evidenceIndex = {
    schema_version: 1,
    updated_at: '2026-12-29T00:00:00.000Z',
    policy: {
      active_evidence_must_match_hash: true,
      superseded_evidence_is_never_deleted: true,
    },
    evidence: [],
  };
  fs.writeFileSync(
    path.join(projectRoot, 'context', 'evidence-index.json'),
    `${JSON.stringify(evidenceIndex)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projectRoot, 'context', 'evidence-hot.json'),
    `${JSON.stringify(buildEvidenceHotSummary(evidenceIndex))}\n`,
    'utf8',
  );
  if (document) {
    writeContextCheckpoint(projectRoot, document);
  }
  return projectRoot;
}

test('checkpoint writes, validates, and recovers compact state', () => {
  const projectRoot = createCheckpointProject();
  try {
    const fixedTime = new Date('2026-12-29T03:30:00.000Z');
    const written = writeContextCheckpoint(
      projectRoot,
      checkpointDraft(),
      { now: fixedTime },
    );
    const recovery = readContextCheckpoint(projectRoot);
    const output = formatContextCheckpointRecovery(recovery);

    assert.equal(written.bytes <= contextCheckpointBudgets.bytes, true);
    assert.equal(recovery.bytes, written.bytes);
    assert.equal(recovery.checkpoint.updated_at, fixedTime.toISOString());
    assert.equal(
      recovery.checkpoint.latest_commit,
      runTempGit(projectRoot, ['rev-parse', 'HEAD']),
    );
    assert.deepEqual(recovery.git, {
      head: recovery.checkpoint.latest_commit,
      relation: 'current',
      ahead_commits: 0,
    });
    assert.deepEqual(
      JSON.parse(
        fs.readFileSync(
          path.join(projectRoot, contextCheckpointPath),
          'utf8',
        ),
      ),
      recovery.checkpoint,
    );
    assert.match(output, /checkpoint: valid/);
    assert.match(output, /next_action: Run the checkpoint regression suite\./);
    assert.equal(
      Buffer.byteLength(output, 'utf8') <= contextCheckpointBudgets.bytes,
      true,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('checkpoint integrity uses recursive stable object key ordering', () => {
  const first = checkpointDraft();
  delete first.updated_at;
  delete first.integrity_sha256;
  first.latest_commit = 'a'.repeat(40);
  const reordered = Object.fromEntries(
    Object.entries(first).reverse(),
  );
  assert.equal(
    canonicalCheckpointJson(first),
    canonicalCheckpointJson(reordered),
  );
  assert.equal(
    computeContextCheckpointIntegrity(first),
    computeContextCheckpointIntegrity(reordered),
  );
});

test('checkpoint strict schema rejects extra fields and invalid types', () => {
  const valid = {
    ...checkpointDraft(),
    latest_commit: 'a'.repeat(40),
    updated_at: '2026-12-29T03:30:00.000Z',
    integrity_sha256: 'b'.repeat(64),
  };
  assert.doesNotThrow(() => validateContextCheckpointSchema(valid));
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      unexpected: true,
    }),
    /unexpected fields: unexpected/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      pending: ['ok', 2],
    }),
    /pending must contain only non-empty strings/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      updated_at: 'Dec 29 2026',
    }),
    /updated_at must be an ISO timestamp/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      updated_at: '2026-02-30T00:00:00.000Z',
    }),
    /updated_at must be an ISO timestamp/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      updated_at: '2026-12-29T00:00:00+24:00',
    }),
    /updated_at must be an ISO timestamp/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      latest_commit: 'not-a-sha',
    }),
    /latest_commit must be a 40 or 64 character lowercase Git SHA/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      next_action: 'Run\u001b[31m tests.',
    }),
    /next_action must not contain control characters/,
  );
  assert.throws(
    () => validateContextCheckpointSchema({
      ...valid,
      integrity_sha256: 123,
    }),
    /integrity_sha256 must be a 64 character lowercase SHA-256/,
  );
  assert.throws(
    () => validateContextCheckpointDocument({
      ...valid,
      integrity_sha256: 'c'.repeat(64),
    }),
    /integrity_sha256 does not match/,
  );
});

test('checkpoint rejects secrets and private data without overwriting state', () => {
  const projectRoot = createCheckpointProject();
  try {
    writeContextCheckpoint(projectRoot, checkpointDraft());
    const original = fs.readFileSync(
      path.join(projectRoot, contextCheckpointPath),
      'utf8',
    );
    const sensitiveValues = [
      `sk-${'a'.repeat(32)}`,
      'access_token=abcdefgh12345678',
      'token: abcdefgh12345678',
      'Cookie: sessionid=abcdefgh12345678',
      'eyJabcdefgh.abcdefgh.abcdefgh',
      'https://example.invalid/file?X-Amz-Signature=abcdef',
      'owner@example.com',
      '+65 8123 4567',
      '8123 4567',
      'Buyer: Jane Doe',
      'order_note: call the customer',
      'waybill_url: local-label',
    ];
    for (const sensitiveValue of sensitiveValues) {
      assert.throws(
        () =>
          writeContextCheckpoint(
            projectRoot,
            checkpointDraft({ objective: sensitiveValue }),
          ),
        /forbidden/,
          sensitiveValue,
      );
      assert.equal(
        fs.readFileSync(
          path.join(projectRoot, contextCheckpointPath),
          'utf8',
        ),
        original,
      );
    }
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('checkpoint rename failure preserves the old file and removes temp data', () => {
  const projectRoot = createCheckpointProject();
  try {
    writeContextCheckpoint(projectRoot, checkpointDraft());
    const target = path.join(projectRoot, contextCheckpointPath);
    const original = fs.readFileSync(target, 'utf8');
    const directory = path.dirname(target);
    assert.throws(
      () =>
        writeContextCheckpoint(
          projectRoot,
          checkpointDraft({ objective: 'Replacement must not land.' }),
          {
            fileSystem: {
              ...fs,
              renameSync() {
                const error = new Error('simulated rename failure');
                error.code = 'EIO';
                throw error;
              },
            },
          },
        ),
      /simulated rename failure/,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), original);
    assert.equal(
      fs.readdirSync(directory).some((name) => name.endsWith('.tmp')),
      false,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('checkpoint rejects oversize drafts without replacing the old file', () => {
  const projectRoot = createCheckpointProject();
  try {
    writeContextCheckpoint(projectRoot, checkpointDraft());
    const original = fs.readFileSync(
      path.join(projectRoot, contextCheckpointPath),
      'utf8',
    );
    assert.throws(
      () =>
        writeContextCheckpoint(
          projectRoot,
          checkpointDraft({
            pending: ['x'.repeat(contextCheckpointBudgets.bytes + 1)],
          }),
        ),
      /checkpoint exceeds 12288 bytes/,
    );
    assert.equal(
      fs.readFileSync(
        path.join(projectRoot, contextCheckpointPath),
        'utf8',
      ),
      original,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('checkpoint detects tampering and accepts linear descendant commits', () => {
  const projectRoot = createCheckpointProject();
  try {
    writeContextCheckpoint(projectRoot, checkpointDraft());
    fs.writeFileSync(path.join(projectRoot, 'fixture.txt'), 'two\n', 'utf8');
    runTempGit(projectRoot, ['add', 'fixture.txt']);
    runTempGit(projectRoot, ['commit', '-m', 'fixture two']);

    const recovery = readContextCheckpoint(projectRoot);
    assert.equal(recovery.git.relation, 'ahead');
    assert.equal(recovery.git.ahead_commits, 1);

    const target = path.join(projectRoot, contextCheckpointPath);
    const tampered = fs
      .readFileSync(target, 'utf8')
      .replace('Verify compact context recovery.', 'Tampered objective.');
    fs.writeFileSync(target, tampered, 'utf8');
    assert.throws(
      () => readContextCheckpoint(projectRoot),
      /integrity_sha256 does not match/,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('checkpoint rejects divergent Git history as a conflict', () => {
  const projectRoot = createCheckpointProject();
  try {
    const firstCommit = runTempGit(projectRoot, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(projectRoot, 'fixture.txt'), 'two\n', 'utf8');
    runTempGit(projectRoot, ['add', 'fixture.txt']);
    runTempGit(projectRoot, ['commit', '-m', 'fixture two']);
    writeContextCheckpoint(projectRoot, checkpointDraft());

    runTempGit(projectRoot, ['switch', '-c', 'alternate', firstCommit]);
    fs.writeFileSync(path.join(projectRoot, 'alternate.txt'), 'alt\n', 'utf8');
    runTempGit(projectRoot, ['add', 'alternate.txt']);
    runTempGit(projectRoot, ['commit', '-m', 'alternate']);
    assert.throws(
      () => readContextCheckpoint(projectRoot),
      /Git conflict/,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('task context pack adds a checkpoint snapshot without changing content files', () => {
  const projectRoot = createCheckpointProject();
  try {
    const files = {
      'AGENTS.md': '# Rules\n',
      'context/index.md': '# Index\n',
      'context/current-state.md': '# State\n',
      'context/tasks/TASK-TEST-001.md': [
        '---',
        'id: TASK-TEST-001',
        'status: active',
        '---',
        '# Task',
      ].join('\n'),
    };
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(projectRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, content, 'utf8');
    }
    writeContextCheckpoint(projectRoot, checkpointDraft());
    const pack = buildContextPack({
      projectRoot,
      taskId: 'TASK-TEST-001',
    });
    assert.deepEqual(pack.contentFiles, [
      'AGENTS.md',
      'context/index.md',
      'context/current-state.md',
      'context/tasks/TASK-TEST-001.md',
    ]);
    assert.equal(
      pack.content.includes('<!-- BEGIN CHECKPOINT SNAPSHOT -->'),
      true,
    );
    assert.equal(
      pack.content.includes('next_action: Run the checkpoint regression suite.'),
      true,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('context audit validates checkpoint corruption, size, privacy, and Git', () => {
  const projectRoot = createAuditProject(null);
  try {
    assert.equal(auditContext(projectRoot).ok, true);
    assert.deepEqual(auditContext(projectRoot).checkpoint, {
      present: false,
      valid: true,
    });

    writeContextCheckpoint(projectRoot, checkpointDraft());
    const healthy = auditContext(projectRoot);
    assert.equal(healthy.ok, true);
    assert.equal(healthy.checkpoint.valid, true);
    assert.equal(healthy.checkpoint.git_relation, 'current');

    const target = path.join(projectRoot, contextCheckpointPath);
    fs.writeFileSync(
      target,
      fs
        .readFileSync(target, 'utf8')
        .replace('Verify compact', 'Tampered compact'),
      'utf8',
    );
    const corrupted = auditContext(projectRoot);
    assert.equal(corrupted.ok, false);
    assert.equal(
      corrupted.errors.some((error) => /integrity_sha256/.test(error)),
      true,
    );

    writeRawCheckpoint(projectRoot, checkpointDraft({
      objective: 'x'.repeat(contextCheckpointBudgets.bytes),
    }));
    const oversized = auditContext(projectRoot);
    assert.equal(oversized.ok, false);
    assert.equal(
      oversized.errors.some((error) => /exceeds 12288 bytes/.test(error)),
      true,
    );

    writeRawCheckpoint(projectRoot, checkpointDraft({
      objective: 'Contact owner@example.com for approval.',
    }));
    const privateData = auditContext(projectRoot);
    assert.equal(privateData.ok, false);
    assert.equal(
      privateData.errors.some((error) => /forbidden email/.test(error)),
      true,
    );

    writeContextCheckpoint(projectRoot, checkpointDraft());
    const firstCommit = runTempGit(projectRoot, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(projectRoot, 'fixture.txt'), 'two\n', 'utf8');
    runTempGit(projectRoot, ['add', 'fixture.txt']);
    runTempGit(projectRoot, ['commit', '-m', 'fixture two']);
    writeContextCheckpoint(projectRoot, checkpointDraft());
    runTempGit(projectRoot, ['switch', '-c', 'audit-alternate', firstCommit]);
    fs.writeFileSync(path.join(projectRoot, 'alternate.txt'), 'alt\n', 'utf8');
    runTempGit(projectRoot, ['add', 'alternate.txt']);
    runTempGit(projectRoot, ['commit', '-m', 'audit alternate']);
    const conflict = auditContext(projectRoot);
    assert.equal(conflict.ok, false);
    assert.equal(
      conflict.errors.some((error) => /Git conflict/.test(error)),
      true,
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});
