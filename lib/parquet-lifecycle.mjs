import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { codedError } from './safe-failure-evidence.mjs';

export const PARQUET_PRUNE_CONFIRMATION = 'PRUNE_PARQUET_EXPORTS';
export const PARQUET_VERIFICATION_VERSION = 1;
export const DEFAULT_PARQUET_RETENTION_KEEP = 2;
export const PARQUET_LATEST_POINTER = 'latest.json';
export const PARQUET_REGISTRATION_FILE = 'registration.json';
export const PARQUET_LIFECYCLE_LOCK_FILE = '.parquet-lifecycle.lock';
export const DEFAULT_PARQUET_RETENTION_DAYS = 30;
export const DEFAULT_PARQUET_MIN_VERIFIED_EXPORTS = 7;
export const DEFAULT_PARQUET_STALE_AFTER_HOURS = 36;

const MANAGED_EXPORT_PATTERN = /^current-\d{8}T\d{9}Z$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const FINANCE_NAME_PATTERN = /^finance_/;
const REQUIRED_VERIFICATION_CHECKS = Object.freeze([
  'sha256_and_size',
  'row_counts',
  'keys_unique',
  'field_types',
  'minor_amounts_are_int64',
  'relationships',
  'no_pii_or_raw_payload_columns',
]);

export function isManagedParquetExportName(value) {
  return typeof value === 'string' && MANAGED_EXPORT_PATTERN.test(value);
}

function resolveManagedPath(rootDirectory, name) {
  if (!isManagedParquetExportName(name)) {
    throw new Error(`Unmanaged Parquet export directory name: ${String(name)}`);
  }
  const resolvedRoot = path.resolve(rootDirectory);
  const resolved = path.resolve(resolvedRoot, name);
  if (path.dirname(resolved) !== resolvedRoot) {
    throw new Error(`Parquet export path escapes managed root: ${String(name)}`);
  }
  return resolved;
}

function assertSafeExportId(value) {
  if (!isManagedParquetExportName(value)) {
    throw new Error(`Invalid Parquet export id: ${String(value)}`);
  }
  return value;
}

function assertChildPath(rootDirectory, targetPath, label) {
  const root = path.resolve(rootDirectory);
  const target = path.resolve(targetPath);
  if (
    target === root
    || !target.startsWith(`${root}${path.sep}`)
    || path.dirname(target) !== root
  ) {
    throw new Error(`${label} must be a direct child of ${root}`);
  }
  return target;
}

async function assertManagedRoot(rootDirectory, { create = false } = {}) {
  const root = path.resolve(rootDirectory);
  if (create) {
    await fs.mkdir(root, { recursive: true });
  }
  const stats = await fs.lstat(root);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Parquet root must be a regular directory: ${root}`);
  }
  return root;
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseDate(value, label) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`${label} must be an ISO timestamp`);
  }
  return timestamp;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function readJsonArtifact(filePath) {
  const stats = await fs.lstat(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(
      `Parquet lifecycle artifact must be a regular file: ${path.basename(filePath)}`,
    );
  }
  const buffer = await fs.readFile(filePath);
  return {
    value: JSON.parse(buffer.toString('utf8')),
    sha256: sha256(buffer),
    byteSize: buffer.byteLength,
  };
}

async function readOptionalJson(filePath) {
  try {
    return {
      exists: true,
      ...(await readJsonArtifact(filePath)),
      error: null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        exists: false,
        value: null,
        sha256: null,
        byteSize: null,
        error: null,
      };
    }
    return {
      exists: true,
      value: null,
      sha256: null,
      byteSize: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function writeJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  await fs.mkdir(directory, { recursive: true });
  const handle = await fs.open(temporaryPath, 'wx', 0o600);
  try {
    await handle.writeFile(jsonText(value), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

function resolveDirectParquetFile(exportDirectory, relativePath) {
  if (
    typeof relativePath !== 'string'
    || !relativePath
    || relativePath === '.'
    || relativePath === '..'
    || path.isAbsolute(relativePath)
    || relativePath.includes('/')
    || relativePath.includes('\\')
    || relativePath.includes('\0')
  ) {
    throw new Error('Parquet manifest file path must be a direct child');
  }
  const root = path.resolve(exportDirectory);
  const resolved = path.resolve(root, relativePath);
  if (path.dirname(resolved) !== root) {
    throw new Error('Parquet manifest file path escapes its export directory');
  }
  return resolved;
}

async function hashRegularFile(filePath) {
  const stats = await fs.lstat(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error('Parquet data artifact must be a regular non-symbolic-link file');
  }
  const hash = crypto.createHash('sha256');
  let byteSize = 0;
  for await (const chunk of fsSync.createReadStream(filePath)) {
    hash.update(chunk);
    byteSize += chunk.length;
  }
  return { sha256: hash.digest('hex'), byteSize };
}

async function verifyParquetDataFiles(exportDirectory, manifest) {
  if (!Array.isArray(manifest?.files) || manifest.files.length === 0) {
    throw new Error('Parquet manifest must contain data files');
  }
  const seenNames = new Set();
  const seenPaths = new Set();
  for (const file of manifest.files) {
    if (
      typeof file?.name !== 'string'
      || !file.name
      || seenNames.has(file.name)
      || typeof file.relative_path !== 'string'
      || seenPaths.has(file.relative_path)
      || !SHA256_PATTERN.test(file.sha256 ?? '')
      || !Number.isSafeInteger(file.row_count)
      || file.row_count < 0
      || !Number.isSafeInteger(file.file_bytes)
      || file.file_bytes < 0
    ) {
      throw new Error('Parquet manifest data file metadata is invalid');
    }
    seenNames.add(file.name);
    seenPaths.add(file.relative_path);
    const filePath = resolveDirectParquetFile(
      exportDirectory,
      file.relative_path,
    );
    const actual = await hashRegularFile(filePath);
    if (
      actual.byteSize !== file.file_bytes
      || actual.sha256 !== file.sha256
    ) {
      throw new Error('Parquet data artifact hash or size mismatch');
    }
  }
}

function verificationPassed(verification) {
  if (
    !verification ||
    verification.verification_version !== PARQUET_VERIFICATION_VERSION ||
    verification.ok !== true
  ) {
    return false;
  }
  if (
    !isManagedParquetExportName(verification.export_id) ||
    !SHA256_PATTERN.test(verification.manifest_sha256 ?? '')
  ) {
    return false;
  }
  if (!Array.isArray(verification.errors) || verification.errors.length > 0) {
    return false;
  }
  if (
    !verification.checks
    || typeof verification.checks !== 'object'
    || Array.isArray(verification.checks)
  ) {
    return false;
  }
  const checks = Object.values(verification.checks);
  return (
    checks.length > 0
    && checks.every((value) => value === true)
    && REQUIRED_VERIFICATION_CHECKS.every(
      (check) => verification.checks[check] === true,
    )
  );
}

function verificationMatchesManifest(
  verification,
  manifest,
  manifestSha256,
) {
  if (!verificationPassed(verification)) return false;
  if (
    verification.export_id !== manifest?.export_id ||
    verification.manifest_sha256 !== manifestSha256 ||
    !Array.isArray(manifest?.files) ||
    manifest.files.length === 0 ||
    !Array.isArray(verification.files)
  ) {
    return false;
  }
  const expectedFiles = new Map();
  for (const file of manifest.files) {
    if (
      typeof file?.name !== 'string' ||
      expectedFiles.has(file.name) ||
      !SHA256_PATTERN.test(file.sha256 ?? '') ||
      !Number.isSafeInteger(file.row_count) ||
      file.row_count < 0 ||
      !Number.isSafeInteger(file.file_bytes) ||
      file.file_bytes < 0
    ) {
      return false;
    }
    expectedFiles.set(file.name, file);
  }
  const verifiedFiles = verification.files;
  const actualNames = new Set();
  let rows = 0;
  let bytes = 0;
  for (const file of verifiedFiles) {
    const expected = expectedFiles.get(file?.name);
    if (
      typeof file?.name !== 'string' ||
      actualNames.has(file.name) ||
      !expected ||
      !Number.isSafeInteger(file.rows) ||
      file.rows < 0 ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.rows !== expected.row_count ||
      file.bytes !== expected.file_bytes ||
      file.sha256 !== expected.sha256
    ) {
      return false;
    }
    actualNames.add(file.name);
    rows += file.rows;
    bytes += file.bytes;
  }
  return (
    actualNames.size === expectedFiles.size
    && Number(verification.totals?.tables) === actualNames.size
    && Number(verification.totals?.rows) === rows
    && Number(verification.totals?.bytes) === bytes
  );
}

function validateRegistration(registration) {
  if (registration?.registration_version !== 1) {
    throw new Error('Unsupported Parquet registration version');
  }
  assertSafeExportId(registration.export_id);
  for (const field of ['manifest_sha256', 'verification_sha256']) {
    if (!SHA256_PATTERN.test(registration[field] ?? '')) {
      throw new Error(`Invalid Parquet registration ${field}`);
    }
  }
  parseDate(registration.generated_at, 'registration generated_at');
  parseDate(registration.verified_at, 'registration verified_at');
  parseDate(registration.registered_at, 'registration registered_at');
  return registration;
}

function containsFinanceFile(files) {
  return (
    Array.isArray(files) &&
    files.some((file) => {
      const candidates = [
        file?.name,
        file?.relative_path,
        file?.source_table,
        String(file?.source_table ?? '').split('.').at(-1),
      ];
      return candidates.some(
        (candidate) =>
          typeof candidate === 'string' &&
          (FINANCE_NAME_PATTERN.test(candidate) ||
            candidate.split(/[\\/]/).some((part) => FINANCE_NAME_PATTERN.test(part))),
      );
    })
  );
}

export function assertNoFinanceParquetArtifacts(manifest) {
  if (containsFinanceFile(manifest?.files)) {
    throw new Error('Finance-domain tables are forbidden in the A1 Parquet export');
  }
}

export async function writeImmutableParquetArtifact(filePath, value) {
  try {
    await fs.writeFile(
      filePath,
      `${JSON.stringify(value, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx' },
    );
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(
        `Immutable Parquet artifact already exists: ${path.basename(filePath)}`,
      );
    }
    throw error;
  }
}

