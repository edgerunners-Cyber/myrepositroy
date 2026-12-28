import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  PARQUET_PRUNE_CONFIRMATION,
  PARQUET_LATEST_POINTER,
  PARQUET_REGISTRATION_FILE,
  acquireParquetLifecycleLock,
  applyParquetRetention,
  discoverParquetExports,
  getParquetLifecycleStatus,
  publishVerifiedParquetExport,
  readPublishedParquetPointer,
  reconcileParquetExportRetirements,
  registerParquetExport,
  resolvePublishedParquetDirectory,
} from '../lib/parquet-lifecycle.mjs';
import {
  deferredFinanceParquetSpecs,
  parquetTableSpecs,
} from '../lib/parquet-specs.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const temporaryDirectoryBase = path.join(
  projectRoot,
  '.runtime',
);

async function createRoot(t) {
  await fs.mkdir(temporaryDirectoryBase, { recursive: true });
  const root = await fs.mkdtemp(
    path.join(temporaryDirectoryBase, 'parquet-lifecycle-'),
  );
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const exportRoot = path.join(root, 'exports');
  await fs.mkdir(exportRoot);
  return { root, exportRoot };
}

function fixture(exportId, generatedAt, { finance = false } = {}) {
  const fileName = finance ? 'finance_ledger' : 'products';
  return {
    exportId,
    generatedAt,
    manifest: {
      manifest_version: 1,
      export_id: exportId,
      generated_at: generatedAt,
      shop_id: 'shop-sg',
      region: 'SG',
      files: [
        {
          name: fileName,
          source_table: finance ? 'finance.ledger' : 'core.product_snapshot',
          relative_path: `${fileName}.parquet`,
          row_count: 2,
          file_bytes: 0,
          sha256: '0'.repeat(64),
        },
      ],
    },
    verification: {
      verification_version: 1,
      export_id: exportId,
      manifest_sha256: '0'.repeat(64),
      verified_at: generatedAt,
      ok: true,
      totals: { tables: 1, rows: 2, bytes: 0 },
      checks: {
        sha256_and_size: true,
        row_counts: true,
        keys_unique: true,
        field_types: true,
        minor_amounts_are_int64: true,
        relationships: true,
        no_pii_or_raw_payload_columns: true,
      },
      files: [
        {
          name: fileName,
          rows: 2,
          bytes: 0,
          sha256: '0'.repeat(64),
        },
      ],
      errors: [],
    },
  };
}

async function stage(exportRoot, fixtureValue) {
  const temporaryDirectory = path.join(
    exportRoot,
    `.${fixtureValue.exportId}.tmp-${process.pid}`,
  );
  await fs.mkdir(temporaryDirectory);
  const file = fixtureValue.manifest.files[0];
  const data = Buffer.from(
    `parquet-lifecycle-test:${fixtureValue.exportId}:${file.name}\n`,
    'utf8',
  );
  file.file_bytes = data.byteLength;
  file.sha256 = createHash('sha256').update(data).digest('hex');
  fixtureValue.verification.totals.bytes = data.byteLength;
  fixtureValue.verification.files[0].bytes = data.byteLength;
  fixtureValue.verification.files[0].sha256 = file.sha256;
  await fs.writeFile(
    path.join(temporaryDirectory, file.relative_path),
    data,
  );
  const manifestText = `${JSON.stringify(fixtureValue.manifest, null, 2)}\n`;
  fixtureValue.verification.manifest_sha256 = createHash('sha256')
    .update(manifestText, 'utf8')
    .digest('hex');
  await fs.writeFile(
    path.join(temporaryDirectory, 'manifest.json'),
    manifestText,
    'utf8',
  );
  return temporaryDirectory;
}

async function publish(exportRoot, fixtureValue, register = null) {
  const temporaryDirectory = await stage(exportRoot, fixtureValue);
  return publishVerifiedParquetExport({
    rootDirectory: exportRoot,
    temporaryDirectory,
    exportId: fixtureValue.exportId,
    verification: fixtureValue.verification,
    register,
    registeredAt: fixtureValue.generatedAt,
  });
}

