import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MAX_AGE_HOURS,
  checkBackupHealth,
} from '../scripts/check-backup-health.mjs';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-health-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pgBackup(root, {
  createdAtUtc,
  name = `tiktok_shop_platform-${createdAtUtc.replace(/[-:.]/gu, '')}.dump`,
  body = 'synthetic-postgresql-backup',
  manifestOverrides = {},
} = {}) {
  fs.mkdirSync(root, { recursive: true });
  const buffer = Buffer.from(body, 'utf8');
  const dumpPath = path.join(root, name);
  fs.writeFileSync(dumpPath, buffer);
  const stem = name.replace(/\.dump$/u, '');
  fs.writeFileSync(
    path.join(root, `${stem}.json`),
    `${JSON.stringify({
      database: 'tiktok_shop_platform',
      createdAtUtc,
      file: name,
      bytes: buffer.length,
      sha256: sha256(buffer),
      format: 'postgresql-custom',
      compressionLevel: 6,
      ...manifestOverrides,
    }, null, 2)}\n`,
    'utf8',
  );
  return { name, dumpPath, buffer };
}

function objectBackup(root, {
  name,
  createdAtUtc,
  objects = ['alpha', 'beta'],
  embedded = false,
  sibling = true,
  mutate = null,
} = {}) {
  const archivePath = path.join(root, name);
  const objectsRoot = path.join(archivePath, 'objects', 'sha256');
  const manifestsRoot = path.join(archivePath, 'manifests', 'responses');
  fs.mkdirSync(objectsRoot, { recursive: true });
  fs.mkdirSync(manifestsRoot, { recursive: true });
  let objectBytes = 0;
  let manifestBytes = 0;
  for (const value of objects) {
    const body = Buffer.from(`body:${value}`, 'utf8');
    const responseManifest = Buffer.from(
      JSON.stringify({ value, type: 'fixture' }),
      'utf8',
    );
    const key = sha256(body);
    fs.writeFileSync(path.join(objectsRoot, `${key}.body`), body);
    fs.writeFileSync(path.join(manifestsRoot, `${key}.json`), responseManifest);
    objectBytes += body.length;
    manifestBytes += responseManifest.length;
  }
  const manifest = {
    manifest_version: 2,
    artifact_type: 'directory',
    created_at_utc: createdAtUtc,
    archive: name,
    archive_bytes: objectBytes + manifestBytes,
    object_files: objects.length,
    object_bytes: objectBytes,
    response_manifest_files: objects.length,
    response_manifest_bytes: manifestBytes,
    verification_scope: 'fixture',
  };
  if (mutate) mutate({ archivePath, objectsRoot, manifestsRoot, manifest });
  if (embedded) {
    fs.writeFileSync(
      path.join(archivePath, 'backup-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
  }
  if (sibling) {
    fs.writeFileSync(
      `${archivePath}.manifest.json`,
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
  }
  return { archivePath, manifest };
}

async function setMtime(target, iso) {
  const time = new Date(iso);
  await fsp.utimes(target, time, time);
}

test('backup health accepts current complete backups and warns on older incomplete history', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  pgBackup(pgRoot, {
    createdAtUtc: '2026-12-29T03:30:00.000Z',
  });
  objectBackup(objectRoot, {
    name: 'object-store-20261229T102048565Z',
    createdAtUtc: '2026-12-29T10:21:57.209Z',
  });
  const oldIncomplete = path.join(
    objectRoot,
    'object-store-20261228T194502578Z',
  );
  fs.mkdirSync(oldIncomplete, { recursive: true });
  await setMtime(oldIncomplete, '2026-12-29T03:46:23.000Z');

  const report = await checkBackupHealth({
    platformRoot,
    now,
    maxAgeHours: DEFAULT_MAX_AGE_HOURS,
  });
  assert.equal(report.ok, true);
  assert.equal(report.checks.postgresql.ok, true);
  assert.equal(report.checks.postgresql.latest_complete.size_match, true);
  assert.equal(report.checks.postgresql.latest_complete.hash_match, true);
  assert.equal(report.checks.object_store.ok, true);
  assert.equal(
    report.checks.object_store.latest_complete.manifest_source,
    'sibling',
  );
  assert.equal(
    report.warnings.some(
      (item) =>
        item.scope === 'object_store'
        && item.code === 'historical_incomplete_backup',
    ),
    true,
  );
  assert.equal(report.issues.length, 0);
});

test('a newer incomplete object backup is unhealthy and is not hidden by an older complete backup', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  pgBackup(pgRoot, {
    createdAtUtc: '2026-12-29T03:30:00.000Z',
  });
  objectBackup(objectRoot, {
    name: 'object-store-20261229T102048565Z',
    createdAtUtc: '2026-12-29T10:21:57.209Z',
  });
  const newerIncomplete = path.join(
    objectRoot,
    'object-store-20261229T194502578Z',
  );
  fs.mkdirSync(newerIncomplete, { recursive: true });
  await setMtime(newerIncomplete, '2026-12-29T20:00:00.000Z');

  const report = await checkBackupHealth({ platformRoot, now });
  assert.equal(report.ok, false);
  assert.equal(report.checks.object_store.ok, false);
  assert.equal(
    report.issues.some(
      (item) =>
        item.scope === 'object_store'
        && item.code === 'newer_incomplete_backup',
    ),
    true,
  );
});

test('PostgreSQL size and hash mismatches fail closed', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  const pg = pgBackup(pgRoot, {
    createdAtUtc: '2026-12-29T03:30:00.000Z',
    body: 'good-backup',
  });
  objectBackup(objectRoot, {
    name: 'object-store-20261229T102048565Z',
    createdAtUtc: '2026-12-29T10:21:57.209Z',
  });

  fs.writeFileSync(pg.dumpPath, 'bad?-backup', 'utf8');
  const sameSize = await checkBackupHealth({ platformRoot, now });
  assert.equal(sameSize.ok, false);
  assert.equal(sameSize.checks.postgresql.latest_complete.size_match, true);
  assert.equal(sameSize.checks.postgresql.latest_complete.hash_match, false);
  assert.equal(
    sameSize.issues.some(
      (item) => item.scope === 'postgresql' && item.code === 'hash_mismatch',
    ),
    true,
  );

  fs.writeFileSync(pg.dumpPath, 'short', 'utf8');
  const short = await checkBackupHealth({ platformRoot, now });
  assert.equal(short.ok, false);
  assert.equal(
    short.issues.some(
      (item) => item.scope === 'postgresql' && item.code === 'size_mismatch',
    ),
    true,
  );
});

