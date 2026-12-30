import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { retainRuntimeHistory } from '../lib/runtime-retention.mjs';

const NOW = new Date('2026-12-30T08:00:00.000Z');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-retention-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'archive'), { recursive: true });
  return root;
}

function writeAged(root, relativePath, body, ageHours) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
  const timestamp = new Date(NOW.getTime() - ageHours * 60 * 60 * 1000);
  fs.utimesSync(target, timestamp, timestamp);
  return target;
}

test('dry-run plans expired rotated logs and temporary files only', async (t) => {
  const root = fixture(t);
  const oldLog = writeAged(root, 'worker-20261201T000000Z.log', 'old-log', 30 * 24 + 1);
  const activeLog = writeAged(root, 'worker.log', 'active-log', 365 * 24);
  const oldTemporary = writeAged(root, 'upload.tmp', 'old-temp', 25);
  const recentTemporary = writeAged(root, 'new.tmp', 'new-temp', 2);
  const report = await retainRuntimeHistory({
    runtimeRoot: root,
    now: NOW,
  });
  assert.equal(report.mode, 'dry_run');
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.prune_candidates.map((item) => item.path).sort(),
    ['upload.tmp', 'worker-20261201T000000Z.log'],
  );
  assert.equal(fs.existsSync(oldLog), true);
  assert.equal(fs.existsSync(activeLog), true);
  assert.equal(fs.existsSync(oldTemporary), true);
  assert.equal(fs.existsSync(recentTemporary), true);
  assert.equal(
    report.protected_entries.some((item) => item.path === 'new.tmp'),
    true,
  );
});

test('apply requires explicit confirmation', async (t) => {
  const root = fixture(t);
  writeAged(root, 'worker-20261201T000000Z.log', 'old-log', 40 * 24);
  await assert.rejects(
    () => retainRuntimeHistory({
      runtimeRoot: root,
      now: NOW,
      apply: true,
    }),
    /confirm-cleanup/u,
  );
});

test('apply deletes expired candidates and keeps active logs and reports', async (t) => {
  const root = fixture(t);
  const oldLog = writeAged(root, 'archive/worker-20261201T000000Z.log.gz', 'old-log', 40 * 24);
  const oldTemporary = writeAged(root, 'upload.tmp', 'old-temp', 25);
  const activeLog = writeAged(root, 'system-autopublish.log', 'active-log', 90 * 24);
  const report = await writeAged(root, 'runtime-report.json', '{}', 90 * 24);
  const outcome = await retainRuntimeHistory({
    runtimeRoot: root,
    now: NOW,
    apply: true,
    confirmCleanup: true,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.mode, 'apply');
  assert.equal(outcome.deleted.length, 2, JSON.stringify(outcome));
  assert.equal(fs.existsSync(oldLog), false);
  assert.equal(fs.existsSync(oldTemporary), false);
  assert.equal(fs.existsSync(activeLog), true);
  assert.equal(fs.existsSync(report), true);
  assert.equal(outcome.reclaimed_bytes, Buffer.byteLength('old-log') + Buffer.byteLength('old-temp'));
});

test('reparse directories are never followed or deleted', async (t) => {
  const root = fixture(t);
  const outside = fixture(t);
  const outsideLog = writeAged(outside, 'secret-20261201T000000Z.log', 'outside', 90 * 24);
  fs.rmSync(path.join(root, 'archive'), { recursive: true });
  const link = path.join(root, 'archive');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const outcome = await retainRuntimeHistory({
    runtimeRoot: root,
    now: NOW,
    apply: true,
    confirmCleanup: true,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.deleted.length, 0);
  assert.equal(fs.existsSync(link), true);
  assert.equal(fs.existsSync(outsideLog), true);
});

test('hard links and future timestamps are protected', async (t) => {
  const root = fixture(t);
  const oldLog = writeAged(root, 'worker-20261201T000000Z.log', 'old-log', 40 * 24);
  const hardLink = path.join(root, 'copy-20261201T000000Z.log');
  fs.linkSync(oldLog, hardLink);
  const future = path.join(root, 'future-20261201T000000Z.log');
  fs.writeFileSync(future, 'future');
  const futureTime = new Date(NOW.getTime() + 60 * 60 * 1000);
  fs.utimesSync(future, futureTime, futureTime);
  const outcome = await retainRuntimeHistory({
    runtimeRoot: root,
    now: NOW,
    apply: true,
    confirmCleanup: true,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.deleted.length, 0);
  assert.equal(outcome.refused.some((item) => item.reason === 'hard_link_not_allowed'), true);
  assert.equal(outcome.protected_entries.some((item) => item.reason === 'invalid_or_future_timestamp'), true);
  assert.equal(fs.existsSync(oldLog), true);
});

test('missing runtime root is a successful no-op', async (t) => {
  const base = fixture(t);
  const outcome = await retainRuntimeHistory({
    runtimeRoot: path.join(base, 'missing'),
    now: NOW,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.root_exists, false);
  assert.equal(outcome.prune_candidates.length, 0);
});
