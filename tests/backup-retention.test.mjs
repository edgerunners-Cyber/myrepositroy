import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  pruneBackups,
  selectBackupsToPrune,
} from '../scripts/prune-backups.mjs';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-retention-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pgBackup(pgRoot, stamp, createdAtUtc) {
  fs.mkdirSync(pgRoot, { recursive: true });
  const file = `tiktok_shop_platform-${stamp}.dump`;
  const body = Buffer.from(`pg-${stamp}`, 'utf8');
  fs.writeFileSync(path.join(pgRoot, file), body);
  fs.writeFileSync(
    path.join(pgRoot, `tiktok_shop_platform-${stamp}.json`),
    `${JSON.stringify({
      database: 'tiktok_shop_platform',
      createdAtUtc,
      file,
      bytes: body.length,
      sha256: sha256(body),
      format: 'postgresql-custom',
      compressionLevel: 6,
    })}\n`,
    'utf8',
  );
}

function objectBackup(
  objectRoot,
  name,
  createdAtUtc,
  { embedded = false, sibling = true } = {},
) {
  const archivePath = path.join(objectRoot, name);
  const objectsRoot = path.join(archivePath, 'objects', 'sha256');
  const manifestsRoot = path.join(archivePath, 'manifests', 'responses');
  fs.mkdirSync(objectsRoot, { recursive: true });
  fs.mkdirSync(manifestsRoot, { recursive: true });
  const body = Buffer.from(`body-${name}`, 'utf8');
  const response = Buffer.from(`response-${name}`, 'utf8');
  const key = sha256(body);
  fs.writeFileSync(path.join(objectsRoot, `${key}.body`), body);
  fs.writeFileSync(path.join(manifestsRoot, `${key}.json`), response);
  const manifest = {
    manifest_version: 2,
    artifact_type: 'directory',
    created_at_utc: createdAtUtc,
    archive: name,
    archive_bytes: body.length + response.length,
    object_files: 1,
    object_bytes: body.length,
    response_manifest_files: 1,
    response_manifest_bytes: response.length,
  };
  if (embedded) {
    fs.writeFileSync(
      path.join(archivePath, 'backup-manifest.json'),
      `${JSON.stringify(manifest)}\n`,
      'utf8',
    );
  }
  if (sibling) {
    fs.writeFileSync(
      `${archivePath}.manifest.json`,
      `${JSON.stringify(manifest)}\n`,
      'utf8',
    );
  }
  return archivePath;
}

test('retention keeps minimum copies and a retention window', () => {
  const now = new Date('2026-12-30T00:00:00.000Z').getTime();
  const backups = [
    { id: 'oldest', timestampMs: Date.parse('2026-12-20T00:00:00Z') },
    { id: 'old', timestampMs: Date.parse('2026-12-21T00:00:00Z') },
    { id: 'recent', timestampMs: Date.parse('2026-12-28T00:00:00Z') },
  ];
  const plan = selectBackupsToPrune(backups, {
    nowMs: now,
    retentionDays: 7,
    minKeep: 2,
  });
  assert.deepEqual(plan.prune.map((item) => item.id), ['oldest']);
  assert.deepEqual(
    plan.retained.map((item) => [item.id, item.reason]),
    [
      ['recent', 'within_retention_window'],
      ['old', 'minimum_keep'],
    ],
  );
});

test('dry-run plans old complete backups without deleting anything', async (t) => {
  const root = fixture(t);
  const pgRoot = path.join(root, 'backups', 'postgresql');
  const objectRoot = path.join(root, 'backups', 'objects');
  pgBackup(pgRoot, '20261220T000000000Z', '2026-12-20T00:00:00.000Z');
  pgBackup(pgRoot, '20261221T000000000Z', '2026-12-21T00:00:00.000Z');
  pgBackup(pgRoot, '20261228T000000000Z', '2026-12-28T00:00:00.000Z');
  const oldObject = objectBackup(
    objectRoot,
    'object-store-20261220T000000000Z',
    '2026-12-20T00:00:00.000Z',
  );
  objectBackup(
    objectRoot,
    'object-store-20261221T000000000Z',
    '2026-12-21T00:00:00.000Z',
  );
  objectBackup(
    objectRoot,
    'object-store-20261228T000000000Z',
    '2026-12-28T00:00:00.000Z',
  );

  const report = await pruneBackups({
    platformRoot: root,
    now: new Date('2026-12-30T00:00:00.000Z'),
    retentionDays: 7,
    minKeep: 2,
    apply: false,
  });
  assert.equal(report.mode, 'dry_run');
  assert.equal(report.deleted.length, 0);
  assert.equal(report.prune_candidates.postgresql.length, 1);
  assert.equal(report.prune_candidates.object_store.length, 1);
  assert.equal(report.retained.postgresql.length, 2);
  assert.equal(report.retained.object_store.length, 2);
  assert.equal(fs.existsSync(oldObject), true);
});