test('stale backups fail and embedded object manifest is accepted', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  pgBackup(pgRoot, {
    createdAtUtc: '2026-12-28T20:00:00.000Z',
  });
  objectBackup(objectRoot, {
    name: 'object-store-20261228T194502578Z',
    createdAtUtc: '2026-12-28T20:00:00.000Z',
    embedded: true,
    sibling: false,
  });

  const report = await checkBackupHealth({
    platformRoot,
    now,
    maxAgeHours: 26,
  });
  assert.equal(report.ok, false);
  assert.equal(
    report.checks.object_store.latest_complete.manifest_source,
    'embedded',
  );
  assert.equal(
    report.issues.some(
      (item) => item.scope === 'postgresql' && item.code === 'backup_stale',
    ),
    true,
  );
  assert.equal(
    report.issues.some(
      (item) => item.scope === 'object_store' && item.code === 'backup_stale',
    ),
    true,
  );
});

test('deep mode verifies object body hashes and detects corruption', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  pgBackup(pgRoot, {
    createdAtUtc: '2026-12-29T03:30:00.000Z',
  });
  const created = objectBackup(objectRoot, {
    name: 'object-store-20261229T102048565Z',
    createdAtUtc: '2026-12-29T10:21:57.209Z',
  });
  const bodyFiles = fs.readdirSync(
    path.join(created.archivePath, 'objects', 'sha256'),
  );
  fs.writeFileSync(
    path.join(created.archivePath, 'objects', 'sha256', bodyFiles[0]),
    'tampered',
    'utf8',
  );

  const metadataOnly = await checkBackupHealth({ platformRoot, now });
  assert.equal(metadataOnly.checks.object_store.ok, true);

  const deep = await checkBackupHealth({
    platformRoot,
    now,
    deep: true,
  });
  assert.equal(deep.ok, false);
  assert.equal(deep.checks.object_store.deep_result.hash_failures, 1);
  assert.equal(
    deep.issues.some(
      (item) =>
        item.scope === 'object_store'
        && item.code === 'object_hash_mismatch',
    ),
    true,
  );
});

test('a newer PostgreSQL dump without a manifest is reported incomplete', async (t) => {
  const root = fixture(t);
  const platformRoot = path.join(root, 'platform');
  const pgRoot = path.join(platformRoot, 'backups', 'postgresql');
  const objectRoot = path.join(platformRoot, 'backups', 'objects');
  const now = new Date('2026-12-30T01:25:00.000Z');
  pgBackup(pgRoot, {
    createdAtUtc: '2026-12-29T03:30:00.000Z',
  });
  objectBackup(objectRoot, {
    name: 'object-store-20261229T102048565Z',
    createdAtUtc: '2026-12-29T10:21:57.209Z',
  });
  const orphan = path.join(pgRoot, 'tiktok_shop_platform-newer.dump');
  fs.writeFileSync(orphan, 'orphan-dump', 'utf8');
  await setMtime(orphan, '2026-12-29T19:30:00.000Z');

  const report = await checkBackupHealth({ platformRoot, now });
  assert.equal(report.ok, false);
  assert.equal(
    report.issues.some(
      (item) =>
        item.scope === 'postgresql'
        && item.code === 'newer_incomplete_backup',
    ),
    true,
  );
});
