import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EVIDENCE_INDEX_PATH = 'context/evidence-index.json';
export const EVIDENCE_HOT_PATH = 'context/evidence-hot.json';

export const evidenceQueryCommands = Object.freeze({
  by_id: 'npm run context:evidence -- --id=<evidence-id>',
  detail: 'npm run context:evidence -- --id=<evidence-id> --detail',
  filters:
    'npm run context:evidence -- --source=<path-or-prefix> --status=<status> --kind=<kind> --from=<iso> --to=<iso> --hash=<sha256>',
  content:
    'npm run context:evidence -- --id=<evidence-id> --content',
});

const DEFAULT_QUERY_LIMIT = 20;
const MAX_QUERY_LIMIT = 100;
const DEFAULT_CONTENT_BYTES = 64 * 1024;
const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
const RECENT_ACTIVE_LIMIT = 8;

function resolveInsideProject(projectRoot, relativePath) {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`path must be project-relative: ${relativePath}`);
  }
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path escapes project root: ${relativePath}`);
  }
  return target;
}

function sortedObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
}

function countValues(records, key) {
  const counts = {};
  for (const record of records) {
    const value = String(record[key] ?? 'unknown');
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return sortedObject(counts);
}

function compareIds(left, right) {
  const leftId = String(left?.id ?? '');
  const rightId = String(right?.id ?? '');
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function evidenceTime(item) {
  const candidates = [
    item?.generated_at,
    item?.validation?.verified_at,
    item?.updated_at,
  ];
  for (const candidate of candidates) {
    const timestamp = parseTimestamp(candidate);
    if (timestamp !== null) {
      return { value: candidate, timestamp };
    }
  }
  return { value: null, timestamp: null };
}

function summaryRecord(item) {
  return {
    id: item?.id ?? null,
    kind: item?.kind ?? null,
    status: item?.status ?? null,
    path: item?.path ?? null,
    sha256: item?.sha256 ?? null,
    generated_at: item?.generated_at ?? null,
    verified_at: item?.validation?.verified_at ?? null,
    validation_status: item?.validation?.status ?? 'unknown',
    summary: item?.summary ?? null,
  };
}

function recentRecord(item) {
  return {
    id: item?.id ?? null,
    kind: item?.kind ?? null,
    status: item?.status ?? null,
    path: item?.path ?? null,
    generated_at: item?.generated_at ?? null,
    validation_status: item?.validation?.status ?? 'unknown',
    summary: item?.summary ?? null,
  };
}

function sortByRecency(left, right) {
  const leftTime = evidenceTime(left).timestamp ?? -1;
  const rightTime = evidenceTime(right).timestamp ?? -1;
  if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  return compareIds(left, right);
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      )
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${stableStringify(item)}`,
      );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function optionalText(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  return text || null;
}

function integerInRange(value, fallback, minimum, maximum, label) {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(
      `${label} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
}

function normalizedDate(value, label, endOfDay = false) {
  const text = optionalText(value);
  if (!text) {
    return null;
  }
  const parsedText =
    endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(text)
      ? `${text}T23:59:59.999Z`
      : text;
  const timestamp = parseTimestamp(parsedText);
  if (timestamp === null) {
    throw new Error(`${label} must be an ISO date or timestamp: ${text}`);
  }
  return { text, timestamp };
}

export function buildEvidenceHotSummary(index) {
  const evidence = Array.isArray(index?.evidence) ? index.evidence : [];
  const sortedEvidence = [...evidence].sort(compareIds);
  const active = sortedEvidence.filter((item) => item?.status === 'active');
  const superseded = sortedEvidence.filter(
    (item) => item?.status === 'superseded',
  );
  const other = sortedEvidence.filter(
    (item) => item?.status !== 'active' && item?.status !== 'superseded',
  );
  return {
    schema_version: 1,
    source_index: EVIDENCE_INDEX_PATH,
    index_updated_at: index?.updated_at ?? null,
    policy: sortedObject(index?.policy),
    counts: {
      total: evidence.length,
      by_status: countValues(evidence, 'status'),
      by_kind: countValues(evidence, 'kind'),
    },
    ids: {
      active: active.map((item) => item.id),
      superseded: superseded.map((item) => item.id),
      other: other.map((item) => item.id),
    },
    recent_active: [...active]
      .sort(sortByRecency)
      .slice(0, RECENT_ACTIVE_LIMIT)
      .map(recentRecord),
    query: evidenceQueryCommands,
  };
}

export function diffEvidenceHotSummary(expected, actual) {
  const keys = new Set([
    ...Object.keys(expected ?? {}),
    ...Object.keys(actual ?? {}),
  ]);
  return [...keys]
    .filter(
      (key) =>
        stableStringify(expected?.[key]) !==
        stableStringify(actual?.[key]),
    )
    .sort();
}

export function readEvidenceIndex(projectRoot) {
  const indexTarget = resolveInsideProject(
    projectRoot,
    EVIDENCE_INDEX_PATH,
  );
  const index = JSON.parse(fs.readFileSync(indexTarget, 'utf8'));
  if (!index || !Array.isArray(index.evidence)) {
    throw new Error(`${EVIDENCE_INDEX_PATH}: evidence must be an array`);
  }
  return index;
}

export function readEvidenceHotSummary(projectRoot) {
  const hotTarget = resolveInsideProject(projectRoot, EVIDENCE_HOT_PATH);
  const hot = JSON.parse(fs.readFileSync(hotTarget, 'utf8'));
  if (!hot || typeof hot !== 'object' || Array.isArray(hot)) {
    throw new Error(`${EVIDENCE_HOT_PATH}: summary must be an object`);
  }
  return hot;
}

export function writeEvidenceHotSummaryToFile(targetPath, index) {
  const summary = buildEvidenceHotSummary(index);
  const resolvedTarget = path.resolve(targetPath);
  const directory = path.dirname(resolvedTarget);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = `${resolvedTarget}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(
      temporaryPath,
      `${JSON.stringify(summary, null, 2)}\n`,
      {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      },
    );
    fs.renameSync(temporaryPath, resolvedTarget);
  } catch (error) {
    if (fs.existsSync(temporaryPath)) {
      fs.rmSync(temporaryPath, { force: true });
    }
    throw error;
  }
  return {
    path: resolvedTarget,
    bytes: fs.statSync(resolvedTarget).size,
    summary,
  };
}

