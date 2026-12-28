import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { sha256Bytes, sha256Json } from '../lib/domain-crypto.mjs';

const REQUIRED_FIELDS = Object.freeze([
  'id',
  'title',
  'verified_at',
  'review_by',
  'status',
]);
const KNOWLEDGE_SUBDIRECTORIES = Object.freeze([
  'official',
  'local',
  'playbooks',
]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KNOWLEDGE_ID = /^KB-[A-Z]+-\d{3}$/;
const REVIEW_REASON = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const OFFICIAL_TOOL = /^[a-z][a-z0-9_.-]{2,119}$/;
const ACTIVE_STATUSES = Object.freeze([
  'active',
  'verified',
  'active-with-conflict',
]);

function checkedDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === value ? value : null;
}

function dayNumber(value) {
  return Math.floor(Date.parse(`${value}T00:00:00.000Z`) / 86_400_000);
}

function valueList(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.length > 0) return value;
  return null;
}

function validHttpsUrl(value) {
  if (typeof value !== 'string' || /\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function validOfficialSource(metadata) {
  if (typeof metadata.source_type !== 'string') return false;
  const urls = metadata.source_url === undefined
    ? null
    : valueList(metadata.source_url);
  const sourceTool = metadata.source_tool === undefined
    ? null
    : valueList(metadata.source_tool);
  const sourceTools = metadata.source_tools === undefined
    ? null
    : valueList(metadata.source_tools);
  const providedToolField = metadata.source_tool !== undefined
    || metadata.source_tools !== undefined;
  const validUrls = urls !== null && urls.every(validHttpsUrl);
  const validTool = sourceTool !== null
    && sourceTool.every(
      (value) => typeof value === 'string' && OFFICIAL_TOOL.test(value),
    );
  const validTools = sourceTools !== null
    && sourceTools.every(
      (value) => typeof value === 'string' && OFFICIAL_TOOL.test(value),
    );
  if (metadata.source_url !== undefined && !validUrls) return false;
  if (
    providedToolField
    && (
      (metadata.source_tool !== undefined && !validTool)
      || (metadata.source_tools !== undefined && !validTools)
    )
  ) {
    return false;
  }
  return validUrls || validTool || validTools;
}

function frontMatter(source) {
  if (!source.startsWith('---\n') && !source.startsWith('---\r\n')) return null;
  const firstBreak = source.startsWith('---\r\n') ? 5 : 4;
  const match = /\r?\n---\r?\n/.exec(source.slice(firstBreak - 1));
  if (!match) return null;
  const end = firstBreak - 1 + match.index;
  try {
    const value = parseYaml(source.slice(firstBreak, end));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

async function collectMarkdownFiles(root) {
  const files = [];
  for (const directory of KNOWLEDGE_SUBDIRECTORIES) {
    const fullDirectory = path.join(root, directory);
    let entries;
    try {
      entries = await fs.readdir(fullDirectory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      files.push(path.join(fullDirectory, entry.name));
    }
  }
  files.sort();
  return files;
}

function invalidReason(field) {
  return `KNOWLEDGE_INVALID_${field.toUpperCase()}`;
}

export async function scanKnowledgeRegistry({
  projectRoot,
  asOf = new Date(),
} = {}) {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
    throw new Error('Knowledge registry projectRoot must be absolute');
  }
  const asOfValue = asOf instanceof Date ? asOf : new Date(asOf);
  if (!Number.isFinite(asOfValue.getTime())) {
    throw new Error('Knowledge registry asOf invalid');
  }
  const asOfDate = asOfValue.toISOString().slice(0, 10);
  const root = path.join(projectRoot, 'knowledge');
  const files = await collectMarkdownFiles(root);
  const records = [];
  const proposals = [];

  for (const file of files) {
    const relativePath = path.relative(projectRoot, file).replaceAll('\\', '/');
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('Knowledge registry file escaped project root');
    }
    const bytes = await fs.readFile(file);
    const contentSha256 = sha256Bytes(bytes);
    const source = bytes.toString('utf8');
    const metadata = frontMatter(source);
    const record = {
      path: relativePath,
      contentSha256,
      knowledgeId: typeof metadata?.id === 'string' ? metadata.id : null,
      reviewBy: checkedDate(metadata?.review_by),
      status: typeof metadata?.status === 'string' ? metadata.status : null,
    };
    records.push(record);

    if (!metadata) {
      proposals.push({
        ...record,
        reasonCode: 'KNOWLEDGE_FRONTMATTER_MISSING',
        reviewBy: null,
        evidence: {
          ruleVersion: 'knowledge-review.v1',
          asOfDate,
        },
      });
      continue;
    }

    let invalid = null;
    for (const field of REQUIRED_FIELDS) {
      if (
        metadata[field] === null
        || metadata[field] === undefined
        || metadata[field] === ''
      ) {
        invalid = invalidReason(field);
        break;
      }
    }
    if (!invalid && !KNOWLEDGE_ID.test(String(metadata.id))) {
      invalid = 'KNOWLEDGE_INVALID_ID';
    }
    if (!invalid && !checkedDate(metadata.verified_at)) {
      invalid = 'KNOWLEDGE_INVALID_VERIFIED_AT';
    }
    if (!invalid && !checkedDate(metadata.review_by)) {
      invalid = 'KNOWLEDGE_INVALID_REVIEW_BY';
    }
    if (!invalid && !ACTIVE_STATUSES.includes(metadata.status)) {
      invalid = 'KNOWLEDGE_TERMINAL_STATUS';
    }
    if (
      !invalid
      && relativePath.startsWith('knowledge/official/')
      && !validOfficialSource(metadata)
    ) {
      invalid = 'KNOWLEDGE_SOURCE_EVIDENCE_MISSING';
    }
    if (invalid) {
      proposals.push({
        ...record,
        reasonCode: invalid,
        reviewBy: record.reviewBy,
        evidence: {
          ruleVersion: 'knowledge-review.v1',
          asOfDate,
        },
      });
      continue;
    }

    const remainingDays = dayNumber(record.reviewBy) - dayNumber(asOfDate);
    if (remainingDays < 0) {
      proposals.push({
        ...record,
        reasonCode: 'KNOWLEDGE_REVIEW_OVERDUE',
        evidence: {
          ruleVersion: 'knowledge-review.v1',
          asOfDate,
          remainingDays,
        },
      });
    } else if (remainingDays <= 14) {
      proposals.push({
        ...record,
        reasonCode: 'KNOWLEDGE_REVIEW_DUE_SOON',
        evidence: {
          ruleVersion: 'knowledge-review.v1',
          asOfDate,
          remainingDays,
        },
      });
    }
  }

  const byId = new Map();
  for (const record of records) {
    if (record.knowledgeId === null) continue;
    const current = byId.get(record.knowledgeId) ?? [];
    current.push(record);
    byId.set(record.knowledgeId, current);
  }
  for (const [knowledgeId, duplicates] of byId) {
    if (duplicates.length < 2) continue;
    for (const record of duplicates) {
      proposals.push({
        ...record,
        reasonCode: 'KNOWLEDGE_ID_DUPLICATE',
        evidence: {
          ruleVersion: 'knowledge-review.v1',
          asOfDate,
          duplicateCount: duplicates.length,
        },
      });
    }
  }

  const deduped = new Map();
  for (const proposal of proposals) {
    if (!REVIEW_REASON.test(proposal.reasonCode)) {
      throw new Error('Knowledge review reason code invalid');
    }
    const key = sha256Json({
      knowledgeId: proposal.knowledgeId,
      path: proposal.path,
      contentSha256: proposal.contentSha256,
      reasonCode: proposal.reasonCode,
    });
    deduped.set(key, {
      ...proposal,
      knowledgeId: proposal.knowledgeId ?? proposal.path,
      dedupeKey: key,
    });
  }
  return {
    schemaVersion: 'knowledge-registry-scan.v1',
    asOfDate,
    discovered: records.length,
    knowledgeIds: byId.size,
    proposals: [...deduped.values()],
  };
}
