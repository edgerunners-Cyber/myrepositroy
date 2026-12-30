import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_ROTATED_LOG_RETENTION_DAYS = 30;
export const DEFAULT_TEMPORARY_RETENTION_HOURS = 24;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SCAN_FILES = 10_000;
const DATED_LOG_NAME =
  /^(?:[a-z0-9][a-z0-9_.-]*)\.(?:log|jsonl)(?:\.gz)?$/i;
const DATE_MARKER =
  /(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])(?:[t_.-]?\d{6,9}z?)?/i;
const TEMPORARY_FILE_NAME = /^[a-z0-9][a-z0-9_.-]*\.tmp$/i;

function boundedInteger(value, label, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function normalizedPath(root, target) {
  return path.relative(root, target).replaceAll('\\', '/');
}

function safeRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 240
    && !path.isAbsolute(value)
    && !value.split('/').includes('..')
    ? value
    : 'protected-entry';
}

function withinRoot(realRoot, realTarget) {
  return realTarget === realRoot
    || realTarget.startsWith(`${realRoot}${path.sep}`);
}

function classifyFile(relativePath, name) {
  if (TEMPORARY_FILE_NAME.test(name)) {
    return {
      kind: 'temporary_file',
      age_unit: 'hours',
    };
  }
  const directOrArchive = relativePath === path.basename(relativePath)
    || relativePath.startsWith('archive/');
  if (
    directOrArchive
    && DATED_LOG_NAME.test(name)
    && DATE_MARKER.test(name)
  ) {
    return {
      kind: 'rotated_log',
      age_unit: 'days',
    };
  }
  return null;
}

