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
export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_MIN_KEEP = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const OBJECT_NAME_PATTERN =
  /^object-store-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/iu;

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

function objectTimestamp(name) {
  const match = OBJECT_NAME_PATTERN.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, millisecond] = match;
  const parsed = Date.parse(
    `${year}-${month}-${day}T${hour}:${minute}:${second}.${millisecond}Z`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function boundedInteger(value, label, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

async function statOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function readJson(target) {
  return JSON.parse(await fsp.readFile(target, 'utf8'));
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

async function listFilesRecursive(root) {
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
      if (entry.isSymbolicLink()) return null;
      if (entry.isDirectory()) pending.push(target);
      else if (entry.isFile()) files.push(target);
    }
  }
  return files;
}

function assertDirectChild(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (
    path.dirname(resolvedTarget) !== resolvedRoot
    || path.basename(resolvedTarget) !== path.basename(target)
  ) {
    throw new Error(`Backup target escaped root: ${target}`);
  }
  return resolvedTarget;
}

export function selectBackupsToPrune(
  backups,
  {
    nowMs,
    retentionDays = DEFAULT_RETENTION_DAYS,
    minKeep = DEFAULT_MIN_KEEP,
  },
) {
  const sorted = [...backups].sort(
    (left, right) => right.timestampMs - left.timestampMs,
  );
  const retained = [];
  const prune = [];
  sorted.forEach((backup, index) => {
    const ageDays = rounded(Math.max(0, nowMs - backup.timestampMs) / DAY_MS);
    const entry = { ...backup, ageDays };
    if (ageDays <= retentionDays) {
      retained.push({ ...entry, reason: 'within_retention_window' });
    } else if (index < minKeep) {
      retained.push({ ...entry, reason: 'minimum_keep' });
    } else {
      prune.push({ ...entry, reason: 'expired_beyond_retention' });
    }
  });
  return { retained, prune };
}

async function inspectPostgresql(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const manifests = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name);
  const complete = [];
  const protectedEntries = [];
  const referencedDumps = new Set();

  for (const manifestName of manifests) {
    const manifestPath = path.join(root, manifestName);
    let manifest;
    try {
      manifest = await readJson(manifestPath);
    } catch {
      protectedEntries.push({
        id: manifestName,
        reason: 'manifest_invalid',
      });
      continue;
    }
    const dumpName = safeName(manifest?.file);
    const dumpPath = dumpName ? path.join(root, dumpName) : null;
    const createdAtMs = parseTimestamp(manifest?.createdAtUtc);
    if (
      !dumpName
      || path.basename(dumpName) !== dumpName
      || !dumpName.endsWith('.dump')
      || !createdAtMs
      || !Number.isSafeInteger(manifest?.bytes)
      || manifest.bytes < 1
      || typeof manifest?.sha256 !== 'string'
      || !SHA256_PATTERN.test(manifest.sha256)
    ) {
      protectedEntries.push({
        id: manifestName,
        reason: 'manifest_invalid',
      });
      continue;
    }
    referencedDumps.add(dumpName);
    const dumpStat = await statOrNull(dumpPath);
    if (!dumpStat || !dumpStat.isFile()) {
      protectedEntries.push({
        id: manifestName,
        reason: 'backup_file_missing',
      });
      continue;
    }
    if (dumpStat.size !== manifest.bytes) {
      protectedEntries.push({
        id: manifestName,
        reason: 'size_mismatch',
      });
      continue;
    }
    complete.push({
      id: `${manifestName} + ${dumpName}`,
      manifestName,
      dumpName,
      timestampMs: createdAtMs,
      bytes: manifest.bytes,
      sha256: manifest.sha256.toLowerCase(),
      hashExpected: manifest.sha256.toLowerCase(),
      paths: [manifestPath, dumpPath],
      hashPath: dumpPath,
    });
  }

  for (const entry of entries) {
    if (
      entry.isFile()
      && entry.name.endsWith('.dump')
      && !referencedDumps.has(entry.name)
    ) {
      protectedEntries.push({
        id: entry.name,
        reason: 'unreferenced_dump',
      });
    }
  }
  return { complete, protectedEntries };
}

