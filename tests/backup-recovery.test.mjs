import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePwshExecutable } from '../lib/pwsh.mjs';

const backupScript = fileURLToPath(
  new URL('../scripts/backup-object-store.ps1', import.meta.url),
);
const verifyScript = fileURLToPath(
  new URL('../scripts/verify-object-backup.mjs', import.meta.url),
);
const verifyPowerShellScript = fileURLToPath(
  new URL('../scripts/verify-object-backup.ps1', import.meta.url),
);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeObjectFixture(sourceObjects, sourceManifests, values) {
  fs.mkdirSync(sourceObjects, { recursive: true });
  fs.mkdirSync(sourceManifests, { recursive: true });
  let objectBytes = 0;
  let manifestBytes = 0;
  for (const value of values) {
    const body = Buffer.from(`body:${value}`, 'utf8');
    const responseManifest = Buffer.from(
      JSON.stringify({ value, type: 'fixture' }),
      'utf8',
    );
    const key = sha256(body);
    fs.writeFileSync(path.join(sourceObjects, `${key}.body`), body);
    fs.writeFileSync(path.join(sourceManifests, `${key}.json`), responseManifest);
    objectBytes += body.length;
    manifestBytes += responseManifest.length;
  }
  return { objectBytes, manifestBytes };
}

test('object backup verifier accepts embedded manifest and fails closed when missing', (t) => {
  const root = fs.mkdtempSync(
    path.join(process.cwd(), '.backup-recovery-test-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupPath = path.join(root, 'object-store-fixture');
  const sizes = writeObjectFixture(
    path.join(backupPath, 'objects', 'sha256'),
    path.join(backupPath, 'manifests', 'responses'),
    ['alpha', 'beta'],
  );
  const embeddedManifestPath = path.join(backupPath, 'backup-manifest.json');
  fs.writeFileSync(
    embeddedManifestPath,
    `${JSON.stringify({
      manifest_version: 2,
      artifact_type: 'directory',
      archive: path.basename(backupPath),
      archive_bytes: sizes.objectBytes + sizes.manifestBytes,
      object_files: 2,
      object_bytes: sizes.objectBytes,
      response_manifest_files: 2,
      response_manifest_bytes: sizes.manifestBytes,
    })}\n`,
    'utf8',
  );

  const verified = JSON.parse(execFileSync(
    process.execPath,
    [verifyScript, '--backup', backupPath],
    { encoding: 'utf8' },
  ));
  assert.equal(verified.ok, true);
  assert.equal(verified.manifest_source, 'embedded');
  assert.equal(verified.objects_verified, 2);

  fs.rmSync(embeddedManifestPath);
  assert.throws(
    () => execFileSync(
      process.execPath,
      [verifyScript, '--backup', backupPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ),
    /Object backup manifest missing/,
  );
});

const pwshExecutable = resolvePwshExecutable();
const canRunPowerShell = process.platform === 'win32'
  && fs.existsSync(pwshExecutable);

test(
  'object backup stages atomically and emits embedded plus sibling manifests',
  { skip: !canRunPowerShell },
  (t) => {
    const root = fs.mkdtempSync(
      path.join(process.cwd(), '.backup-recovery-test-'),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const platformRoot = path.join(root, 'platform');
    const backupRoot = path.join(platformRoot, 'backups', 'objects');
    writeObjectFixture(
      path.join(platformRoot, 'objects', 'sha256'),
      path.join(platformRoot, 'manifests', 'responses'),
      ['one', 'two', 'three'],
    );

    const output = execFileSync(
      pwshExecutable,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        backupScript,
        '-PlatformRoot',
        platformRoot,
        '-BackupRoot',
        backupRoot,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const result = JSON.parse(output.trim());
    assert.equal(result.manifest_version, 2);
    const finalBackups = fs.readdirSync(backupRoot, { withFileTypes: true })
      .filter((entry) =>
        entry.isDirectory() && entry.name.startsWith('object-store-'));
    assert.equal(finalBackups.length, 1);
    const finalBackupPath = path.join(backupRoot, finalBackups[0].name);
    assert.equal(
      fs.existsSync(path.join(finalBackupPath, 'backup-manifest.json')),
      true,
    );
    assert.equal(
      fs.existsSync(`${finalBackupPath}.manifest.json`),
      true,
    );
    assert.equal(
      fs.readdirSync(backupRoot, { withFileTypes: true })
        .some((entry) =>
          entry.isDirectory() && entry.name.startsWith('.staging-object-store-')),
      false,
    );

    const verified = JSON.parse(execFileSync(
      pwshExecutable,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        verifyPowerShellScript,
        '-BackupFile',
        finalBackupPath,
        '-PlatformRoot',
        platformRoot,
      ],
      { encoding: 'utf8', windowsHide: true },
    ));
    assert.equal(verified.ok, true);
    assert.equal(verified.manifest_source, 'sibling');
    assert.equal(verified.objects_verified, 3);

    fs.rmSync(`${finalBackupPath}.manifest.json`);
    const verifiedEmbedded = JSON.parse(execFileSync(
      pwshExecutable,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        verifyPowerShellScript,
        '-BackupFile',
        finalBackupPath,
        '-PlatformRoot',
        platformRoot,
      ],
      { encoding: 'utf8', windowsHide: true },
    ));
    assert.equal(verifiedEmbedded.ok, true);
    assert.equal(verifiedEmbedded.manifest_source, 'embedded');
  },
);