test('apply requires explicit confirmation and deletes only expired complete backups', async (t) => {
  const root = fixture(t);
  const pgRoot = path.join(root, 'backups', 'postgresql');
  const objectRoot = path.join(root, 'backups', 'objects');
  pgBackup(pgRoot, '20261220T000000000Z', '2026-12-20T00:00:00.000Z');
  pgBackup(pgRoot, '20261221T000000000Z', '2026-12-21T00:00:00.000Z');
  pgBackup(pgRoot, '20261228T000000000Z', '2026-12-28T00:00:00.000Z');
  const oldObject = objectBackup(
    objectRoot,
    'object-store-20261220T000000000Z',
    '2026-12-20T00:00:00.000Z',
  );
  const keepObject = objectBackup(
    objectRoot,
    'object-store-20261221T000000000Z',
    '2026-12-21T00:00:00.000Z',
  );
  const recentObject = objectBackup(
    objectRoot,
    'object-store-20261228T000000000Z',
    '2026-12-28T00:00:00.000Z',
  );
  const incomplete = path.join(objectRoot, 'object-store-20261219T000000000Z');
  fs.mkdirSync(incomplete, { recursive: true });
  const staging = path.join(objectRoot, '.staging-object-store-20261219T000000000Z');
  fs.mkdirSync(staging, { recursive: true });

  await assert.rejects(
    () => pruneBackups({
      platformRoot: root,
      now: new Date('2026-12-30T00:00:00.000Z'),
      retentionDays: 7,
      minKeep: 2,
      apply: true,
    }),
    /confirm-prune/,
  );

  const report = await pruneBackups({
    platformRoot: root,
    now: new Date('2026-12-30T00:00:00.000Z'),
    retentionDays: 7,
    minKeep: 2,
    apply: true,
    confirmPrune: true,
  });
  assert.equal(report.ok, true, JSON.stringify(report.refused));
  assert.equal(report.mode, 'apply');
  assert.equal(report.deleted.length, 2);
  assert.equal(
    fs.readdirSync(pgRoot).some((name) => name.includes('20261220T000000000Z')),
    false,
  );
  assert.equal(
    fs.readdirSync(pgRoot).some((name) => name.includes('20261228T000000000Z')),
    true,
  );
  assert.equal(fs.existsSync(oldObject), false);
  assert.equal(fs.existsSync(`${oldObject}.manifest.json`), false);
  assert.equal(fs.existsSync(keepObject), true);
  assert.equal(fs.existsSync(recentObject), true);
  assert.equal(fs.existsSync(incomplete), true);
  assert.equal(fs.existsSync(staging), true);
  assert.equal(report.protected_incomplete.object_store.length, 1);
});

test('hash mismatch refuses deletion even when retention is expired', async (t) => {
  const root = fixture(t);
  const pgRoot = path.join(root, 'backups', 'postgresql');
  const objectRoot = path.join(root, 'backups', 'objects');
  pgBackup(pgRoot, '20261220T000000000Z', '2026-12-20T00:00:00.000Z');
  pgBackup(pgRoot, '20261221T000000000Z', '2026-12-21T00:00:00.000Z');
  pgBackup(pgRoot, '20261228T000000000Z', '2026-12-28T00:00:00.000Z');
  objectBackup(
    objectRoot,
    'object-store-20261228T000000000Z',
    '2026-12-28T00:00:00.000Z',
  );
  const oldDump = path.join(pgRoot, 'tiktok_shop_platform-20261220T000000000Z.dump');
  const originalSize = fs.statSync(oldDump).size;
  fs.writeFileSync(oldDump, Buffer.alloc(originalSize, 0x78));

  const report = await pruneBackups({
    platformRoot: root,
    now: new Date('2026-12-30T00:00:00.000Z'),
    retentionDays: 7,
    minKeep: 2,
    apply: true,
    confirmPrune: true,
  });
  assert.equal(report.ok, false);
  assert.equal(report.refused.some((item) => item.reason === 'hash_mismatch'), true);
  assert.equal(fs.existsSync(oldDump), true);
});
