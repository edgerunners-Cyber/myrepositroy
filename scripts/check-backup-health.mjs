#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

export const DEFAULT_PLATFORM_ROOT =
  'D:\\codex\\app-data\\tiktok-shop-platform';
export const DEFAULT_MAX_AGE_HOURS = 26;

const HOUR_MS = 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const OBJECT_NAME_PATTERN =
  /^object-store-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;

function rounded(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function safeName(value) {
  return typeof value === 'string' && value.length <= 240 ? value : null;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestampFromObjectName(name) {
  const match = OBJECT_NAME_PATTERN.exec(String(name ?? ''));
  if (!match) return null;
  const [, year, month, day, hour, minute, second, millisecond] = match;
  const parsed = Date.parse(
    `${year}-${month}-${day}T${hour}:${minute}:${second}.${millisecond}Z`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}

async function statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function readJsonFile(target) {
  return JSON.parse(await fsp.readFile(target, 'utf8'));
}

function positiveNumber(value, label) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 168) {
    throw new Error(`${label} must be between 1 and 168 hours`);
  }
  return parsed;
}

function ageHours(timestampMs, nowMs) {
  return rounded((nowMs - timestampMs) / HOUR_MS);
}

async function hashFile(target) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(target);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function listFilesRecursive(root, suffix) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(target);
      } else if (entry.isFile() && target.endsWith(suffix)) {
        files.push(target);
      }
    }
  }
  return files;
}

async function verifyObjectHashes(objectFiles, concurrency = 16) {
  const normalized = objectFiles.map((file) => path.resolve(file));
  let cursor = 0;
  let verified = 0;
  let hashFailures = 0;
  async function worker() {
    while (cursor < normalized.length) {
      const file = normalized[cursor];
      cursor += 1;
      const actual = await hashFile(file);
      const expected = path.basename(file, '.body').toLowerCase();
      if (actual === expected) verified += 1;
      else hashFailures += 1;
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(normalized.length, 1)) },
      () => worker(),
    ),
  );
  return { verified, hashFailures };
}

function safeIssue(scope, code, details = {}) {
  return { scope, code, ...details };
}