async function inspectRoot(root) {
  const resolvedRoot = path.resolve(root);
  let rootStat;
  try {
    rootStat = await fs.lstat(resolvedRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        root: resolvedRoot,
        exists: false,
        entries: [],
      };
    }
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Runtime retention root must be a non-symlink directory');
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const directories = [{
    path: resolvedRoot,
    realPath: realRoot,
  }];
  const archive = path.join(resolvedRoot, 'archive');
  try {
    const archiveStat = await fs.lstat(archive);
    if (archiveStat.isDirectory() && !archiveStat.isSymbolicLink()) {
      directories.push({
        path: archive,
        realPath: await fs.realpath(archive),
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const entries = [];
  for (const directory of directories) {
    const children = await fs.readdir(directory.path, { withFileTypes: true });
    for (const child of children) {
      if (entries.length >= MAX_SCAN_FILES) {
        throw new Error(`Runtime retention scan exceeded ${MAX_SCAN_FILES} files`);
      }
      const absolutePath = path.join(directory.path, child.name);
      const relativePath = normalizedPath(resolvedRoot, absolutePath);
      let stat;
      try {
        stat = await fs.lstat(absolutePath);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      const classification = stat.isFile() && !stat.isSymbolicLink()
        ? classifyFile(relativePath, child.name)
        : null;
      let realTarget = null;
      if (classification) {
        try {
          realTarget = await fs.realpath(absolutePath);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      entries.push({
        absolutePath,
        relativePath: safeRelativePath(relativePath),
        name: child.name,
        stat,
        classification,
        realTarget,
        allowedDirectory: directory.realPath,
      });
    }
  }
  return {
    root: resolvedRoot,
    realRoot,
    exists: true,
    entries,
  };
}

function decisionFor(entry, {
  nowMs,
  rotatedLogRetentionDays,
  temporaryRetentionHours,
  allowedDirectory,
}) {
  if (!entry.classification || entry.stat.isSymbolicLink() || !entry.stat.isFile()) {
    return {
      bucket: 'ignored',
      reason: entry.name.endsWith('.log') ? 'active_or_unclassified_log' : 'not_selected',
    };
  }
  if (
    !entry.realTarget
    || !entry.allowedDirectory
    || path.dirname(entry.realTarget) !== entry.allowedDirectory
  ) {
    return { bucket: 'refused', reason: 'path_not_allowed' };
  }
  if (entry.stat.nlink > 1) {
    return { bucket: 'refused', reason: 'hard_link_not_allowed' };
  }
  const modifiedMs = entry.stat.mtimeMs;
  if (!Number.isFinite(modifiedMs) || modifiedMs > nowMs) {
    return { bucket: 'protected', reason: 'invalid_or_future_timestamp' };
  }
  const ageMs = nowMs - modifiedMs;
  const thresholdMs = entry.classification.kind === 'rotated_log'
    ? rotatedLogRetentionDays * DAY_MS
    : temporaryRetentionHours * HOUR_MS;
  if (ageMs < thresholdMs) {
    return {
      bucket: 'protected',
      reason: entry.classification.kind === 'rotated_log'
        ? 'within_rotated_log_retention'
        : 'within_temporary_retention',
    };
  }
  return {
    bucket: 'prune',
    reason: entry.classification.kind === 'rotated_log'
      ? 'expired_rotated_log'
      : 'expired_temporary_file',
    age_ms: ageMs,
  };
}

async function revalidate(candidate, realRoot) {
  const stat = await fs.lstat(candidate.absolutePath);
  const realTarget = await fs.realpath(candidate.absolutePath);
  if (
    stat.isSymbolicLink()
    || !stat.isFile()
    || stat.nlink > 1
    || !withinRoot(realRoot, realTarget)
    || stat.size !== candidate.size
    || stat.mtimeMs !== candidate.mtimeMs
  ) {
    return false;
  }
  return path.dirname(realTarget) === candidate.allowedDirectory;
}

export async function retainRuntimeHistory({
  runtimeRoot,
  now = new Date(),
  rotatedLogRetentionDays = DEFAULT_ROTATED_LOG_RETENTION_DAYS,
  temporaryRetentionHours = DEFAULT_TEMPORARY_RETENTION_HOURS,
  apply = false,
  confirmCleanup = false,
} = {}) {
  if (typeof runtimeRoot !== 'string' || runtimeRoot.trim().length === 0) {
    throw new Error('Runtime retention root is required');
  }
  if (apply && !confirmCleanup) {
    throw new Error('--apply requires --confirm-cleanup');
  }
  const timestamp = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Runtime retention time is invalid');
  }
  const logDays = boundedInteger(
    rotatedLogRetentionDays,
    'Rotated log retention days',
    1,
    3650,
  );
  const temporaryHours = boundedInteger(
    temporaryRetentionHours,
    'Temporary retention hours',
    1,
    8760,
  );
  const inspection = await inspectRoot(runtimeRoot);
  const realRoot = inspection.exists ? inspection.realRoot : null;
  const plan = inspection.entries.map((entry) => {
    const decision = inspection.exists
      ? decisionFor(entry, {
        nowMs: timestamp.getTime(),
        rotatedLogRetentionDays: logDays,
        temporaryRetentionHours: temporaryHours,
        allowedDirectory: entry.allowedDirectory,
      })
      : { bucket: 'ignored', reason: 'runtime_root_missing' };
    return {
      entry,
      decision,
    };
  });
  const prune = plan.filter((item) => item.decision.bucket === 'prune');
  const refused = plan
    .filter((item) => item.decision.bucket === 'refused')
    .map((item) => ({
      path: item.entry.relativePath,
      reason: item.decision.reason,
    }));
  const protectedEntries = plan
    .filter((item) => item.decision.bucket === 'protected')
    .map((item) => ({
      path: item.entry.relativePath,
      kind: item.entry.classification.kind,
      reason: item.decision.reason,
      age_hours: Math.round(
        (Math.max(0, timestamp.getTime() - item.entry.stat.mtimeMs) / HOUR_MS) * 10,
      ) / 10,
      bytes: item.entry.stat.size,
    }));
  const deleted = [];
  if (apply) {
    for (const item of prune) {
      const candidate = {
        ...item.entry,
        size: item.entry.stat.size,
        mtimeMs: item.entry.stat.mtimeMs,
      };
      let valid = false;
      try {
        valid = await revalidate(candidate, realRoot);
      } catch {
        valid = false;
      }
      if (!valid) {
        refused.push({
          path: item.entry.relativePath,
          reason: 'changed_before_delete',
        });
        continue;
      }
      try {
        await fs.unlink(item.entry.absolutePath);
        deleted.push({
          path: item.entry.relativePath,
          kind: item.entry.classification.kind,
          bytes: item.entry.stat.size,
          age_hours: Math.round(
            (Math.max(0, timestamp.getTime() - item.entry.stat.mtimeMs) / HOUR_MS) * 10,
          ) / 10,
        });
      } catch (error) {
        refused.push({
          path: item.entry.relativePath,
          reason: error?.code === 'ENOENT'
            ? 'changed_before_delete'
            : 'delete_failed',
        });
      }
    }
  }
  return {
    schema_version: 1,
    checked_at: timestamp.toISOString(),
    mode: apply ? 'apply' : 'dry_run',
    ok: refused.length === 0,
    root: inspection.root,
    root_exists: inspection.exists,
    policy: {
      rotated_log_retention_days: logDays,
      temporary_retention_hours: temporaryHours,
      active_undated_logs_protected: true,
      reports_and_evidence_protected: true,
    },
    scanned: inspection.entries.length,
    retained_entries: plan.filter((item) => item.decision.bucket !== 'prune').length,
    prune_candidates: prune.map((item) => ({
      path: item.entry.relativePath,
      kind: item.entry.classification.kind,
      reason: item.decision.reason,
      age_hours: Math.round((item.decision.age_ms / HOUR_MS) * 10) / 10,
      bytes: item.entry.stat.size,
    })),
    protected_entries: protectedEntries,
    refused,
    deleted,
    reclaimed_bytes: deleted.reduce((sum, item) => sum + item.bytes, 0),
  };
}
