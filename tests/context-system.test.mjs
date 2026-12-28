import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildContextPack,
  contextBudgetWarning,
  inactiveDecisionReason,
  summarizeEvidenceStatuses,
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