async function inspectPostgresqlBackups({
  root,
  nowMs,
  maxAgeHours,
}) {
  const issues = [];
  const warnings = [];
  const rootStat = await statOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) {
    return {
      ok: false,
      status: 'unhealthy',
      root,
      issues: [safeIssue('postgresql', 'backup_directory_missing')],
      warnings,
    };
  }
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const dumpEntries = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.dump'))
    .map((entry) => entry.name);
  const manifestEntries = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name);
  const validManifests = [];
  const invalidManifests = [];

  for (const name of manifestEntries) {
    const manifestPath = path.join(root, name);
    const stat = await fsp.stat(manifestPath);
    try {
      const manifest = await readJsonFile(manifestPath);
      const createdMs = parseTimestamp(manifest?.createdAtUtc);
      if (!createdMs) throw new Error('createdAtUtc missing');
      validManifests.push({
        manifest_name: safeName(name),
        manifest,
        manifest_path: manifestPath,
        created_at_ms: createdMs,
        fallback_ms: stat.mtimeMs,
      });
    } catch {
      invalidManifests.push({
        manifest_name: safeName(name),
        timestamp_ms: stat.mtimeMs,
      });
    }
  }

  if (validManifests.length === 0) {
    issues.push(safeIssue('postgresql', 'no_complete_backup'));
    return {
      ok: false,
      status: 'unhealthy',
      root,
      issues,
      warnings,
      invalid_manifests: invalidManifests,
    };
  }

  validManifests.sort((left, right) => right.created_at_ms - left.created_at_ms);
  const latest = validManifests[0];
  const manifest = latest.manifest;
  const fileName = safeName(manifest?.file);
  const safeDumpName = (
    !fileName
    || path.basename(fileName) !== fileName
    || !fileName.endsWith('.dump')
  ) ? null : fileName;
  if (!safeDumpName) {
    issues.push(safeIssue('postgresql', 'manifest_invalid'));
  }
  for (const invalid of invalidManifests) {
    if (invalid.timestamp_ms > latest.created_at_ms) {
      issues.push(safeIssue('postgresql', 'newer_incomplete_backup', {
        manifest_name: invalid.manifest_name,
      }));
    } else {
      warnings.push(safeIssue('postgresql', 'historical_invalid_manifest', {
        manifest_name: invalid.manifest_name,
      }));
    }
  }
  if (
    !Number.isSafeInteger(manifest?.bytes)
    || manifest.bytes < 1
    || typeof manifest?.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/iu.test(manifest.sha256)
  ) {
    issues.push(safeIssue('postgresql', 'manifest_invalid'));
  }

  let dumpStat = null;
  if (safeDumpName) {
    dumpStat = await statOrNull(path.join(root, safeDumpName));
  }
  if (!dumpStat || !dumpStat.isFile()) {
    issues.push(safeIssue('postgresql', 'backup_file_missing', {
      file: safeDumpName,
    }));
  }

  const referencedDumps = new Set(
    validManifests
      .map((entry) => safeName(entry.manifest?.file))
      .filter((name) => name && path.basename(name) === name)
      .filter(Boolean),
  );
  for (const dumpName of dumpEntries) {
    if (referencedDumps.has(dumpName)) continue;
    const dumpStatEntry = await fsp.stat(path.join(root, dumpName));
    if (dumpStatEntry.mtimeMs > latest.created_at_ms) {
      issues.push(safeIssue('postgresql', 'newer_incomplete_backup', {
        file: safeName(dumpName),
      }));
    } else {
      warnings.push(safeIssue('postgresql', 'historical_unreferenced_dump', {
        file: safeName(dumpName),
      }));
    }
  }

  const computedAgeHours = ageHours(latest.created_at_ms, nowMs);
  if (latest.created_at_ms - nowMs > CLOCK_SKEW_MS) {
    issues.push(safeIssue('postgresql', 'timestamp_in_future'));
  } else if (computedAgeHours > maxAgeHours) {
    issues.push(safeIssue('postgresql', 'backup_stale', {
      age_hours: computedAgeHours,
      max_age_hours: maxAgeHours,
    }));
  }

  let sizeMatch = false;
  let hashMatch = false;
  if (dumpStat?.isFile()) {
    sizeMatch = dumpStat.size === manifest?.bytes;
    if (!sizeMatch) {
      issues.push(safeIssue('postgresql', 'size_mismatch', {
        expected_bytes: manifest?.bytes ?? null,
        actual_bytes: dumpStat.size,
      }));
    } else if (
      typeof manifest?.sha256 === 'string'
    ) {
      const actualHash = await hashFile(path.join(root, safeDumpName));
      hashMatch = actualHash === manifest.sha256.toLowerCase();
      if (!hashMatch) {
        issues.push(safeIssue('postgresql', 'hash_mismatch', {
          expected_sha256: manifest.sha256.toLowerCase(),
          actual_sha256: actualHash,
        }));
      }
    }
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'healthy' : 'unhealthy',
    root,
    latest_complete: {
      manifest: latest.manifest_name,
      file: safeDumpName,
      created_at_utc: manifest?.createdAtUtc ?? null,
      age_hours: computedAgeHours,
      bytes: manifest?.bytes ?? null,
      actual_bytes: dumpStat?.size ?? null,
      sha256: manifest?.sha256?.toLowerCase?.() ?? null,
      size_match: sizeMatch,
      hash_match: hashMatch,
    },
    issues,
    warnings,
  };
}