async function inspectObjectStore(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const names = new Set();
  for (const entry of entries) {
    if (entry.name.startsWith('.staging-')) continue;
    if (
      entry.isDirectory()
      && OBJECT_NAME_PATTERN.test(entry.name)
    ) {
      names.add(entry.name);
    } else if (
      entry.isFile()
      && /^object-store-\d{8}T\d{9}Z\.zip$/u.test(entry.name)
    ) {
      names.add(entry.name);
    }
  }

  const complete = [];
  const protectedEntries = [];
  for (const name of [...names]) {
    const archivePath = path.join(root, name);
    const archiveStat = await statOrNull(archivePath);
    if (!archiveStat || archiveStat.isSymbolicLink()) {
      protectedEntries.push({ id: name, reason: 'archive_not_regular' });
      continue;
    }
    const siblingPath = `${archivePath}.manifest.json`;
    const embeddedPath = archiveStat.isDirectory()
      ? path.join(archivePath, 'backup-manifest.json')
      : null;
    let manifestPath = null;
    if ((await statOrNull(siblingPath))?.isFile()) {
      manifestPath = siblingPath;
    } else if (embeddedPath && (await statOrNull(embeddedPath))?.isFile()) {
      manifestPath = embeddedPath;
    }
    if (!manifestPath) {
      protectedEntries.push({ id: name, reason: 'manifest_missing' });
      continue;
    }
    let manifest;
    try {
      manifest = await readJson(manifestPath);
    } catch {
      protectedEntries.push({ id: name, reason: 'manifest_invalid' });
      continue;
    }
    const timestampMs =
      parseTimestamp(manifest?.created_at_utc)
      ?? objectTimestamp(name.replace(/\.zip$/u, ''));
    if (
      manifest?.archive !== name
      || !timestampMs
      || !Number.isSafeInteger(manifest?.archive_bytes)
      || manifest.archive_bytes < 1
    ) {
      protectedEntries.push({ id: name, reason: 'manifest_invalid' });
      continue;
    }
    if (archiveStat.isDirectory()) {
      if (
        manifest.artifact_type !== 'directory'
        || !Number.isSafeInteger(manifest.object_files)
        || !Number.isSafeInteger(manifest.response_manifest_files)
      ) {
        protectedEntries.push({ id: name, reason: 'manifest_invalid' });
        continue;
      }
      const objectRoot = path.join(archivePath, 'objects', 'sha256');
      const responseRoot = path.join(archivePath, 'manifests', 'responses');
      const objectFiles = await listFilesRecursive(objectRoot);
      const responseFiles = await listFilesRecursive(responseRoot);
      if (
        objectFiles === null
        || responseFiles === null
        || objectFiles.length !== manifest.object_files
        || responseFiles.length !== manifest.response_manifest_files
      ) {
        protectedEntries.push({ id: name, reason: 'file_count_mismatch_or_symlink' });
        continue;
      }
    } else if (archiveStat.size !== manifest.archive_bytes) {
      protectedEntries.push({ id: name, reason: 'archive_size_mismatch' });
      continue;
    }
    const paths = [archivePath];
    if (manifestPath === siblingPath) paths.push(siblingPath);
    complete.push({
      id: name,
      timestampMs,
      bytes: manifest.archive_bytes,
      paths,
      hashPath: archiveStat.isDirectory() ? null : archivePath,
      hashExpected: archiveStat.isDirectory() ? null : manifest.archive_sha256 ?? null,
    });
  }
  return { complete, protectedEntries };
}

async function verifyCandidateHash(candidate) {
  if (!candidate.hashPath) return true;
  if (
    typeof candidate.hashExpected !== 'string'
    || !SHA256_PATTERN.test(candidate.hashExpected)
  ) {
    return candidate.hashExpected === null;
  }
  return (await hashFile(candidate.hashPath)) === candidate.hashExpected.toLowerCase();
}

