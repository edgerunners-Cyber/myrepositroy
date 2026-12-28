import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EVIDENCE_INDEX_RELATIVE_PATH = 'context/evidence-index.json';
export const EVIDENCE_HOT_RELATIVE_PATH = 'context/evidence-hot.json';

const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_LIMIT = 200;

function resolveProjectFile(projectRoot, relativePath) {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`path escapes project root: ${relativePath}`);
  }
  return target;
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        result[key] = canonicalize(value[key]);
      }
    }
    return result;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function countBy(items, field) {
  const counts = {};
  for (const item of items) {
    const value = typeof item?.[field] === 'string' ? item[field] : '';
    if (!value) continue;
    counts[value] = (counts[value] || 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function evidenceIndexFingerprint(index) {
  return crypto
    .createHash('sha256')
    .update(
      canonicalJson({
        policy: index?.policy ?? null,
        evidence: Array.isArray(index?.evidence) ? index.evidence : [],
      }),
    )
    .digest('hex');
}

export function summarizeEvidenceRecord(item) {
  const id = typeof item?.id === 'string' ? item.id : '';
  return {
    id,
    kind: typeof item?.kind === 'string' ? item.kind : null,
    status: typeof item?.status === 'string' ? item.status : null,
    summary: typeof item?.summary === 'string' ? item.summary : null,
    generated_at:
      typeof item?.generated_at === 'string' ? item.generated_at : null,
    validation_status:
      typeof item?.validation?.status === 'string'
        ? item.validation.status
        : null,
    detail_query: id
      ? `node scripts/context-evidence.mjs --id=${id} --detail`
      : null,
  };
}

export function buildHotEvidenceIndex(index) {
  const evidence = Array.isArray(index?.evidence) ? index.evidence : [];
  return {
    schema_version: 1,
    layer: 'hot',
    generated_from: EVIDENCE_INDEX_RELATIVE_PATH,
    source_updated_at:
      typeof index?.updated_at === 'string' ? index.updated_at : null,
    source_hash: evidenceIndexFingerprint(index),
    policy: index?.policy ?? {},
    counts: {
      total: evidence.length,
      by_status: countBy(evidence, 'status'),
      by_kind: countBy(evidence, 'kind'),
    },
    query: {
      default: 'node scripts/context-evidence.mjs',
      by_id: 'node scripts/context-evidence.mjs --id=<evidence-id> --detail',
      filters: [
        'source',
        'kind',
        'status',
        'hash',
        'since',
        'until',
      ],
      rebuild: 'npm run context:heat',
    },
    evidence: evidence.map((item) => summarizeEvidenceRecord(item)),
  };
}

export function evidenceHotIndexMatches(index, hotIndex) {
  if (!hotIndex || hotIndex.layer !== 'hot') {
    return false;
  }
  const expected = buildHotEvidenceIndex(index);
  return canonicalJson(expected) === canonicalJson(hotIndex);
}

export function readEvidenceIndex(projectRoot) {
  const evidencePath = resolveProjectFile(
    projectRoot,
    EVIDENCE_INDEX_RELATIVE_PATH,
  );
  const index = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  if (!index || !Array.isArray(index.evidence)) {
    throw new Error(
      `${EVIDENCE_INDEX_RELATIVE_PATH}: evidence must be an array`,
    );
  }
  return index;
}

export function writeHotEvidenceIndex(projectRoot) {
  const index = readEvidenceIndex(projectRoot);
  const hot = buildHotEvidenceIndex(index);
  const targetPath = resolveProjectFile(
    projectRoot,
    EVIDENCE_HOT_RELATIVE_PATH,
  );
  const temporaryPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(
    temporaryPath,
    `${JSON.stringify(hot, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );
  fs.renameSync(temporaryPath, targetPath);
  return hot;
}

function parseTimeBoundary(value, field, endOfDay = false) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const text = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
    : text;
  const milliseconds = Date.parse(normalized);
  if (!Number.isFinite(milliseconds)) {
    throw new Error(`invalid ${field} time: ${text}`);
  }
  return { text, milliseconds };
}

function evidenceTimeMilliseconds(item) {
  const value =
    item?.generated_at ??
    item?.validation?.verified_at ??
    item?.validation?.verifiedAt ??
    null;
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function normalizeLimit(value) {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_QUERY_LIMIT;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_QUERY_LIMIT) {
    throw new Error(`limit must be between 1 and ${MAX_QUERY_LIMIT}`);
  }
  return parsed;
}

function normalizeHash(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const hash = String(value).trim().toLowerCase();
  if (!/^[a-f0-9]{4,64}$/.test(hash)) {
    throw new Error('hash must be a 4-64 character SHA-256 prefix');
  }
  return hash;
}

function sourceMatches(item, source) {
  if (!source) return true;
  const needle = source.toLowerCase();
  const candidates = [item?.source, item?.kind, item?.path];
  return candidates.some(
    (candidate) =>
      typeof candidate === 'string' &&
      candidate.toLowerCase().includes(needle),
  );
}

function matchesQuery(item, filters) {
  if (filters.id && item?.id !== filters.id) {
    return false;
  }
  if (!sourceMatches(item, filters.source)) {
    return false;
  }
  if (
    filters.kind &&
    String(item?.kind || '').toLowerCase() !== filters.kind.toLowerCase()
  ) {
    return false;
  }
  if (
    filters.status &&
    String(item?.status || '').toLowerCase() !== filters.status.toLowerCase()
  ) {
    return false;
  }
  if (
    filters.hash &&
    !String(item?.sha256 || '').toLowerCase().startsWith(filters.hash)
  ) {
    return false;
  }
  if (filters.since || filters.until) {
    const timestamp = evidenceTimeMilliseconds(item);
    if (timestamp === null) {
      return false;
    }
    if (filters.since && timestamp < filters.since.milliseconds) {
      return false;
    }
    if (filters.until && timestamp > filters.until.milliseconds) {
      return false;
    }
  }
  return true;
}

export function queryEvidenceIndex(index, options = {}) {
  const evidence = Array.isArray(index?.evidence) ? index.evidence : [];
  const filters = {
    id:
      options.id === undefined || options.id === null || options.id === ''
        ? null
        : String(options.id),
    source:
      options.source === undefined ||
      options.source === null ||
      options.source === ''
        ? null
        : String(options.source).trim(),
    kind:
      options.kind === undefined || options.kind === null || options.kind === ''
        ? null
        : String(options.kind).trim(),
    status:
      options.status === undefined ||
      options.status === null ||
      options.status === ''
        ? null
        : String(options.status).trim(),
    hash: normalizeHash(options.hash),
    since: parseTimeBoundary(options.since, 'since', false),
    until: parseTimeBoundary(options.until, 'until', true),
  };
  const limit = normalizeLimit(options.limit);
  const detail = options.detail === true || options.detail === 'true';
  const matched = evidence.filter((item) => matchesQuery(item, filters));
  const limited = matched.slice(0, limit);
  return {
    schema_version: 1,
    mode: detail ? 'detail' : 'summary',
    index: EVIDENCE_INDEX_RELATIVE_PATH,
    time_field: 'generated_at',
    available: evidence.length,
    matched: matched.length,
    returned: limited.length,
    truncated: matched.length > limited.length,
    filters: {
      id: filters.id,
      source: filters.source,
      kind: filters.kind,
      status: filters.status,
      hash: filters.hash,
      since: filters.since?.text ?? null,
      until: filters.until?.text ?? null,
    },
    items: limited.map((item) =>
      detail ? item : summarizeEvidenceRecord(item),
    ),
  };
}

export function queryProjectEvidence(projectRoot, options = {}) {
  return queryEvidenceIndex(readEvidenceIndex(projectRoot), options);
}