async function inspectObjectBackupCandidate(root, name) {
  const archivePath = path.join(root, name);
  const archiveStat = await statOrNull(archivePath);
  if (!archiveStat) {
    return { name, valid: false, issues: ['archive_missing'] };
  }
  const siblingManifestPath = `${archivePath}.manifest.json`;
  const embeddedManifestPath = path.join(archivePath, 'backup-manifest.json');
  let manifestPath = null;
  let manifestSource = null;
  if ((await statOrNull(siblingManifestPath))?.isFile()) {
    manifestPath = siblingManifestPath;
    manifestSource = 'sibling';
  } else if (
    archiveStat.isDirectory()
    && (await statOrNull(embeddedManifestPath))?.isFile()
  ) {
    manifestPath = embeddedManifestPath;
    manifestSource = 'embedded';
  }
  if (!manifestPath) {
    return {
      name,
      valid: false,
      timestamp_ms:
        timestampFromObjectName(name) ?? archiveStat.mtimeMs,
      issues: ['manifest_missing'],
    };
  }
  let manifest;
  try {
    manifest = await readJsonFile(manifestPath);
  } catch {
    return {
      name,
      valid: false,
      manifest_source: manifestSource,
      timestamp_ms:
        timestampFromObjectName(name) ?? archiveStat.mtimeMs,
      issues: ['manifest_invalid'],
    };
  }
  const createdMs =
    parseTimestamp(manifest.created_at_utc)
    ?? timestampFromObjectName(name)
    ?? archiveStat.mtimeMs;
  const issues = [];
  if (manifest.archive !== name) issues.push('archive_name_mismatch');

  if (archiveStat.isDirectory()) {
    if (manifest.artifact_type !== 'directory') {
      issues.push('artifact_type_mismatch');
    }
    const objectFiles = await listFilesRecursive(
      path.join(archivePath, 'objects', 'sha256'),
      '.body',
    );
    const responseManifestFiles = await listFilesRecursive(
      path.join(archivePath, 'manifests', 'responses'),
      '.json',
    );
    if (objectFiles.length !== manifest.object_files) {
      issues.push('object_count_mismatch');
    }
    if (responseManifestFiles.length !== manifest.response_manifest_files) {
      issues.push('response_manifest_count_mismatch');
    }
    if (
      Number.isFinite(manifest.object_bytes)
      && Number.isFinite(manifest.response_manifest_bytes)
      && manifest.archive_bytes !==
        manifest.object_bytes + manifest.response_manifest_bytes
    ) {
      issues.push('manifest_size_inconsistent');
    }
    return {
      name,
      valid: issues.length === 0,
      artifact_type: 'directory',
      manifest_source: manifestSource,
      archive_path: archivePath,
      created_at_utc: manifest.created_at_utc ?? null,
      timestamp_ms: createdMs,
      archive_bytes: manifest.archive_bytes ?? null,
      object_files: objectFiles.length,
      response_manifest_files: responseManifestFiles.length,
      object_bytes: manifest.object_bytes ?? null,
      response_manifest_bytes: manifest.response_manifest_bytes ?? null,
      object_file_paths: objectFiles,
      issues,
    };
  }

  if (Number.isFinite(manifest.archive_bytes)) {
    if (archiveStat.size !== manifest.archive_bytes) {
      issues.push('archive_size_mismatch');
    }
  }
  return {
    name,
    valid: issues.length === 0,
    artifact_type: manifest.artifact_type ?? 'archive',
    manifest_source: manifestSource,
    archive_path: archivePath,
    created_at_utc: manifest.created_at_utc ?? null,
    timestamp_ms: createdMs,
    archive_bytes: manifest.archive_bytes ?? archiveStat.size,
    issues,
  };
}

