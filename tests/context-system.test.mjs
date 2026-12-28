import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  contextBudgetWarning,
  inactiveDecisionReason,
  summarizeEvidenceStatuses,
} from '../lib/context-system.mjs';
import {
  buildHotEvidenceIndex,
  evidenceHotIndexMatches,
  queryEvidenceIndex,
  summarizeEvidenceRecord,
  writeHotEvidenceIndex,
} from '../lib/evidence-catalog.mjs';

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

test('hot evidence index keeps summaries, counts, and query entry only', () => {
  const index = fixtureEvidenceIndex();
  const hot = buildHotEvidenceIndex(index);

  assert.equal(hot.layer, 'hot');
  assert.equal(hot.counts.total, 2);
  assert.deepEqual(hot.counts.by_status, { active: 2 });
  assert.deepEqual(hot.counts.by_kind, { design: 1, report: 1 });
  assert.equal(hot.query.rebuild, 'npm run context:heat');
  assert.deepEqual(
    hot.evidence[0],
    summarizeEvidenceRecord(index.evidence[0]),
  );
  assert.equal(Object.hasOwn(hot.evidence[0], 'data_as_of'), false);
  assert.equal(evidenceHotIndexMatches(index, hot), true);

  const changed = structuredClone(index);
  changed.evidence[0].summary = '发生变化';
  assert.equal(evidenceHotIndexMatches(changed, hot), false);
});

test('evidence query returns summaries and supports all common filters', () => {
  const index = fixtureEvidenceIndex();
  const summary = queryEvidenceIndex(index, {
    source: 'report',
    status: 'active',
    hash: 'aaaa',
    since: '2026-12-22',
    until: '2026-12-22',
  });

  assert.equal(summary.mode, 'summary');
  assert.equal(summary.available, 2);
  assert.equal(summary.matched, 1);
  assert.equal(summary.items[0].id, 'EV-TEST-REPORT-001');
  assert.equal(Object.hasOwn(summary.items[0], 'data_as_of'), false);

  const detail = queryEvidenceIndex(index, {
    id: 'EV-TEST-REPORT-001',
    detail: true,
  });
  assert.equal(detail.mode, 'detail');
  assert.deepEqual(detail.items[0], index.evidence[0]);

  const limited = queryEvidenceIndex(index, { limit: 1 });
  assert.equal(limited.returned, 1);
  assert.equal(limited.truncated, true);
});

test('evidence query rejects malformed hash, time, and limit filters', () => {
  const index = fixtureEvidenceIndex();
  assert.throws(
    () => queryEvidenceIndex(index, { hash: 'xyz' }),
    /hash must be/,
  );
  assert.throws(
    () => queryEvidenceIndex(index, { since: 'not-a-time' }),
    /invalid since time/,
  );
  assert.throws(
    () => queryEvidenceIndex(index, { limit: 0 }),
    /limit must be/,
  );
});

test('hot evidence layer is written atomically from the full index', () => {
  const temporaryRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.context-evidence-test-'),
  );
  try {
    fs.mkdirSync(path.join(temporaryRoot, 'context'), { recursive: true });
    fs.writeFileSync(
      path.join(temporaryRoot, 'context', 'evidence-index.json'),
      `${JSON.stringify(fixtureEvidenceIndex(), null, 2)}\n`,
      'utf8',
    );

    const hot = writeHotEvidenceIndex(temporaryRoot);
    const written = JSON.parse(
      fs.readFileSync(
        path.join(temporaryRoot, 'context', 'evidence-hot.json'),
        'utf8',
      ),
    );

    assert.equal(written.source_hash, hot.source_hash);
    assert.equal(evidenceHotIndexMatches(fixtureEvidenceIndex(), written), true);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