export async function pruneBackups({
  platformRoot = DEFAULT_PLATFORM_ROOT,
  postgresqlRoot = null,
  objectRoot = null,
  now = new Date(),
  retentionDays = DEFAULT_RETENTION_DAYS,
  minKeep = DEFAULT_MIN_KEEP,
  postgresqlRetentionDays = retentionDays,
  postgresqlMinKeep = minKeep,
  objectRetentionDays = retentionDays,
  objectMinKeep = minKeep,
  apply = false,
  confirmPrune = false,
} = {}) {
  if (apply && !confirmPrune) {
    throw new Error('--apply requires --confirm-prune');
  }
  const nowValue = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(nowValue.getTime())) {
    throw new Error('Prune time must be a valid date');
  }
  const pgDays = boundedInteger(
    postgresqlRetentionDays,
    'PostgreSQL retention days',
    1,
    3650,
  );
  const pgMin = boundedInteger(
    postgresqlMinKeep,
    'PostgreSQL min keep',
    1,
    3650,
  );
  const objectDays = boundedInteger(
    objectRetentionDays,
    'Object retention days',
    1,
    3650,
  );
  const objectMin = boundedInteger(
    objectMinKeep,
    'Object min keep',
    1,
    3650,
  );
  const resolvedPlatformRoot = path.resolve(platformRoot);
  const roots = {
    postgresql: path.resolve(
      postgresqlRoot ?? path.join(resolvedPlatformRoot, 'backups', 'postgresql'),
    ),
    object_store: path.resolve(
      objectRoot ?? path.join(resolvedPlatformRoot, 'backups', 'objects'),
    ),
  };

  const inspected = {
    postgresql: await inspectPostgresql(roots.postgresql),
    object_store: await inspectObjectStore(roots.object_store),
  };
  const plans = {
    postgresql: selectBackupsToPrune(inspected.postgresql.complete, {
      nowMs: nowValue.getTime(),
      retentionDays: pgDays,
      minKeep: pgMin,
    }),
    object_store: selectBackupsToPrune(inspected.object_store.complete, {
      nowMs: nowValue.getTime(),
      retentionDays: objectDays,
      minKeep: objectMin,
    }),
  };

  const deleted = [];
  const refused = [];
  if (apply) {
    for (const [kind, plan] of Object.entries(plans)) {
      for (const candidate of plan.prune) {
        if (!(await verifyCandidateHash(candidate))) {
          const actualSha256 = candidate.hashPath
            ? await hashFile(candidate.hashPath)
            : null;
          refused.push({
            kind,
            id: candidate.id,
            reason: 'hash_mismatch',
            expected_sha256: candidate.hashExpected?.toLowerCase?.() ?? null,
            actual_sha256: actualSha256,
          });
          continue;
        }
        const verifiedTargets = candidate.paths.map((target) =>
          assertDirectChild(roots[kind], target));
        for (const target of verifiedTargets) {
          if ((await statOrNull(target))?.isSymbolicLink()) {
            throw new Error(`Refusing to prune symbolic link: ${target}`);
          }
        }
        for (const target of verifiedTargets) {
          await fsp.rm(target, { recursive: true, force: true });
        }
        deleted.push({
          kind,
          id: candidate.id,
          age_days: candidate.ageDays,
          reclaimed_bytes: candidate.bytes,
        });
      }
    }
  }

  const protectedByKind = {
    postgresql: inspected.postgresql.protectedEntries,
    object_store: inspected.object_store.protectedEntries,
  };
  const retainedSummary = Object.fromEntries(
    Object.entries(plans).map(([kind, plan]) => [kind, plan.retained.map((item) => ({
      id: item.id,
      age_days: item.ageDays,
      bytes: item.bytes,
      reason: item.reason,
    }))]),
  );
  const candidates = Object.fromEntries(
    Object.entries(plans).map(([kind, plan]) => [kind, plan.prune.map((item) => ({
      id: item.id,
      age_days: item.ageDays,
      bytes: item.bytes,
      reason: item.reason,
    }))]),
  );
  return {
    schema_version: 1,
    checked_at_utc: nowValue.toISOString(),
    mode: apply ? 'apply' : 'dry_run',
    ok: refused.length === 0,
    policy: {
      postgresql: { retention_days: pgDays, min_keep: pgMin },
      object_store: { retention_days: objectDays, min_keep: objectMin },
    },
    roots,
    retained: retainedSummary,
    prune_candidates: candidates,
    deleted,
    refused,
    protected_incomplete: protectedByKind,
    reclaimed_bytes: deleted.reduce((sum, item) => sum + item.reclaimed_bytes, 0),
  };
}