async function inspectObjectBackups({
  root,
  nowMs,
  maxAgeHours,
  deep,
}) {
  const issues = [];
  const warnings = [];
  const rootStat = await statOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) {
    return {
      ok: false,
      status: 'unhealthy',
      root,
      issues: [safeIssue('object_store', 'backup_directory_missing')],
      warnings,
    };
  }
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const candidateNames = new Set();
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('object-store-')) {
      candidateNames.add(entry.name);
    } else if (
      entry.isFile()
      && entry.name.startsWith('object-store-')
      && entry.name.endsWith('.manifest.json')
    ) {
      candidateNames.add(entry.name.slice(0, -'.manifest.json'.length));
    }
  }

  const inspected = [];
  for (const name of [...candidateNames].sort()) {
    inspected.push(await inspectObjectBackupCandidate(root, name));
  }
  const complete = inspected
    .filter((item) => item.valid)
    .sort((left, right) => right.timestamp_ms - left.timestamp_ms);
  const invalid = inspected
    .filter((item) => !item.valid)
    .sort((left, right) => right.timestamp_ms - left.timestamp_ms);

  for (const item of invalid) {
    const message = {
      backup: safeName(item.name),
      issues: item.issues,
    };
    if (complete.length === 0 || item.timestamp_ms > complete[0].timestamp_ms) {
      issues.push(safeIssue('object_store', 'newer_incomplete_backup', message));
    } else {
      warnings.push(safeIssue(
        'object_store',
        'historical_incomplete_backup',
        message,
      ));
    }
  }

  if (complete.length === 0) {
    issues.push(safeIssue('object_store', 'no_complete_backup'));
    return {
      ok: false,
      status: 'unhealthy',
      root,
      issues,
      warnings,
      deep,
    };
  }

  const latest = complete[0];
  const computedAgeHours = ageHours(latest.timestamp_ms, nowMs);
  if (latest.timestamp_ms - nowMs > CLOCK_SKEW_MS) {
    issues.push(safeIssue('object_store', 'timestamp_in_future'));
  } else if (computedAgeHours > maxAgeHours) {
    issues.push(safeIssue('object_store', 'backup_stale', {
      age_hours: computedAgeHours,
      max_age_hours: maxAgeHours,
    }));
  }

  let deepResult = null;
  if (
    deep
    && latest.artifact_type === 'directory'
    && Array.isArray(latest.object_file_paths)
  ) {
    const verified = await verifyObjectHashes(latest.object_file_paths);
    deepResult = {
      objects_verified: verified.verified,
      hash_failures: verified.hashFailures,
    };
    if (verified.hashFailures > 0) {
      issues.push(safeIssue('object_store', 'object_hash_mismatch', {
        hash_failures: verified.hashFailures,
        checked_objects: verified.verified + verified.hashFailures,
      }));
    }
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'healthy' : 'unhealthy',
    root,
    deep,
    latest_complete: {
      archive: latest.name,
      artifact_type: latest.artifact_type,
      manifest_source: latest.manifest_source,
      created_at_utc: latest.created_at_utc,
      age_hours: computedAgeHours,
      archive_bytes: latest.archive_bytes,
      object_files: latest.object_files ?? null,
      response_manifest_files: latest.response_manifest_files ?? null,
      object_bytes: latest.object_bytes ?? null,
      response_manifest_bytes: latest.response_manifest_bytes ?? null,
    },
    deep_result: deepResult,
    issues,
    warnings,
  };
}