export function writeEvidenceHotSummary(projectRoot, index = null) {
  const hotTarget = resolveInsideProject(projectRoot, EVIDENCE_HOT_PATH);
  return writeEvidenceHotSummaryToFile(
    hotTarget,
    index ?? readEvidenceIndex(projectRoot),
  );
}

export function queryEvidenceIndex(projectRoot, options = {}) {
  const index = readEvidenceIndex(projectRoot);
  const id = optionalText(options.id);
  const source = optionalText(options.source);
  const status = optionalText(options.status);
  const kind = optionalText(options.kind);
  const hash = optionalText(options.hash);
  const from = normalizedDate(options.from ?? options.since, 'from');
  const to = normalizedDate(
    options.to ?? options.until,
    'to',
    true,
  );
  const normalizedHash = hash?.toLowerCase() ?? null;
  if (normalizedHash && !/^[a-f0-9]{4,64}$/.test(normalizedHash)) {
    throw new Error('hash must be a 4-64 character SHA-256 prefix');
  }
  if (from && to && from.timestamp > to.timestamp) {
    throw new Error('from must not be later than to');
  }
  const detail = options.detail === true;
  const includeContent = options.content === true;
  if (includeContent && !id) {
    throw new Error('content query requires --id=<evidence-id>');
  }
  const limit = integerInRange(
    options.limit,
    DEFAULT_QUERY_LIMIT,
    1,
    MAX_QUERY_LIMIT,
    'limit',
  );

  const matches = index.evidence
    .filter((item) => {
      if (
        id &&
        String(item?.id ?? '').toLowerCase() !== id.toLowerCase()
      ) {
        return false;
      }
      if (
        source &&
        ![item?.source, item?.path].some((value) =>
          String(value ?? '').toLowerCase().includes(source.toLowerCase()),
        )
      ) {
        return false;
      }
      if (
        status &&
        String(item?.status ?? '').toLowerCase() !== status.toLowerCase()
      ) {
        return false;
      }
      if (
        kind &&
        String(item?.kind ?? '').toLowerCase() !== kind.toLowerCase()
      ) {
        return false;
      }
      if (
        normalizedHash &&
        !String(item?.sha256 ?? '')
          .toLowerCase()
          .startsWith(normalizedHash)
      ) {
        return false;
      }
      const timestamp = evidenceTime(item).timestamp;
      if (from && (timestamp === null || timestamp < from.timestamp)) {
        return false;
      }
      if (to && (timestamp === null || timestamp > to.timestamp)) {
        return false;
      }
      return true;
    })
    .sort(sortByRecency);

  if (includeContent && matches.length !== 1) {
    throw new Error(
      `content query requires exactly one matched evidence item; matched=${matches.length}`,
    );
  }
  const selected = matches.slice(0, limit);
  const evidence = selected.map((item) => {
    if (!detail && !includeContent) {
      return summaryRecord(item);
    }
    return { ...item };
  });

  if (includeContent) {
    const [item] = matches;
    const evidenceTarget = resolveInsideProject(projectRoot, item.path);
    const contentBuffer = fs.readFileSync(evidenceTarget);
    const maxBytes = integerInRange(
      options.maxBytes,
      DEFAULT_CONTENT_BYTES,
      1,
      MAX_CONTENT_BYTES,
      'maxBytes',
    );
    const contentTruncated = contentBuffer.length > maxBytes;
    const actualSha256 = crypto
      .createHash('sha256')
      .update(contentBuffer)
      .digest('hex');
    evidence[0].file = {
      exists: true,
      size_bytes: contentBuffer.length,
      sha256: actualSha256,
      hash_matches_index:
        actualSha256.toLowerCase() ===
        String(item.sha256 ?? '').toLowerCase(),
      content_bytes_returned: Math.min(contentBuffer.length, maxBytes),
      content_truncated: contentTruncated,
    };
    evidence[0].content = contentBuffer
      .subarray(0, Math.min(contentBuffer.length, maxBytes))
      .toString('utf8');
  }

  return {
    schema_version: 1,
    source_index: EVIDENCE_INDEX_PATH,
    index_updated_at: index.updated_at ?? null,
    filters: {
      id,
      source,
      status,
      kind,
      hash: normalizedHash,
      from: from?.text ?? null,
      to: to?.text ?? null,
      detail,
      content: includeContent,
      limit,
    },
    total_matched: matches.length,
    returned: evidence.length,
    result_truncated: matches.length > evidence.length,
    evidence,
  };
}

export function queryProjectEvidence(projectRoot, options = {}) {
  return queryEvidenceIndex(projectRoot, options);
}