export async function publishImmutableParquetDirectory({
  temporaryDirectory,
  finalDirectory,
  exportId,
}) {
  assertSafeExportId(exportId);
  const resolvedTemporary = path.resolve(temporaryDirectory);
  const resolvedFinal = path.resolve(finalDirectory);
  if (path.basename(resolvedFinal) !== exportId) {
    throw new Error('Parquet export directory must match its immutable export id');
  }
  if (path.dirname(resolvedTemporary) !== path.dirname(resolvedFinal)) {
    throw new Error('Parquet staging and final directories must share one parent');
  }
  const manifest = await readJson(path.join(resolvedTemporary, 'manifest.json'));
  if (manifest.export_id !== exportId) {
    throw new Error('Parquet manifest export_id does not match its publication target');
  }
  assertNoFinanceParquetArtifacts(manifest);

  try {
    await fs.lstat(resolvedFinal);
    throw new Error(`Parquet export is immutable and already exists: ${exportId}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.rename(resolvedTemporary, resolvedFinal);
  return resolvedFinal;
}

export function buildParquetRegistration({
  manifest,
  manifestSha256,
  verification,
  verificationSha256,
  registeredAt = new Date().toISOString(),
  retentionDays = DEFAULT_PARQUET_RETENTION_DAYS,
  minimumVerifiedExports = DEFAULT_PARQUET_MIN_VERIFIED_EXPORTS,
}) {
  if (!verificationMatchesManifest(verification, manifest, manifestSha256)) {
    throw new Error('Parquet export must pass verification before registration');
  }
  assertSafeExportId(manifest?.export_id);
  if (verification.export_id !== manifest.export_id) {
    throw new Error('Parquet verification export id does not match manifest');
  }
  if (!SHA256_PATTERN.test(manifestSha256 ?? '')) {
    throw new Error('Invalid Parquet manifest SHA-256');
  }
  if (!SHA256_PATTERN.test(verificationSha256 ?? '')) {
    throw new Error('Invalid Parquet verification SHA-256');
  }
  parseDate(manifest.generated_at, 'manifest generated_at');
  parseDate(verification.verified_at, 'verification verified_at');
  positiveInteger(retentionDays, 'retentionDays');
  positiveInteger(minimumVerifiedExports, 'minimumVerifiedExports');
  const registeredTimestamp = parseDate(registeredAt, 'registeredAt');
  return {
    registration_version: 1,
    export_id: manifest.export_id,
    shop_id: manifest.shop_id,
    region: manifest.region,
    relative_path: manifest.export_id,
    generated_at: manifest.generated_at,
    verified_at: verification.verified_at,
    registered_at: new Date(registeredTimestamp).toISOString(),
    manifest_sha256: manifestSha256,
    verification_sha256: verificationSha256,
    table_count: verification.totals?.tables ?? 0,
    row_count: verification.totals?.rows ?? 0,
    byte_size: verification.totals?.bytes ?? 0,
    totals: {
      tables: verification.totals?.tables ?? 0,
      rows: verification.totals?.rows ?? 0,
      bytes: verification.totals?.bytes ?? 0,
    },
    checks: verification.checks,
    retention_policy: {
      version: 1,
      retention_days: retentionDays,
      minimum_verified_exports: minimumVerifiedExports,
    },
    retention_until: new Date(
      registeredTimestamp + retentionDays * 86_400_000,
    ).toISOString(),
  };
}

function latestPointerFromRegistration(registration) {
  return {
    pointer_version: 1,
    export_id: registration.export_id,
    relative_path: registration.relative_path,
    shop_id: registration.shop_id,
    region: registration.region,
    generated_at: registration.generated_at,
    verified_at: registration.verified_at,
    registered_at: registration.registered_at,
    manifest_sha256: registration.manifest_sha256,
    verification_sha256: registration.verification_sha256,
    totals: registration.totals,
    retention_policy: registration.retention_policy,
  };
}

export async function readPublishedParquetPointer(rootDirectory) {
  const root = path.resolve(rootDirectory);
  try {
    const rootStats = await fs.lstat(root);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
      throw new Error(`Parquet root must be a regular directory: ${root}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const pointerPath = path.join(root, PARQUET_LATEST_POINTER);
  try {
    return (await readJsonArtifact(pointerPath)).value;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function resolvePublishedParquetDirectory(rootDirectory) {
  const pointer = await readPublishedParquetPointer(rootDirectory);
  if (!pointer) return null;
  if (
    pointer.pointer_version !== 1
    || pointer.relative_path !== pointer.export_id
  ) {
    throw new Error('Invalid Parquet latest pointer');
  }
  return assertChildPath(
    rootDirectory,
    path.join(rootDirectory, assertSafeExportId(pointer.export_id)),
    'Published Parquet export',
  );
}

export async function publishVerifiedParquetExport({
  rootDirectory,
  temporaryDirectory,
  exportId,
  verification,
  register = null,
  compensateRegistration = null,
  registeredAt = new Date().toISOString(),
  retentionDays = DEFAULT_PARQUET_RETENTION_DAYS,
  minimumVerifiedExports = DEFAULT_PARQUET_MIN_VERIFIED_EXPORTS,
  writeLatestPointer = writeJsonAtomic,
}) {
  const root = await assertManagedRoot(rootDirectory, { create: true });
  const safeExportId = assertSafeExportId(exportId);
  const temporary = assertChildPath(
    root,
    temporaryDirectory,
    'Temporary Parquet export',
  );
  const finalDirectory = assertChildPath(
    root,
    path.join(root, safeExportId),
    'Final Parquet export',
  );
  if (!verificationPassed(verification)) {
    throw new Error('Parquet export must pass verification before publication');
  }
  const temporaryStats = await fs.lstat(temporary);
  if (!temporaryStats.isDirectory() || temporaryStats.isSymbolicLink()) {
    throw new Error('Temporary Parquet export must be a regular directory');
  }
  const manifestArtifact = await readJsonArtifact(
    path.join(temporary, 'manifest.json'),
  );
  const manifest = manifestArtifact.value;
  if (manifest.export_id !== safeExportId) {
    throw new Error('Parquet manifest export id does not match export directory');
  }
  if (
    !verificationMatchesManifest(
      verification,
      manifest,
      manifestArtifact.sha256,
    )
  ) {
    throw new Error(
      'Parquet verification does not match the staged manifest and files',
    );
  }
  assertNoFinanceParquetArtifacts(manifest);

  try {
    await fs.lstat(finalDirectory);
    throw new Error(`Parquet export is immutable and already exists: ${safeExportId}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const existingPointer = await readPublishedParquetPointer(root);
  if (existingPointer) {
    if (
      existingPointer.pointer_version !== 1
      || typeof existingPointer.generated_at !== 'string'
    ) {
      throw new Error('Existing Parquet latest pointer is invalid');
    }
    if (
      parseDate(existingPointer.generated_at, 'latest generated_at')
      > parseDate(manifest.generated_at, 'manifest generated_at')
    ) {
      throw new Error('Refusing to replace newer Parquet export with older export');
    }
  }

  const verificationText = jsonText(verification);
  await writeImmutableParquetArtifact(
    path.join(temporary, 'verification.json'),
    verification,
  );
  const verificationSha256 = sha256(Buffer.from(verificationText, 'utf8'));
  const registration = buildParquetRegistration({
    manifest,
    manifestSha256: manifestArtifact.sha256,
    verification,
    verificationSha256,
    registeredAt,
    retentionDays,
    minimumVerifiedExports,
  });
  await writeImmutableParquetArtifact(
    path.join(temporary, PARQUET_REGISTRATION_FILE),
    registration,
  );

  let moved = false;
  let registered = register === null;
  let pointerWritten = false;
  try {
    await fs.rename(temporary, finalDirectory);
    moved = true;
    if (register) {
      await register(registration);
      registered = true;
    }
    const latest = latestPointerFromRegistration(registration);
    await writeLatestPointer(
      path.join(root, PARQUET_LATEST_POINTER),
      latest,
    );
    pointerWritten = true;
    return { registration, latest, finalDirectory };
  } catch (error) {
    let compensated = false;
    let compensationFailed = false;
    if (moved && registered && !pointerWritten && typeof compensateRegistration === 'function') {
      try {
        await compensateRegistration(registration);
        compensated = true;
      } catch {
        compensationFailed = true;
      }
    }
    if (moved && (!registered || compensated)) {
      const verifiedFinal = assertChildPath(
        root,
        finalDirectory,
        'Unregistered Parquet export',
      );
      await fs.rm(verifiedFinal, { recursive: true, force: true });
    }
    if (
      moved
      && registered
      && !pointerWritten
      && error
      && typeof error === 'object'
    ) {
      error.code = 'PARQUET_POINTER_PUBLICATION_FAILED';
      error.publication_state = compensated
        ? 'registration_compensated'
        : 'registered_without_latest_pointer';
      error.compensation_failed = compensationFailed;
    }
    throw error;
  }
}

async function inspectExport(rootDirectory, name, directoryEntry) {
  const resolvedPath = resolveManagedPath(rootDirectory, name);
  if (directoryEntry?.isSymbolicLink?.()) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'symbolic_link_forbidden',
      exported_at: null,
    };
  }
  const stats = await fs.lstat(resolvedPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'not_a_regular_directory',
      exported_at: null,
    };
  }

  const manifestResult = await readOptionalJson(path.join(resolvedPath, 'manifest.json'));
  if (!manifestResult.exists) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'manifest_missing',
      exported_at: null,
    };
  }
  if (manifestResult.error) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'manifest_invalid',
      detail: manifestResult.error,
      exported_at: null,
    };
  }
  const manifest = manifestResult.value;
  if (manifest?.manifest_version !== 1 || manifest?.export_id !== name) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'manifest_identity_invalid',
      exported_at: manifest?.generated_at ?? null,
    };
  }
  if (containsFinanceFile(manifest.files)) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: 'finance_domain_forbidden',
      exported_at: manifest.generated_at ?? null,
    };
  }

  const verificationResult = await readOptionalJson(
    path.join(resolvedPath, 'verification.json'),
  );
  if (!verificationResult.exists || verificationResult.error) {
    return {
      name,
      path: resolvedPath,
      verified: false,
      reason: verificationResult.error
        ? 'verification_invalid'
        : 'verification_missing',
      exported_at: manifest.generated_at ?? null,
      manifest,
    };
  }
  const verification = verificationResult.value;
  const metadataVerified = verificationMatchesManifest(
    verification,
    manifest,
    manifestResult.sha256,
  );
  let verified = metadataVerified;
  if (verified) {
    try {
      await verifyParquetDataFiles(resolvedPath, manifest);
    } catch {
      verified = false;
    }
  }
  return {
    name,
    path: resolvedPath,
    verified,
    reason: verified
      ? null
      : metadataVerified
        ? 'parquet_file_integrity_invalid'
        : 'verification_not_successful',
    exported_at: manifest.generated_at ?? null,
    manifest,
    verification,
  };
}

export async function inspectPublishedParquetExport(rootDirectory, pointer) {
  if (
    pointer?.pointer_version !== 1
    || pointer.relative_path !== pointer.export_id
  ) {
    throw new Error('Invalid Parquet latest pointer');
  }
  const exportId = assertSafeExportId(pointer.export_id);
  const exportDirectory = assertChildPath(
    rootDirectory,
    path.join(rootDirectory, exportId),
    'Published Parquet export',
  );
  const directoryStats = await fs.lstat(exportDirectory);
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error('Published Parquet export must be a regular directory');
  }
  const manifest = await readJsonArtifact(
    path.join(exportDirectory, 'manifest.json'),
  );
  const verification = await readJsonArtifact(
    path.join(exportDirectory, 'verification.json'),
  );
  const registration = await readJsonArtifact(
    path.join(exportDirectory, PARQUET_REGISTRATION_FILE),
  );
  validateRegistration(registration.value);
  if (
    manifest.value.export_id !== exportId
    || verification.value.export_id !== exportId
    || registration.value.export_id !== exportId
  ) {
    throw new Error('Parquet lifecycle artifacts disagree on export id');
  }
  if (
    !verificationMatchesManifest(
      verification.value,
      manifest.value,
      manifest.sha256,
    )
  ) {
    throw new Error('Published Parquet export is not verified');
  }
  await verifyParquetDataFiles(exportDirectory, manifest.value);
  assertNoFinanceParquetArtifacts(manifest.value);
  for (const [label, actual, expected] of [
    ['manifest', manifest.sha256, pointer.manifest_sha256],
    ['manifest registration', registration.value.manifest_sha256, pointer.manifest_sha256],
    ['verification', verification.sha256, pointer.verification_sha256],
    ['verification registration', registration.value.verification_sha256, pointer.verification_sha256],
  ]) {
    if (!SHA256_PATTERN.test(expected ?? '') || actual !== expected) {
      throw new Error(`Published Parquet ${label} hash mismatch`);
    }
  }
  if (
    registration.value.generated_at !== pointer.generated_at
    || registration.value.relative_path !== pointer.relative_path
    || registration.value.shop_id !== pointer.shop_id
    || registration.value.region !== pointer.region
    || registration.value.verified_at !== pointer.verified_at
    || registration.value.registered_at !== pointer.registered_at
    || JSON.stringify(registration.value.totals) !== JSON.stringify(pointer.totals)
    || JSON.stringify(registration.value.retention_policy)
      !== JSON.stringify(pointer.retention_policy)
  ) {
    throw new Error('Published Parquet pointer disagrees with registration');
  }
  return {
    exportId,
    exportDirectory,
    manifest: manifest.value,
    verification: verification.value,
    registration: registration.value,
  };
}

export async function getParquetLifecycleStatus(
  rootDirectory,
  {
    now = new Date(),
    staleAfterHours = DEFAULT_PARQUET_STALE_AFTER_HOURS,
  } = {},
) {
  positiveInteger(staleAfterHours, 'staleAfterHours');
  const checkedAt = now instanceof Date ? new Date(now) : new Date(now);
  if (!Number.isFinite(checkedAt.getTime())) {
    throw new Error('now must be a valid Date or ISO timestamp');
  }
  let pointer;
  try {
    pointer = await readPublishedParquetPointer(rootDirectory);
  } catch {
    return {
      schema_version: 'parquet-lifecycle-status-v1',
      ok: false,
      status: 'invalid',
      checked_at: checkedAt.toISOString(),
      warning_codes: ['parquet_latest_pointer_invalid'],
      latest: null,
    };
  }
  if (!pointer) {
    return {
      schema_version: 'parquet-lifecycle-status-v1',
      ok: false,
      status: 'missing',
      checked_at: checkedAt.toISOString(),
      warning_codes: ['parquet_export_missing'],
      latest: null,
    };
  }
  try {
    const state = await inspectPublishedParquetExport(rootDirectory, pointer);
    const generatedTimestamp = parseDate(
      state.registration.generated_at,
      'generated_at',
    );
    const ageSeconds = Math.max(
      0,
      Math.floor((checkedAt.getTime() - generatedTimestamp) / 1000),
    );
    const maxAgeSeconds = staleAfterHours * 3600;
    const stale = ageSeconds > maxAgeSeconds;
    const warningCodes = stale ? ['parquet_export_stale'] : [];
    return {
      schema_version: 'parquet-lifecycle-status-v1',
      ok: !stale,
      status: stale ? 'stale' : 'fresh',
      checked_at: checkedAt.toISOString(),
      age_seconds: ageSeconds,
      max_age_seconds: maxAgeSeconds,
      warning_codes: warningCodes,
      latest: {
        export_id: state.registration.export_id,
        relative_path: state.registration.relative_path,
        shop_id: state.registration.shop_id,
        region: state.registration.region,
        generated_at: state.registration.generated_at,
        verified_at: state.registration.verified_at,
        registered_at: state.registration.registered_at,
        manifest_sha256: state.registration.manifest_sha256,
        verification_sha256: state.registration.verification_sha256,
        totals: state.registration.totals,
      },
    };
  } catch {
    return {
      schema_version: 'parquet-lifecycle-status-v1',
      ok: false,
      status: 'invalid',
      checked_at: checkedAt.toISOString(),
      warning_codes: ['parquet_latest_export_invalid'],
      latest: null,
    };
  }
}

function compareExportNewest(left, right) {
  const leftTime = Date.parse(left.exported_at ?? '');
  const rightTime = Date.parse(right.exported_at ?? '');
  const safeLeftTime = Number.isFinite(leftTime) ? leftTime : -Infinity;
  const safeRightTime = Number.isFinite(rightTime) ? rightTime : -Infinity;
  if (safeLeftTime !== safeRightTime) return safeRightTime - safeLeftTime;
  return right.name.localeCompare(left.name);
}

export async function discoverParquetExports(rootDirectory) {
  const resolvedRoot = await assertManagedRoot(rootDirectory);
  const entries = await fs.readdir(resolvedRoot, { withFileTypes: true });
  const managedEntries = entries.filter(
    (entry) => isManagedParquetExportName(entry.name),
  );
  const inspected = await Promise.all(
    managedEntries.map((entry) =>
      inspectExport(resolvedRoot, entry.name, entry),
    ),
  );
  return inspected.sort(compareExportNewest);
}

export async function findLatestVerifiedParquetExport(rootDirectory) {
  const exports = await discoverParquetExports(rootDirectory);
  const latest = exports.find((entry) => entry.verified);
  if (!latest) {
    throw new Error(`No verified Parquet exports found under ${path.resolve(rootDirectory)}`);
  }
  return latest;
}

export function planParquetRetention(
  entries,
  { keep = DEFAULT_PARQUET_RETENTION_KEEP } = {},
) {
  if (!Number.isSafeInteger(keep) || keep < 1) {
    throw new Error('Parquet retention keep must be a positive integer');
  }
  const ordered = [...entries].sort(compareExportNewest);
  const verified = ordered.filter((entry) => entry.verified);
  if (verified.length === 0) {
    throw new Error('Refusing Parquet retention without at least one verified export');
  }
  const preserved = verified.slice(0, keep);
  const preservedNames = new Set(preserved.map((entry) => entry.name));
  const deletions = ordered
    .filter((entry) => !preservedNames.has(entry.name))
    .map((entry) => ({
      name: entry.name,
      path: entry.path,
      verified: entry.verified,
      reason: entry.verified ? 'outside_retention_window' : entry.reason,
    }));
  return {
    keep,
    latestVerified: verified[0].name,
    preserved: preserved.map((entry) => entry.name),
    deletions,
  };
}

async function appendAuditRecord(auditPath, report) {
  if (!auditPath) return;
  const resolvedAuditPath = path.resolve(auditPath);
  await fs.mkdir(path.dirname(resolvedAuditPath), { recursive: true });
  await fs.appendFile(
    resolvedAuditPath,
    `${JSON.stringify(report)}\n`,
    { encoding: 'utf8', flag: 'a' },
  );
}

export async function applyDirectoryParquetRetention({
  rootDirectory,
  keep = DEFAULT_PARQUET_RETENTION_KEEP,
  apply = false,
  confirmation = null,
  auditPath = null,
  now = new Date(),
}) {
  if (apply && confirmation !== PARQUET_PRUNE_CONFIRMATION) {
    throw codedError(
      'PARQUET_PRUNE_CONFIRMATION_REQUIRED',
      `Parquet cleanup requires --confirm=${PARQUET_PRUNE_CONFIRMATION}`,
    );
  }
  const resolvedRoot = path.resolve(rootDirectory);
  const entries = await discoverParquetExports(resolvedRoot);
  const plan = planParquetRetention(entries, { keep });
  const deleted = [];
  const errors = [];
  if (apply) {
    for (const deletion of plan.deletions) {
      const target = resolveManagedPath(resolvedRoot, deletion.name);
      try {
        const stats = await fs.lstat(target);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new Error(`Refusing to delete non-regular managed path: ${deletion.name}`);
        }
        await fs.rm(target, { recursive: true, force: false });
        deleted.push(deletion.name);
      } catch (error) {
        errors.push({
          name: deletion.name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  const report = {
    event: 'parquet_retention',
    recorded_at: now.toISOString(),
    mode: apply ? 'apply' : 'dry_run',
    applied: apply,
    ok: errors.length === 0,
    root: resolvedRoot,
    keep: plan.keep,
    latest_verified: plan.latestVerified,
    preserved: plan.preserved,
    planned_deletions: plan.deletions,
    deleted,
    errors,
  };
  await appendAuditRecord(auditPath, report);
  return report;
}

async function inspectRegisteredExport(rootDirectory, exportId) {
  const directory = assertChildPath(
    rootDirectory,
    path.join(rootDirectory, assertSafeExportId(exportId)),
    'Registered Parquet export',
  );
  const stats = await fs.lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('Registered Parquet export must be a regular directory');
  }
  const registration = await readJsonArtifact(
    path.join(directory, PARQUET_REGISTRATION_FILE),
  );
  validateRegistration(registration.value);
  if (registration.value.export_id !== exportId) {
    throw new Error('Parquet registration export id mismatch');
  }
  const manifest = await readJsonArtifact(
    path.join(directory, 'manifest.json'),
  );
  const verification = await readJsonArtifact(
    path.join(directory, 'verification.json'),
  );
  if (
    manifest.value.export_id !== exportId
    || verification.value.export_id !== exportId
    || !verificationMatchesManifest(
      verification.value,
      manifest.value,
      manifest.sha256,
    )
  ) {
    throw new Error('Registered Parquet export is invalid');
  }
  await verifyParquetDataFiles(directory, manifest.value);
  assertNoFinanceParquetArtifacts(manifest.value);
  if (
    manifest.sha256 !== registration.value.manifest_sha256
    || verification.sha256 !== registration.value.verification_sha256
    || registration.value.generated_at !== manifest.value.generated_at
    || registration.value.shop_id !== manifest.value.shop_id
    || registration.value.region !== manifest.value.region
    || registration.value.table_count !== verification.value.totals?.tables
    || registration.value.row_count !== verification.value.totals?.rows
    || registration.value.byte_size !== verification.value.totals?.bytes
  ) {
    throw new Error('Registered Parquet export hash mismatch');
  }
  return { directory, registration: registration.value };
}

export async function applyParquetRetention(
  rootDirectory,
  {
    now = new Date(),
    retentionDays = DEFAULT_PARQUET_RETENTION_DAYS,
    minimumVerifiedExports = DEFAULT_PARQUET_MIN_VERIFIED_EXPORTS,
    keepExportIds = [],
    apply = false,
    confirmation = null,
    auditPath = null,
    retireRegistrations = null,
  } = {},
) {
  if (apply && confirmation !== PARQUET_PRUNE_CONFIRMATION) {
    throw codedError(
      'PARQUET_PRUNE_CONFIRMATION_REQUIRED',
      `Parquet cleanup requires --confirm=${PARQUET_PRUNE_CONFIRMATION}`,
    );
  }
  positiveInteger(retentionDays, 'retentionDays');
  positiveInteger(minimumVerifiedExports, 'minimumVerifiedExports');
  const checkedAt = now instanceof Date ? new Date(now) : new Date(now);
  if (!Number.isFinite(checkedAt.getTime())) {
    throw new Error('now must be a valid Date or ISO timestamp');
  }
  const root = await assertManagedRoot(rootDirectory);
  const finish = async (report) => {
    if (!auditPath) return report;
    try {
      await appendAuditRecord(auditPath, report);
      return report;
    } catch (error) {
      return {
        ...report,
        ok: false,
        warnings: [
          ...(report.warnings ?? []),
          'parquet_retention_audit_failed',
        ],
        audit_error: error instanceof Error ? error.message : String(error),
      };
    }
  };
  let pointer;
  try {
    pointer = await readPublishedParquetPointer(root);
  } catch {
    return finish({
      schema_version: 'parquet-retention-result-v1',
      recorded_at: checkedAt.toISOString(),
      mode: apply ? 'apply' : 'dry_run',
      ok: false,
      applied: false,
      error_code: 'parquet_latest_pointer_invalid',
      deleted_export_ids: [],
      retained_export_ids: [],
      warnings: [],
    });
  }
  if (!pointer) {
    return finish({
      schema_version: 'parquet-retention-result-v1',
      recorded_at: checkedAt.toISOString(),
      mode: apply ? 'apply' : 'dry_run',
      ok: false,
      applied: false,
      error_code: 'parquet_latest_pointer_missing',
      deleted_export_ids: [],
      retained_export_ids: [],
      warnings: [],
    });
  }
  let activeExportId;
  try {
    await inspectPublishedParquetExport(root, pointer);
    activeExportId = assertSafeExportId(pointer.export_id);
  } catch {
    return finish({
      schema_version: 'parquet-retention-result-v1',
      recorded_at: checkedAt.toISOString(),
      mode: apply ? 'apply' : 'dry_run',
      ok: false,
      applied: false,
      error_code: 'parquet_latest_export_invalid',
      deleted_export_ids: [],
      retained_export_ids: [],
      warnings: [],
    });
  }

  const entries = await fs.readdir(root, { withFileTypes: true });
  const registered = [];
  const warnings = [];
  let unregisteredCount = 0;
  for (const entry of entries) {
    if (!isManagedParquetExportName(entry.name)) {
      continue;
    }
    const exportPath = path.join(root, entry.name);
    const exportStats = await fs.lstat(exportPath);
    if (!exportStats.isDirectory() || exportStats.isSymbolicLink()) {
      return finish({
        schema_version: 'parquet-retention-result-v1',
        recorded_at: checkedAt.toISOString(),
        mode: apply ? 'apply' : 'dry_run',
        ok: false,
        applied: false,
        error_code: 'parquet_managed_export_not_regular',
        deleted_export_ids: [],
        retained_export_ids: [],
        warnings: [`parquet_managed_export_not_regular:${entry.name}`],
      });
    }
    const registrationPath = path.join(
      root,
      entry.name,
      PARQUET_REGISTRATION_FILE,
    );
    let registrationStats;
    try {
      registrationStats = await fs.lstat(registrationPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      unregisteredCount += 1;
      continue;
    }
    if (
      !registrationStats.isFile()
      || registrationStats.isSymbolicLink()
    ) {
      warnings.push(`parquet_registration_not_regular:${entry.name}`);
      continue;
    }
    try {
      const inspected = await inspectRegisteredExport(root, entry.name);
      registered.push(inspected);
    } catch {
      warnings.push(`parquet_export_invalid:${entry.name}`);
    }
  }
  if (unregisteredCount > 0) {
    warnings.push('parquet_unregistered_export_present');
  }
  registered.sort(
    (left, right) =>
      Date.parse(right.registration.generated_at)
      - Date.parse(left.registration.generated_at),
  );
  const cutoff = checkedAt.getTime() - retentionDays * 86_400_000;
  const explicitKeep = new Set(
    keepExportIds.map((value) => assertSafeExportId(value)),
  );
  const retainedIds = new Set();
  for (const [index, item] of registered.entries()) {
    if (
      item.registration.export_id === activeExportId
      || index < minimumVerifiedExports
      || Date.parse(item.registration.generated_at) >= cutoff
      || explicitKeep.has(item.registration.export_id)
    ) {
      retainedIds.add(item.registration.export_id);
    }
  }

  const plannedDeletionIds = registered
    .map((item) => item.registration.export_id)
    .filter((exportId) => !retainedIds.has(exportId));
  const deletedExportIds = [];
  if (apply) {
    for (const item of registered) {
      const exportId = item.registration.export_id;
      if (!plannedDeletionIds.includes(exportId)) continue;
      const target = assertChildPath(
        root,
        item.directory,
        'Expired Parquet export',
      );
      try {
        const stats = await fs.lstat(target);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new Error('Refusing to delete non-regular managed export');
        }
        await fs.rm(target, { recursive: true, force: false });
        deletedExportIds.push(exportId);
      } catch {
        warnings.push(`parquet_export_delete_failed:${exportId}`);
        retainedIds.add(exportId);
      }
    }
  }

  if (retireRegistrations && deletedExportIds.length > 0) {
    try {
      await retireRegistrations(deletedExportIds, checkedAt.toISOString());
    } catch {
      warnings.push('parquet_registration_retirement_failed');
    }
  }
  for (const exportId of plannedDeletionIds) {
    if (!deletedExportIds.includes(exportId)) retainedIds.add(exportId);
  }

  return finish({
    schema_version: 'parquet-retention-result-v1',
    recorded_at: checkedAt.toISOString(),
    mode: apply ? 'apply' : 'dry_run',
    ok: warnings.every(
      (warning) =>
        !warning.startsWith('parquet_export_delete_failed:')
        && !warning.startsWith('parquet_export_invalid:')
        && !warning.startsWith('parquet_registration_not_regular:')
        && warning !== 'parquet_registration_retirement_failed',
    ),
    applied: apply,
    policy: {
      retention_days: retentionDays,
      minimum_verified_exports: minimumVerifiedExports,
      active_export_id: activeExportId,
    },
    planned_deletion_export_ids: plannedDeletionIds,
    deleted_export_ids: deletedExportIds,
    retained_export_ids: [...retainedIds].sort(),
    unregistered_export_count: unregisteredCount,
    warnings,
  });
}

export async function registerParquetExport(pool, registration) {
  validateRegistration(registration);
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('PostgreSQL pool is required for Parquet registration');
  }
  const inserted = await pool.query(
    `INSERT INTO ops.parquet_export_registration (
       export_id, shop_id, region, relative_path, generated_at, verified_at,
       registered_at, manifest_sha256, verification_sha256, table_count,
       row_count, byte_size, retention_until, details
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
     )
     ON CONFLICT (export_id) DO NOTHING
     RETURNING export_id`,
    [
      registration.export_id,
      registration.shop_id,
      registration.region,
      registration.relative_path,
      registration.generated_at,
      registration.verified_at,
      registration.registered_at,
      registration.manifest_sha256,
      registration.verification_sha256,
      registration.table_count,
      registration.row_count,
      registration.byte_size,
      registration.retention_until,
      JSON.stringify({
        checks: registration.checks,
        retention_policy: registration.retention_policy,
        totals: registration.totals,
      }),
    ],
  );
  if (inserted.rowCount === 1) {
    return { inserted: true, export_id: registration.export_id };
  }
  const existing = await pool.query(
    `SELECT manifest_sha256, verification_sha256
     FROM ops.parquet_export_registration
     WHERE export_id = $1`,
    [registration.export_id],
  );
  const row = existing.rows[0];
  if (
    !row
    || row.manifest_sha256 !== registration.manifest_sha256
    || row.verification_sha256 !== registration.verification_sha256
  ) {
    throw new Error('Conflicting Parquet registration already exists');
  }
  return { inserted: false, export_id: registration.export_id };
}

export async function retireParquetExportRegistrations(
  pool,
  exportIds,
  retiredAt = new Date().toISOString(),
) {
  if (!pool || typeof pool.query !== 'function') return { retired: 0 };
  const safeIds = exportIds.map((value) => assertSafeExportId(value));
  if (safeIds.length === 0) return { retired: 0 };
  parseDate(retiredAt, 'retiredAt');
  const result = await pool.query(
    `UPDATE ops.parquet_export_registration
     SET retired_at = COALESCE(retired_at, $2)
     WHERE export_id = ANY($1::text[])
       AND retired_at IS NULL`,
    [safeIds, retiredAt],
  );
  return { retired: result.rowCount ?? 0 };
}

export async function reconcileParquetExportRetirements(
  pool,
  rootDirectory,
  { now = new Date() } = {},
) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('PostgreSQL pool is required for Parquet retirement reconciliation');
  }
  const retiredAt = now instanceof Date ? new Date(now) : new Date(now);
  if (!Number.isFinite(retiredAt.getTime())) {
    throw new Error('now must be a valid Date or ISO timestamp');
  }
  const root = await assertManagedRoot(rootDirectory);
  const pointer = await readPublishedParquetPointer(root);
  let activeExportId = null;
  if (pointer) {
    if (
      pointer.pointer_version !== 1
      || pointer.relative_path !== pointer.export_id
    ) {
      throw new Error('Invalid Parquet latest pointer');
    }
    activeExportId = assertSafeExportId(pointer.export_id);
  }
  const registrations = await pool.query(
    `SELECT export_id
       FROM ops.parquet_export_registration
      WHERE retired_at IS NULL
      ORDER BY generated_at`,
  );
  const activeIds = (registrations.rows ?? [])
    .map((row) => assertSafeExportId(row.export_id));
  const missingIds = [];
  const presentIds = [];
  const warnings = [];
  for (const exportId of activeIds) {
    const exportDirectory = assertChildPath(
      root,
      path.join(root, exportId),
      'Registered Parquet export',
    );
    try {
      const stats = await fs.lstat(exportDirectory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        warnings.push(`parquet_registered_export_not_regular:${exportId}`);
        continue;
      }
      presentIds.push(exportId);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (exportId === activeExportId) {
        warnings.push('parquet_active_export_missing');
      } else {
        missingIds.push(exportId);
      }
    }
  }
  const retirement = missingIds.length > 0
    ? await retireParquetExportRegistrations(
      pool,
      missingIds,
      retiredAt.toISOString(),
    )
    : { retired: 0 };
  return {
    schema_version: 'parquet-retirement-reconciliation-v1',
    ok: warnings.length === 0,
    checked_at: retiredAt.toISOString(),
    active_export_id: activeExportId,
    present_export_ids: presentIds.sort(),
    retired_missing_export_ids: missingIds.sort(),
    retired_count: retirement.retired ?? 0,
    warnings,
  };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLifecycleLockEntry(lockPath) {
  let stats;
  try {
    stats = fsSync.lstatSync(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error('Parquet lifecycle lock must not be a symbolic link');
  }
  if (stats.isDirectory()) {
    const ownerPath = path.join(lockPath, 'owner.json');
    let ownerStats;
    try {
      ownerStats = fsSync.lstatSync(ownerPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return {
        state: 'invalid',
        kind: 'directory',
        mtimeMs: stats.mtimeMs,
      };
    }
    if (!ownerStats.isFile() || ownerStats.isSymbolicLink()) {
      return {
        state: 'invalid',
        kind: 'directory',
        mtimeMs: stats.mtimeMs,
      };
    }
    try {
      const owner = JSON.parse(fsSync.readFileSync(ownerPath, 'utf8'));
      return {
        state:
          Number.isInteger(owner?.pid)
          && owner.pid > 0
          && typeof owner?.token === 'string'
          && owner.token.length > 0
            ? 'valid'
            : 'invalid',
        owner,
        kind: 'directory',
        mtimeMs: stats.mtimeMs,
      };
    } catch (error) {
      if (error instanceof SyntaxError) {
        return {
          state: 'invalid',
          kind: 'directory',
          mtimeMs: stats.mtimeMs,
        };
      }
      throw error;
    }
  }
  if (!stats.isFile()) {
    return {
      state: 'invalid',
      kind: 'other',
      mtimeMs: stats.mtimeMs,
    };
  }
  try {
    const owner = JSON.parse(fsSync.readFileSync(lockPath, 'utf8'));
    return {
      state:
        Number.isInteger(owner?.pid)
        && owner.pid > 0
        && typeof owner?.token === 'string'
        && owner.token.length > 0
          ? 'valid'
          : 'invalid',
      owner,
      kind: 'legacy_file',
      mtimeMs: stats.mtimeMs,
    };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return {
        state: 'invalid',
        kind: 'legacy_file',
        mtimeMs: stats.mtimeMs,
      };
    }
    throw error;
  }
}

function assertLifecycleLockEntryMatches(lockPath, expected) {
  const current = readLifecycleLockEntry(lockPath);
  if (current.state === 'missing') {
    throw codedError(
      'PARQUET_LIFECYCLE_LOCK_CHANGED',
      'Parquet lifecycle lock changed before stale-entry cleanup',
    );
  }
  const sameValidOwner = expected.state === 'valid'
    && current.state === 'valid'
    && current.kind === expected.kind
    && current.owner?.pid === expected.owner?.pid
    && current.owner?.token === expected.owner?.token;
  const sameInvalidEntry = expected.state === 'invalid'
    && current.state === 'invalid'
    && current.kind === expected.kind
    && current.mtimeMs === expected.mtimeMs;
  if (!sameValidOwner && !sameInvalidEntry) {
    throw codedError(
      'PARQUET_LIFECYCLE_LOCK_CHANGED',
      'Parquet lifecycle lock changed before stale-entry cleanup',
    );
  }
  return current;
}

function removeStaleLifecycleLock(lockPath, entry) {
  assertLifecycleLockEntryMatches(lockPath, entry);
  if (entry.kind === 'directory') {
    const ownerNames = fsSync.readdirSync(lockPath);
    if (
      ownerNames.length > 1
      || (ownerNames.length === 1 && ownerNames[0] !== 'owner.json')
    ) {
      throw new Error(
        'Parquet lifecycle lock directory contains unexpected entries',
      );
    }
    assertLifecycleLockEntryMatches(lockPath, entry);
    fsSync.rmSync(lockPath, { recursive: true, force: false });
    return;
  }
  if (entry.kind === 'legacy_file') {
    assertLifecycleLockEntryMatches(lockPath, entry);
    fsSync.rmSync(lockPath, { force: false });
    return;
  }
  throw new Error('Parquet lifecycle lock has an unsupported entry type');
}

function createLifecycleLock(lockPath, payload) {
  fsSync.mkdirSync(lockPath, { mode: 0o700 });
  try {
    fsSync.writeFileSync(path.join(lockPath, 'owner.json'), payload, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    let cleanupError = null;
    try {
      const entries = fsSync.readdirSync(lockPath);
      if (entries.length === 0) {
        fsSync.rmdirSync(lockPath);
      } else if (entries.length === 1 && entries[0] === 'owner.json') {
        fsSync.rmSync(path.join(lockPath, 'owner.json'), { force: false });
        fsSync.rmdirSync(lockPath);
      }
    } catch (caughtCleanupError) {
      cleanupError = caughtCleanupError;
    }
    if (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Failed to create and clean up Parquet lifecycle lock',
      );
    }
    throw error;
  }
}

function createLifecycleLockHandle(lockPath, token) {
  return {
    release() {
      const current = readLifecycleLockEntry(lockPath);
      if (current.state === 'missing') return;
      if (
        current.state !== 'valid'
        || current.kind !== 'directory'
        || current.owner?.token !== token
      ) {
        throw new Error('Parquet lifecycle lock ownership changed');
      }
      const ownerNames = fsSync.readdirSync(lockPath);
      if (
        ownerNames.length !== 1
        || ownerNames[0] !== 'owner.json'
      ) {
        throw new Error(
          'Parquet lifecycle lock directory contains unexpected entries',
        );
      }
      fsSync.rmSync(lockPath, { recursive: true, force: false });
    },
  };
}

function lifecycleLockEntryNeedsFreshnessWindow(entry) {
  return entry.state !== 'valid';
}

function lifecycleRecoveryMarkerIsActive(entry) {
  return entry.state === 'valid' && processIsAlive(entry.owner?.pid);
}

function assertLifecycleRecoveryMarkerReclaimable(entry) {
  if (lifecycleRecoveryMarkerIsActive(entry)) {
    throw new Error('Parquet lifecycle lock recovery is already in progress');
  }
  if (
    lifecycleLockEntryNeedsFreshnessWindow(entry)
    && Date.now() - entry.mtimeMs < 15 * 60 * 1000
  ) {
    throw new Error('Parquet lifecycle lock recovery has invalid content');
  }
}

function readLifecycleRecoveryMarker(recoveryPath) {
  return readLifecycleLockEntry(recoveryPath);
}

function acquireRecoveryMarker(recoveryPath) {
  const token = crypto.randomUUID();
  const markerPayload = jsonText({
    pid: process.pid,
    started_at: new Date().toISOString(),
    token,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      createLifecycleLock(recoveryPath, markerPayload);
      return createLifecycleLockHandle(recoveryPath, token);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const entry = readLifecycleRecoveryMarker(recoveryPath);
      if (entry.state === 'missing') continue;
      assertLifecycleRecoveryMarkerReclaimable(entry);
      removeStaleLifecycleLock(recoveryPath, entry);
    }
  }
  throw new Error('Failed to acquire Parquet lifecycle recovery lock');
}

export function acquireParquetLifecycleLock(rootDirectory) {
  const root = path.resolve(rootDirectory);
  try {
    const stats = fsSync.lstatSync(root);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(
        `Parquet lifecycle root must be a regular directory: ${root}`,
      );
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fsSync.mkdirSync(root, { recursive: true });
    const stats = fsSync.lstatSync(root);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(
        `Parquet lifecycle root must be a regular directory: ${root}`,
      );
    }
  }
  const lockPath = path.join(root, PARQUET_LIFECYCLE_LOCK_FILE);
  const token = crypto.randomUUID();
  const payload = jsonText({
    pid: process.pid,
    started_at: new Date().toISOString(),
    token,
  });
  const recoveryPath = `${lockPath}.recovery`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const recoveryEntry = readLifecycleRecoveryMarker(recoveryPath);
    if (recoveryEntry.state !== 'missing') {
      assertLifecycleRecoveryMarkerReclaimable(recoveryEntry);
      removeStaleLifecycleLock(recoveryPath, recoveryEntry);
      continue;
    }
    try {
      createLifecycleLock(lockPath, payload);
      return createLifecycleLockHandle(lockPath, token);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const entry = readLifecycleLockEntry(lockPath);
      if (entry.state === 'missing') continue;
      if (entry.state === 'valid' && processIsAlive(entry.owner?.pid)) {
        throw new Error(
          `Parquet lifecycle lock is held by active process ${entry.owner.pid}`,
        );
      }
      if (
        entry.state !== 'valid'
        && Date.now() - entry.mtimeMs < 15 * 60 * 1000
      ) {
        throw new Error('Parquet lifecycle lock exists with invalid content');
      }
      const recoveryHandle = acquireRecoveryMarker(recoveryPath);
      try {
        const current = readLifecycleLockEntry(lockPath);
        if (current.state === 'missing') continue;
        if (current.state === 'valid' && processIsAlive(current.owner?.pid)) {
          throw new Error(
            `Parquet lifecycle lock is held by active process ${current.owner.pid}`,
          );
        }
        if (
          current.state !== 'valid'
          && Date.now() - current.mtimeMs < 15 * 60 * 1000
        ) {
          throw new Error(
            'Parquet lifecycle lock exists with invalid content',
          );
        }
        removeStaleLifecycleLock(lockPath, current);
        createLifecycleLock(lockPath, payload);
        return createLifecycleLockHandle(lockPath, token);
      } finally {
        recoveryHandle.release();
      }
    }
  }
  throw new Error('Failed to acquire Parquet lifecycle lock');
}