export async function checkBackupHealth({
  platformRoot = DEFAULT_PLATFORM_ROOT,
  postgresqlRoot = null,
  objectRoot = null,
  now = new Date(),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  postgresqlMaxAgeHours = maxAgeHours,
  objectMaxAgeHours = maxAgeHours,
  deep = false,
} = {}) {
  const resolvedPlatformRoot = path.resolve(platformRoot);
  const resolvedPostgresqlRoot = path.resolve(
    postgresqlRoot ?? path.join(resolvedPlatformRoot, 'backups', 'postgresql'),
  );
  const resolvedObjectRoot = path.resolve(
    objectRoot ?? path.join(resolvedPlatformRoot, 'backups', 'objects'),
  );
  const checkedAt = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(checkedAt.getTime())) {
    throw new Error('Health check time must be a valid date');
  }
  const checkedAtMs = checkedAt.getTime();
  const postgresqlHours = positiveNumber(
    postgresqlMaxAgeHours,
    'PostgreSQL max age hours',
  );
  const objectHours = positiveNumber(
    objectMaxAgeHours,
    'Object backup max age hours',
  );
  const [postgresql, objectStore] = await Promise.all([
    inspectPostgresqlBackups({
      root: resolvedPostgresqlRoot,
      nowMs: checkedAtMs,
      maxAgeHours: postgresqlHours,
    }),
    inspectObjectBackups({
      root: resolvedObjectRoot,
      nowMs: checkedAtMs,
      maxAgeHours: objectHours,
      deep: Boolean(deep),
    }),
  ]);
  const ok = postgresql.ok && objectStore.ok;
  return {
    schema_version: 1,
    checked_at_utc: checkedAt.toISOString(),
    ok,
    status: ok ? 'healthy' : 'unhealthy',
    deep: Boolean(deep),
    thresholds: {
      postgresql_max_age_hours: postgresqlHours,
      object_max_age_hours: objectHours,
    },
    checks: {
      postgresql,
      object_store: objectStore,
    },
    issues: [...postgresql.issues, ...objectStore.issues],
    warnings: [...postgresql.warnings, ...objectStore.warnings],
  };
}

async function writeReport(report, outputPath, root = projectRoot) {
  const normalized = String(outputPath ?? '').replaceAll('\\', '/');
  if (
    path.isAbsolute(outputPath)
    || !normalized.startsWith('reports/')
    || !normalized.endsWith('.json')
    || normalized.includes('/../')
  ) {
    throw new Error('Output must be a reports/*.json relative path');
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, normalized);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Output path escaped project root');
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(
      temporary,
      `${JSON.stringify(report, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

const USAGE = [
  'Usage: npm run backup:health -- [options]',
  '',
  'Checks latest PostgreSQL and object-store backup completeness and freshness.',
  'Options:',
  '  --platform-root=<dir>',
  '  --postgres-root=<dir>',
  '  --object-root=<dir>',
  '  --max-age-hours=<1-168>',
  '  --postgres-max-age-hours=<1-168>',
  '  --object-max-age-hours=<1-168>',
  '  --now=<ISO timestamp>',
  '  --deep',
  '  --output=<reports/file.json>',
  '',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const knownPrefixes = [
    '--platform-root=',
    '--postgres-root=',
    '--object-root=',
    '--max-age-hours=',
    '--postgres-max-age-hours=',
    '--object-max-age-hours=',
    '--now=',
    '--output=',
  ];
  const unknown = argv.filter(
    (value) =>
      value !== '--deep'
      && !knownPrefixes.some((prefix) => value.startsWith(prefix)),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const platformRoot = optionValue(
    argv,
    'platform-root',
    DEFAULT_PLATFORM_ROOT,
  );
  const maxAgeHours = Number(
    optionValue(argv, 'max-age-hours', String(DEFAULT_MAX_AGE_HOURS)),
  );
  const report = await checkBackupHealth({
    platformRoot,
    postgresqlRoot: optionValue(argv, 'postgres-root', null),
    objectRoot: optionValue(argv, 'object-root', null),
    maxAgeHours,
    postgresqlMaxAgeHours: Number(
      optionValue(
        argv,
        'postgres-max-age-hours',
        String(maxAgeHours),
      ),
    ),
    objectMaxAgeHours: Number(
      optionValue(
        argv,
        'object-max-age-hours',
        String(maxAgeHours),
      ),
    ),
    now: optionValue(argv, 'now', new Date().toISOString()),
    deep: argv.includes('--deep'),
  });
  const output = optionValue(argv, 'output', null);
  const outputPath = output ? await writeReport(report, output) : null;
  process.stdout.write(`${JSON.stringify({
    ...report,
    report_path: outputPath,
  })}\n`);
  return report.ok ? 0 : 1;
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        status: 'error',
        error_code: 'BACKUP_HEALTH_CHECK_FAILED',
      })}\n`);
      process.exitCode = 1;
    });
}