test('failed verification cannot publish or move latest pointer', async (t) => {
  const { exportRoot } = await createRoot(t);
  const failed = fixture('current-20261201T000000000Z', '2026-12-01T00:00:00.000Z');
  failed.verification.ok = false;
  failed.verification.errors = ['row count mismatch'];

  const temporaryDirectory = await stage(exportRoot, failed);
  await assert.rejects(
    () =>
      publishVerifiedParquetExport({
        rootDirectory: exportRoot,
        temporaryDirectory,
        exportId: failed.exportId,
        verification: failed.verification,
      }),
    /must pass verification/u,
  );
  assert.equal(
    await fs.access(path.join(exportRoot, PARQUET_LATEST_POINTER)).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(
    await fs.stat(path.join(exportRoot, failed.exportId)).then(
      () => true,
      () => false,
    ),
    false,
  );
  await fs.access(temporaryDirectory);
});

test('registration failure removes final output and does not move pointer', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261202T000000000Z', '2026-12-02T00:00:00.000Z');
  await assert.rejects(
    () =>
      publish(exportRoot, value, async () => {
        throw new Error('database unavailable');
      }),
    /database unavailable/u,
  );

  assert.equal(
    await fs.access(path.join(exportRoot, PARQUET_LATEST_POINTER)).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(
    await fs.access(path.join(exportRoot, value.exportId)).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('pointer failure compensates a registered publication before removing its directory', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261202T120000000Z', '2026-12-02T12:00:00.000Z');
  const temporaryDirectory = await stage(exportRoot, value);
  let compensatedExportId = null;

  await assert.rejects(
    () =>
      publishVerifiedParquetExport({
        rootDirectory: exportRoot,
        temporaryDirectory,
        exportId: value.exportId,
        verification: value.verification,
        register: async () => {},
        compensateRegistration: async (registration) => {
          compensatedExportId = registration.export_id;
        },
        writeLatestPointer: async () => {
          const error = new Error('simulated disk failure');
          error.code = 'ENOSPC';
          throw error;
        },
      }),
    (error) =>
      error.code === 'PARQUET_POINTER_PUBLICATION_FAILED'
      && error.publication_state === 'registration_compensated'
      && error.compensation_failed === false,
  );

  assert.equal(compensatedExportId, value.exportId);
  assert.equal(
    await fs.access(path.join(exportRoot, PARQUET_LATEST_POINTER)).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(
    await fs.access(path.join(exportRoot, value.exportId)).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('verified export publishes registration, pointer and fresh status', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261203T000000000Z', '2026-12-03T00:00:00.000Z');
  let recordedRegistration;
  const published = await publish(
    exportRoot,
    value,
    async (registration) => {
      recordedRegistration = registration;
    },
  );

  const pointer = JSON.parse(
    await fs.readFile(path.join(exportRoot, PARQUET_LATEST_POINTER), 'utf8'),
  );
  assert.equal(pointer.export_id, value.exportId);
  assert.equal(pointer.pointer_version, 1);
  assert.equal(recordedRegistration.export_id, value.exportId);
  assert.equal(
    JSON.parse(
      await fs.readFile(
        path.join(exportRoot, value.exportId, PARQUET_REGISTRATION_FILE),
        'utf8',
      ),
    ).manifest_sha256,
    published.registration.manifest_sha256,
  );
  assert.equal(
    await resolvePublishedParquetDirectory(exportRoot),
    path.join(exportRoot, value.exportId),
  );

  const status = await getParquetLifecycleStatus(exportRoot, {
    now: new Date('2026-12-03T02:00:00.000Z'),
  });
  assert.equal(status.status, 'fresh');
  assert.equal(status.ok, true);
  assert.equal(status.latest.export_id, value.exportId);
});

test('older export cannot replace newer published pointer', async (t) => {
  const { exportRoot } = await createRoot(t);
  const newer = fixture('current-20261205T000000000Z', '2026-12-05T00:00:00.000Z');
  await publish(exportRoot, newer);
  const older = fixture('current-20261204T000000000Z', '2026-12-04T00:00:00.000Z');

  await assert.rejects(
    () => publish(exportRoot, older),
    /Refusing to replace newer Parquet export/u,
  );
  assert.equal(
    JSON.parse(
      await fs.readFile(path.join(exportRoot, PARQUET_LATEST_POINTER), 'utf8'),
    ).export_id,
    newer.exportId,
  );
});

test('lifecycle status distinguishes missing, stale and invalid exports', async (t) => {
  const { exportRoot } = await createRoot(t);
  assert.equal((await getParquetLifecycleStatus(exportRoot)).status, 'missing');

  const value = fixture('current-20261206T000000000Z', '2026-12-06T00:00:00.000Z');
  await publish(exportRoot, value);
  const stale = await getParquetLifecycleStatus(exportRoot, {
    now: new Date('2026-12-08T00:00:01.000Z'),
  });
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.warning_codes, ['parquet_export_stale']);

  const manifestPath = path.join(exportRoot, value.exportId, 'manifest.json');
  await fs.writeFile(manifestPath, '{"tampered":true}\n', 'utf8');
  const invalid = await getParquetLifecycleStatus(exportRoot);
  assert.equal(invalid.status, 'invalid');
  assert.deepEqual(invalid.warning_codes, ['parquet_latest_export_invalid']);
});

test('lifecycle status verifies actual Parquet file bytes instead of trusting metadata', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261206T120000000Z', '2026-12-06T12:00:00.000Z');
  await publish(exportRoot, value);
  const dataPath = path.join(
    exportRoot,
    value.exportId,
    value.manifest.files[0].relative_path,
  );
  const original = await fs.readFile(dataPath);

  await fs.writeFile(dataPath, Buffer.concat([original, Buffer.from('x')]));
  const tampered = await getParquetLifecycleStatus(exportRoot, {
    now: new Date('2026-12-06T13:00:00.000Z'),
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.status, 'invalid');
  assert.deepEqual(tampered.warning_codes, ['parquet_latest_export_invalid']);
  const discovered = await discoverParquetExports(exportRoot);
  assert.equal(discovered[0].verified, false);
  assert.equal(discovered[0].reason, 'parquet_file_integrity_invalid');

  await fs.writeFile(dataPath, original);
  const restored = await getParquetLifecycleStatus(exportRoot, {
    now: new Date('2026-12-06T13:00:00.000Z'),
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'fresh');

  await fs.rm(dataPath);
  const missing = await getParquetLifecycleStatus(exportRoot, {
    now: new Date('2026-12-06T13:00:00.000Z'),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'invalid');
});

test('retention keeps active and minimum verified exports, only deleting registered expired exports', async (t) => {
  const { exportRoot } = await createRoot(t);
  const dates = [
    '2026-11-01T00:00:00.000Z',
    '2026-11-02T00:00:00.000Z',
    '2026-11-03T00:00:00.000Z',
    '2026-11-04T00:00:00.000Z',
    '2026-11-05T00:00:00.000Z',
  ];
  const exports = [];
  for (const generatedAt of dates) {
    const exportId = `current-${generatedAt.replaceAll(/[-:.]/g, '')}`;
    const value = fixture(exportId, generatedAt);
    exports.push(value);
    await publish(exportRoot, value);
  }
  const unregistered = path.join(
    exportRoot,
    'current-20261001T000000000Z',
  );
  await fs.mkdir(unregistered);
  const now = new Date('2026-12-10T00:00:00.000Z');
  const auditPath = path.join(exportRoot, 'retention-audit.jsonl');

  const dryRun = await applyParquetRetention(exportRoot, {
    now,
    retentionDays: 5,
    minimumVerifiedExports: 2,
    auditPath,
  });
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.mode, 'dry_run');
  assert.equal(dryRun.applied, false);
  assert.ok(dryRun.warnings.includes('parquet_unregistered_export_present'));
  assert.deepEqual(dryRun.deleted_export_ids, []);
  assert.deepEqual(
    [...dryRun.planned_deletion_export_ids].sort(),
    exports.slice(0, 3).map((entry) => entry.exportId).sort(),
  );
  for (const plannedId of dryRun.planned_deletion_export_ids) {
    await fs.access(path.join(exportRoot, plannedId));
  }

  await assert.rejects(
    () =>
      applyParquetRetention(exportRoot, {
        now,
        retentionDays: 5,
        minimumVerifiedExports: 2,
        apply: true,
      }),
    /requires --confirm=PRUNE_PARQUET_EXPORTS/u,
  );

  const retired = [];
  const retention = await applyParquetRetention(exportRoot, {
    now,
    retentionDays: 5,
    minimumVerifiedExports: 2,
    apply: true,
    confirmation: PARQUET_PRUNE_CONFIRMATION,
    auditPath,
    retireRegistrations: async (exportIds, retiredAt) => {
      retired.push({ exportIds, retiredAt });
    },
  });

  assert.equal(retention.ok, true);
  assert.deepEqual(
    [...retention.deleted_export_ids].sort(),
    exports.slice(0, 3).map((entry) => entry.exportId).sort(),
  );
  assert.deepEqual(
    [...retention.retained_export_ids].sort(),
    exports.slice(3).map((entry) => entry.exportId).sort(),
  );
  assert.equal(retention.unregistered_export_count, 1);
  assert.ok(retention.warnings.includes('parquet_unregistered_export_present'));
  assert.equal(retired.length, 1);
  assert.deepEqual([...retired[0].exportIds].sort(), [...retention.deleted_export_ids].sort());
  await fs.access(unregistered);
  for (const deletedId of retention.deleted_export_ids) {
    assert.equal(
      await fs.access(path.join(exportRoot, deletedId)).then(
        () => true,
        () => false,
      ),
      false,
    );
  }
  const auditEntries = (await fs.readFile(auditPath, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(auditEntries.length, 2);
  assert.equal(auditEntries[0].mode, 'dry_run');
  assert.equal(auditEntries[1].mode, 'apply');
  assert.deepEqual(
    auditEntries[1].deleted_export_ids,
    retention.deleted_export_ids,
  );
});

test('retention refuses to act without an authoritative valid pointer', async (t) => {
  const { exportRoot } = await createRoot(t);
  const retention = await applyParquetRetention(exportRoot);
  assert.equal(retention.ok, false);
  assert.equal(retention.applied, false);
  assert.equal(retention.error_code, 'parquet_latest_pointer_missing');
});

test('retirement reconciliation repairs registrations whose directories are already gone', async (t) => {
  const { exportRoot } = await createRoot(t);
  const active = fixture('current-20261206T180000000Z', '2026-12-06T18:00:00.000Z');
  await publish(exportRoot, active);
  const present = 'current-20261205T180000000Z';
  const missing = 'current-20261204T180000000Z';
  await fs.mkdir(path.join(exportRoot, present));
  const calls = [];
  const pool = {
    async query(sql, parameters) {
      calls.push({ sql, parameters });
      if (sql.includes('SELECT export_id')) {
        return {
          rowCount: 3,
          rows: [
            { export_id: active.exportId },
            { export_id: present },
            { export_id: missing },
          ],
        };
      }
      if (sql.includes('UPDATE ops.parquet_export_registration')) {
        return { rowCount: parameters[0].length, rows: [] };
      }
      throw new Error('Unexpected reconciliation query');
    },
  };

  const reconciliation = await reconcileParquetExportRetirements(
    pool,
    exportRoot,
    { now: new Date('2026-12-28T10:00:00.000Z') },
  );
  assert.equal(reconciliation.ok, true);
  assert.deepEqual(reconciliation.present_export_ids, [present, active.exportId].sort());
  assert.deepEqual(reconciliation.retired_missing_export_ids, [missing]);
  assert.equal(reconciliation.retired_count, 1);
  assert.deepEqual(calls[1].parameters[0], [missing]);
  assert.equal(calls[1].parameters[1], '2026-12-28T10:00:00.000Z');
});

test('finance-domain artifacts are forbidden in Parquet publication', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture(
    'current-20261207T000000000Z',
    '2026-12-07T00:00:00.000Z',
    { finance: true },
  );
  await assert.rejects(
    () => publish(exportRoot, value),
    /Finance-domain tables are forbidden/u,
  );
});

test('A1 table catalog excludes finance-domain specs', () => {
  assert.ok(deferredFinanceParquetSpecs.length > 0);
  assert.ok(
    deferredFinanceParquetSpecs.every((spec) => spec.name.startsWith('finance_')),
  );
  assert.equal(
    parquetTableSpecs.some(
      (spec) =>
        spec.name.startsWith('finance_')
        || String(spec.sourceTable).split('.').at(-1).startsWith('finance_'),
    ),
    false,
  );
});

test('manifest hash mismatch cannot publish', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261208T000000000Z', '2026-12-08T00:00:00.000Z');
  const temporaryDirectory = await stage(exportRoot, value);
  value.verification.manifest_sha256 = 'f'.repeat(64);

  await assert.rejects(
    () =>
      publishVerifiedParquetExport({
        rootDirectory: exportRoot,
        temporaryDirectory,
        exportId: value.exportId,
        verification: value.verification,
      }),
    /does not match the staged manifest/u,
  );
  assert.equal(
    await fs.access(path.join(exportRoot, value.exportId)).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('per-file verification metadata mismatch cannot publish', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261208T120000000Z', '2026-12-08T12:00:00.000Z');
  const temporaryDirectory = await stage(exportRoot, value);
  value.verification.files[0].sha256 = 'f'.repeat(64);

  await assert.rejects(
    () =>
      publishVerifiedParquetExport({
        rootDirectory: exportRoot,
        temporaryDirectory,
        exportId: value.exportId,
        verification: value.verification,
      }),
    /does not match the staged manifest/u,
  );
});

test('immutable target directory cannot be overwritten', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261209T000000000Z', '2026-12-09T00:00:00.000Z');
  await publish(exportRoot, value);
  const originalManifest = await fs.readFile(
    path.join(exportRoot, value.exportId, 'manifest.json'),
    'utf8',
  );
  const duplicate = fixture(value.exportId, value.generatedAt);

  await assert.rejects(
    () => publish(exportRoot, duplicate),
    /immutable and already exists/u,
  );
  assert.equal(
    await fs.readFile(
      path.join(exportRoot, value.exportId, 'manifest.json'),
      'utf8',
    ),
    originalManifest,
  );
});

test('invalid pointer is reported as an invalid lifecycle state', async (t) => {
  const { exportRoot } = await createRoot(t);
  await fs.writeFile(
    path.join(exportRoot, PARQUET_LATEST_POINTER),
    '{"pointer_version":1,"export_id":"../escape"}\n',
    'utf8',
  );
  const status = await getParquetLifecycleStatus(exportRoot);
  assert.equal(status.ok, false);
  assert.equal(status.status, 'invalid');
  assert.deepEqual(status.warning_codes, ['parquet_latest_export_invalid']);
});

test('symbolic-link root and managed export entries are rejected', async (t) => {
  const { root, exportRoot } = await createRoot(t);
  const linkedRoot = path.join(root, 'linked-exports');
  let linkCreated = false;
  try {
    await fs.symlink(
      exportRoot,
      linkedRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    linkCreated = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) throw error;
  }
  if (!linkCreated) {
    t.skip('Directory links are unavailable on this host');
    return;
  }
  await assert.rejects(
    () => readPublishedParquetPointer(linkedRoot),
    /Parquet root must be a regular directory/u,
  );
  assert.throws(
    () => acquireParquetLifecycleLock(linkedRoot),
    /lifecycle root must be a regular directory/u,
  );

  const value = fixture('current-20261210T000000000Z', '2026-12-10T00:00:00.000Z');
  await publish(exportRoot, value);
  const linkTarget = path.join(root, 'external-export');
  await fs.mkdir(linkTarget);
  const linkedExport = path.join(exportRoot, 'current-20261211T000000000Z');
  await fs.symlink(
    linkTarget,
    linkedExport,
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const discovered = await discoverParquetExports(exportRoot);
  const linked = discovered.find((entry) => entry.name === path.basename(linkedExport));
  assert.equal(linked.verified, false);
  assert.equal(linked.reason, 'symbolic_link_forbidden');

  const retention = await applyParquetRetention(exportRoot, {
    now: new Date('2026-12-11T00:00:00.000Z'),
  });
  assert.equal(retention.ok, false);
  assert.equal(retention.error_code, 'parquet_managed_export_not_regular');
});

test('database registration detects conflicting immutable hashes', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261212T000000000Z', '2026-12-12T00:00:00.000Z');
  const published = await publish(exportRoot, value);
  const conflictingPool = {
    queries: [],
    async query(sql, parameters) {
      this.queries.push({ sql, parameters });
      if (sql.includes('INSERT INTO ops.parquet_export_registration')) {
        return { rowCount: 0, rows: [] };
      }
      return {
        rowCount: 1,
        rows: [
          {
            manifest_sha256: 'f'.repeat(64),
            verification_sha256: published.registration.verification_sha256,
          },
        ],
      };
    },
  };
  await assert.rejects(
    () => registerParquetExport(conflictingPool, published.registration),
    /Conflicting Parquet registration already exists/u,
  );
  assert.equal(conflictingPool.queries.length, 2);
});

test('retention reports audit write failures without hiding deletion state', async (t) => {
  const { exportRoot } = await createRoot(t);
  const value = fixture('current-20261213T000000000Z', '2026-12-13T00:00:00.000Z');
  await publish(exportRoot, value);

  const retention = await applyParquetRetention(exportRoot, {
    now: new Date('2026-12-14T00:00:00.000Z'),
    retentionDays: 30,
    minimumVerifiedExports: 1,
    auditPath: exportRoot,
  });
  assert.equal(retention.ok, false);
  assert.ok(retention.warnings.includes('parquet_retention_audit_failed'));
  assert.equal(typeof retention.audit_error, 'string');
});

test('prune CLI defaults to dry-run and requires explicit confirmation to delete', async (t) => {
  const { exportRoot } = await createRoot(t);
  const older = fixture('current-20261101T000000000Z', '2026-11-01T00:00:00.000Z');
  const active = fixture('current-20261210T000000000Z', '2026-12-10T00:00:00.000Z');
  await publish(exportRoot, older);
  await publish(exportRoot, active);
  const script = path.join(projectRoot, 'scripts', 'prune-parquet-exports.mjs');
  const common = [
    `--root=${exportRoot}`,
    '--now=2026-12-20T00:00:00.000Z',
    '--days=5',
    '--min-verified-exports=1',
  ];

  const dryRunResult = await execFileAsync(
    process.execPath,
    [script, ...common],
    { cwd: projectRoot, encoding: 'utf8' },
  );
  const dryRun = JSON.parse(dryRunResult.stdout);
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.mode, 'dry_run');
  assert.deepEqual(dryRun.deleted_export_ids, []);
  await fs.access(path.join(exportRoot, older.exportId));

  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [script, ...common, '--apply'],
        { cwd: projectRoot, encoding: 'utf8' },
      ),
    (error) => {
      const payload = JSON.parse(error.stdout);
      return payload.ok === false
        && payload.mode === 'apply'
        && payload.error_code === 'PARQUET_PRUNE_CONFIRMATION_REQUIRED'
        && /^[0-9a-f]{16}$/u.test(payload.error_fingerprint)
        && !Object.hasOwn(payload, 'error');
    },
  );

  const auditPath = path.join(exportRoot, 'prune-cli-audit.jsonl');
  const applyResult = await execFileAsync(
    process.execPath,
    [
      script,
      ...common,
      '--apply',
      `--confirm=${PARQUET_PRUNE_CONFIRMATION}`,
      `--audit=${auditPath}`,
    ],
    { cwd: projectRoot, encoding: 'utf8' },
  );
  const applied = JSON.parse(applyResult.stdout);
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.deleted_export_ids, [older.exportId]);
  await assert.rejects(() => fs.access(path.join(exportRoot, older.exportId)));
  await fs.access(path.join(exportRoot, active.exportId));
  assert.equal(
    JSON.parse((await fs.readFile(auditPath, 'utf8')).trim()).mode,
    'apply',
  );
});

test('lifecycle lock rejects concurrent owner and releases cleanly', async (t) => {
  const { exportRoot } = await createRoot(t);
  const lock = acquireParquetLifecycleLock(exportRoot);
  assert.throws(
    () => acquireParquetLifecycleLock(exportRoot),
    /held by active process/u,
  );
  lock.release();
  const next = acquireParquetLifecycleLock(exportRoot);
  next.release();
});

test('lifecycle lock safely reclaims a dead owner and fails closed during recovery', async (t) => {
  const { exportRoot } = await createRoot(t);
  const lockPath = path.join(exportRoot, '.parquet-lifecycle.lock');
  await fs.mkdir(lockPath);
  await fs.writeFile(
    path.join(lockPath, 'owner.json'),
    `${JSON.stringify({ pid: 99999999, token: 'dead-owner' })}\n`,
    'utf8',
  );

  const reclaimed = acquireParquetLifecycleLock(exportRoot);
  assert.equal(
    JSON.parse(
      await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8'),
    ).pid,
    process.pid,
  );
  reclaimed.release();

  const recoveryPath = `${lockPath}.recovery`;
  await fs.mkdir(recoveryPath);
  assert.throws(
    () => acquireParquetLifecycleLock(exportRoot),
    /recovery has invalid content/u,
  );
  await fs.rm(recoveryPath, { recursive: true, force: true });
  const afterRecovery = acquireParquetLifecycleLock(exportRoot);
  afterRecovery.release();

  await fs.mkdir(recoveryPath);
  await fs.writeFile(
    path.join(recoveryPath, 'owner.json'),
    `${JSON.stringify({ pid: 99999999, token: 'dead-recovery-owner' })}\n`,
    'utf8',
  );
  const afterDeadRecoveryOwner = acquireParquetLifecycleLock(exportRoot);
  afterDeadRecoveryOwner.release();

  await fs.mkdir(recoveryPath);
  await fs.utimes(
    recoveryPath,
    new Date(Date.now() - 16 * 60 * 1000),
    new Date(Date.now() - 16 * 60 * 1000),
  );
  const afterStaleInvalidRecoveryMarker = acquireParquetLifecycleLock(exportRoot);
  afterStaleInvalidRecoveryMarker.release();
});

test('lifecycle CLIs expose only safe error codes and fingerprints', async (t) => {
  await createRoot(t);
  const scripts = [
    ['parquet-lifecycle-status.mjs', '--SECRET=/private/token'],
    ['prune-parquet-exports.mjs', '--SECRET=/private/token'],
    ['verify-parquet.mjs', '--SECRET=/private/token'],
  ];

  for (const [name, argument] of scripts) {
    const result = await execFileAsync(
      process.execPath,
      [path.join(projectRoot, 'scripts', name), argument],
      {
        cwd: projectRoot,
        encoding: 'utf8',
        env: { ...process.env },
      },
    ).then(
      (value) => ({ error: null, value }),
      (error) => ({ error, value: null }),
    );
    assert.ok(result.error, `${name} should reject the unknown argument`);
    const payload = JSON.parse(result.error.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error_code, 'PARQUET_INVALID_ARGUMENT');
    assert.match(payload.error_fingerprint, /^[0-9a-f]{16}$/u);
    assert.equal(Object.hasOwn(payload, 'error'), false);
    assert.equal(
      JSON.stringify(payload).includes('/private/token'),
      false,
    );
  }
});