async function writeReport(report, output, root) {
  const normalized = String(output ?? '').replaceAll('\\', '/');
  if (
    path.isAbsolute(output)
    || !normalized.startsWith('reports/')
    || !normalized.endsWith('.json')
    || normalized.includes('/../')
  ) {
    throw new Error('Output must be a reports/*.json relative path');
  }
  const target = path.resolve(root, normalized);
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
  'Usage: npm run backup:prune -- [options]',
  '',
  'Dry-run by default. Delete only complete, expired backups beyond min keep.',
  'Options:',
  '  --retention-days=<1-3650>',
  '  --min-keep=<1-3650>',
  '  --postgres-retention-days=<1-3650>',
  '  --postgres-min-keep=<1-3650>',
  '  --object-retention-days=<1-3650>',
  '  --object-min-keep=<1-3650>',
  '  --platform-root=<dir> --postgres-root=<dir> --object-root=<dir>',
  '  --now=<ISO timestamp>',
  '  --apply --confirm-prune',
  '  --output=reports/file.json',
  '',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const knownPrefixes = [
    '--retention-days=',
    '--min-keep=',
    '--postgres-retention-days=',
    '--postgres-min-keep=',
    '--object-retention-days=',
    '--object-min-keep=',
    '--platform-root=',
    '--postgres-root=',
    '--object-root=',
    '--now=',
    '--output=',
  ];
  const unknown = argv.filter((value) =>
    !['--apply', '--confirm-prune'].includes(value)
    && !knownPrefixes.some((prefix) => value.startsWith(prefix)));
  if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(', ')}`);

  const retentionDays = Number(optionValue(
    argv,
    'retention-days',
    String(DEFAULT_RETENTION_DAYS),
  ));
  const minKeep = Number(optionValue(argv, 'min-keep', String(DEFAULT_MIN_KEEP)));
  const report = await pruneBackups({
    platformRoot: optionValue(argv, 'platform-root', DEFAULT_PLATFORM_ROOT),
    postgresqlRoot: optionValue(argv, 'postgres-root', null),
    objectRoot: optionValue(argv, 'object-root', null),
    now: optionValue(argv, 'now', new Date().toISOString()),
    retentionDays,
    minKeep,
    postgresqlRetentionDays: Number(optionValue(
      argv,
      'postgres-retention-days',
      String(retentionDays),
    )),
    postgresqlMinKeep: Number(optionValue(
      argv,
      'postgres-min-keep',
      String(minKeep),
    )),
    objectRetentionDays: Number(optionValue(
      argv,
      'object-retention-days',
      String(retentionDays),
    )),
    objectMinKeep: Number(optionValue(
      argv,
      'object-min-keep',
      String(minKeep),
    )),
    apply: argv.includes('--apply'),
    confirmPrune: argv.includes('--confirm-prune'),
  });
  const outputPath = await writeReport(
    report,
    optionValue(argv, 'output', 'reports/backup-retention-prune-v1.json'),
    projectRoot,
  );
  process.stdout.write(`${JSON.stringify({ ...report, report_path: outputPath })}\n`);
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
        error_code: 'BACKUP_PRUNE_FAILED',
        error: String(error?.message ?? error).slice(0, 300),
      })}\n`);
      process.exitCode = 1;
    });
}
