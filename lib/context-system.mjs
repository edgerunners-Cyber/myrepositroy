import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  EVIDENCE_HOT_PATH,
  buildEvidenceHotSummary,
  diffEvidenceHotSummary,
} from './context-evidence.mjs';

export const contextBudgets = Object.freeze({
  startupBytes: 16 * 1024,
  taskBytes: 16 * 1024,
  packBytes: 32 * 1024,
});

export const contextCheckpointPath =
  'context/recovery/current.json';

export const contextCheckpointBudgets = Object.freeze({
  bytes: 12 * 1024,
});

export const contextCheckpointFields = Object.freeze([
  'schema_version',
  'task_id',
  'status',
  'objective',
  'phase',
  'latest_commit',
  'completed',
  'pending',
  'verification',
  'agent_status',
  'blockers',
  'updated_at',
  'next_action',
  'integrity_sha256',
]);

export const coreContextFiles = Object.freeze([
  'AGENTS.md',
  'context/index.md',
  'context/project.md',
  'context/current-state.md',
  'context/architecture.md',
  'context/data-sources.md',
  'context/metrics.md',
  'context/glossary.md',
]);

export const startupContextFiles = Object.freeze([
  'AGENTS.md',
  'context/index.md',
  'context/current-state.md',
]);

const requiredContextFiles = Object.freeze([
  ...coreContextFiles,
  'context/evidence-index.json',
  EVIDENCE_HOT_PATH,
]);

const secretRules = Object.freeze([
  {
    id: 'private-key',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    id: 'authorization-code',
    pattern: /\bROW_[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~-]{20,}/i,
  },
  {
    id: 'cloud-access-key',
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  },
  {
    id: 'credential-assignment',
    pattern:
      /\b(?:access_token|refresh_token|app_secret|client_secret|password)\b\s*[:=]\s*["'][^"'\s]{8,}["']/i,
  },
]);

const checkpointStringFields = Object.freeze([
  'task_id',
  'status',
  'objective',
  'phase',
  'latest_commit',
  'updated_at',
  'next_action',
]);

const checkpointArrayFields = Object.freeze([
  'completed',
  'pending',
  'verification',
  'agent_status',
  'blockers',
]);

const checkpointSecretRules = Object.freeze([
  ...secretRules,
  {
    id: 'api-key',
    pattern:
      /\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/,
  },
  {
    id: 'credential-assignment',
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|app[_-]?secret|client[_-]?secret|password|authorization)\b\s*[:=]\s*(?:["'])?[^\s"']{8,}/i,
  },
  {
    id: 'cookie-session',
    pattern:
      /\b(?:cookie|set-cookie|session(?:_id)?)\b\s*[:=]\s*(?:["'])?[^\s"']{8,}/i,
  },
  {
    id: 'jwt-token',
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    id: 'signed-url',
    pattern:
      /[?&](?:X-Amz-Signature|X-Goog-Signature|Signature|sig|token|access_token|expires)=[^&\s]+/i,
  },
  {
    id: 'email',
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  },
  {
    id: 'customer-private-data',
    pattern:
      /\b(?:buyer(?:_name)?|customer(?:_name)?|recipient(?:_name)?|full_name|shipping_address|delivery_address|address|order_note|buyer_note|seller_note|waybill_url|shipping_label_url)\b\s*[:=]\s*(?:["'])?[^\s"',]{2,}/i,
  },
  {
    id: 'phone',
    pattern:
      /(?<!\d)(?:\+[1-9]\d{0,2}(?:[\s().-]*\d{2,4}){2,4}|(?:\(\d{2,4}\)|\d{3})[\s.-]*\d{3,4}[\s.-]*\d{3,4}|\d{4}[\s.-]\d{4}|\d{8,15})(?!\d)/,
  },
]);

export function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

export function resolveInsideProject(projectRoot, relativePath) {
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
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`path escapes project root: ${relativePath}`);
  }
  return target;
}

export function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

export function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function canonicalizeCheckpointValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeCheckpointValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalizeCheckpointValue(value[key])]),
    );
  }
  return value;
}

export function canonicalCheckpointJson(value) {
  return JSON.stringify(canonicalizeCheckpointValue(value));
}

export function computeContextCheckpointIntegrity(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('checkpoint must be an object');
  }
  const payload = { ...document };
  delete payload.integrity_sha256;
  return crypto
    .createHash('sha256')
    .update(canonicalCheckpointJson(payload), 'utf8')
    .digest('hex');
}

function checkpointValuePath(parts) {
  return parts.length === 0 ? 'checkpoint' : parts.join('.');
}

function scanCheckpointSecrets(value, errors, parts = []) {
  if (typeof value === 'string') {
    for (const rule of checkpointSecretRules) {
      if (
        rule.id === 'phone'
        && parts.at(-1) === 'latest_commit'
      ) {
        continue;
      }
      if (rule.pattern.test(value)) {
        errors.push(
          `${checkpointValuePath(parts)}: forbidden ${rule.id}`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      scanCheckpointSecrets(item, errors, [...parts, String(index)]);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      scanCheckpointSecrets(item, errors, [...parts, key]);
    }
  }
}

function containsControlCharacters(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isStrictIsoTimestamp(value) {
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|([+-])(\d{2}):(\d{2}))$/,
  );
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const leapYear =
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysByMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    month < 1
    || month > 12
    || day < 1
    || day > daysByMonth[month - 1]
    || hour > 23
    || minute > 59
    || second > 59
  ) {
    return false;
  }
  if (match[7]) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }
  return true;
}

export function validateContextCheckpointSchema(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('checkpoint must be an object');
  }
  const errors = [];
  const actualFields = Object.keys(document);
  const expected = new Set(contextCheckpointFields);
  const missing = contextCheckpointFields.filter(
    (field) => !Object.hasOwn(document, field),
  );
  if (missing.length > 0) {
    errors.push(`missing fields: ${missing.join(', ')}`);
  }
  const extra = actualFields.filter((field) => !expected.has(field));
  if (extra.length > 0) {
    errors.push(`unexpected fields: ${extra.join(', ')}`);
  }
  if (document.schema_version !== 1) {
    errors.push('schema_version must equal 1');
  }
  for (const field of checkpointStringFields) {
    if (
      typeof document[field] !== 'string'
      || document[field].trim().length === 0
    ) {
      errors.push(`${field} must be a non-empty string`);
    } else if (containsControlCharacters(document[field])) {
      errors.push(`${field} must not contain control characters`);
    }
  }
  for (const field of checkpointArrayFields) {
    if (!Array.isArray(document[field])) {
      errors.push(`${field} must be an array`);
      continue;
    }
    if (
      document[field].some(
        (item) => typeof item !== 'string' || item.trim().length === 0,
      )
    ) {
      errors.push(`${field} must contain only non-empty strings`);
    } else if (
      document[field].some((item) => containsControlCharacters(item))
    ) {
      errors.push(`${field} must not contain control characters`);
    }
  }
  if (
    typeof document.latest_commit === 'string'
    && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(document.latest_commit)
  ) {
    errors.push('latest_commit must be a 40 or 64 character lowercase Git SHA');
  }
  if (typeof document.updated_at === 'string') {
    if (!isStrictIsoTimestamp(document.updated_at)) {
      errors.push('updated_at must be an ISO timestamp');
    }
  }
  if (
    typeof document.integrity_sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(document.integrity_sha256)
  ) {
    errors.push('integrity_sha256 must be a 64 character lowercase SHA-256');
  }
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }
}

export function validateContextCheckpointDocument(
  document,
  { checkIntegrity = true } = {},
) {
  validateContextCheckpointSchema(document);
  const payload = { ...document };
  delete payload.integrity_sha256;
  const secretErrors = [];
  scanCheckpointSecrets(payload, secretErrors);
  if (secretErrors.length > 0) {
    throw new Error(secretErrors.join('; '));
  }
  if (
    checkIntegrity
    && computeContextCheckpointIntegrity(document)
      !== document.integrity_sha256
  ) {
    throw new Error('integrity_sha256 does not match checkpoint content');
  }
  return document;
}

function serializeContextCheckpoint(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function validateCheckpointSize(serialized, bytes) {
  const size = Buffer.byteLength(serialized, 'utf8');
  if (size > contextCheckpointBudgets.bytes) {
    throw new Error(
      `checkpoint exceeds ${contextCheckpointBudgets.bytes} bytes: ${size}`,
    );
  }
  if (Number.isInteger(bytes) && bytes !== size) {
    throw new Error(
      `checkpoint size mismatch: expected=${size} actual=${bytes}`,
    );
  }
  return size;
}

function runProjectGit(projectRoot, args) {
  const result = spawnSync(
    'git',
    ['-C', path.resolve(projectRoot), ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (result.error) {
    throw new Error(`unable to run git: ${result.error.message}`);
  }
  return result;
}

export function readContextCheckpointGitHead(projectRoot) {
  const result = runProjectGit(
    projectRoot,
    ['rev-parse', '--verify', 'HEAD'],
  );
  const head = String(result.stdout || '').trim();
  if (result.status !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
    throw new Error('unable to resolve current Git HEAD');
  }
  return head;
}

function validateCheckpointGit(projectRoot, recordedCommit) {
  const head = readContextCheckpointGitHead(projectRoot);
  if (recordedCommit === head) {
    return { head, relation: 'current', ahead_commits: 0 };
  }
  const result = runProjectGit(
    projectRoot,
    ['merge-base', '--is-ancestor', recordedCommit, head],
  );
  if (result.status !== 0) {
    throw new Error(
      `Git conflict: recorded commit ${recordedCommit} is not an ancestor of HEAD ${head}`,
    );
  }
  const count = runProjectGit(
    projectRoot,
    ['rev-list', '--count', `${recordedCommit}..${head}`],
  );
  const ahead = Number.parseInt(String(count.stdout || '').trim(), 10);
  if (count.status !== 0 || !Number.isInteger(ahead)) {
    throw new Error('unable to count commits after checkpoint');
  }
  return { head, relation: 'ahead', ahead_commits: ahead };
}

export function writeContextCheckpoint(
  projectRoot,
  draft,
  { now = new Date(), fileSystem = fs } = {},
) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new Error('checkpoint draft must be an object');
  }
  const updatedAt = now instanceof Date ? now.toISOString() : String(now);
  const document = {
    ...draft,
    updated_at: updatedAt,
    latest_commit: readContextCheckpointGitHead(projectRoot),
  };
  validateContextCheckpointSchema({
    ...document,
    integrity_sha256: '0'.repeat(64),
  });
  delete document.integrity_sha256;
  const secretErrors = [];
  scanCheckpointSecrets(document, secretErrors);
  if (secretErrors.length > 0) {
    throw new Error(secretErrors.join('; '));
  }
  document.integrity_sha256 =
    computeContextCheckpointIntegrity(document);
  validateContextCheckpointDocument(document);
  const serialized = serializeContextCheckpoint(document);
  const bytes = validateCheckpointSize(serialized);
  const target = resolveInsideProject(
    projectRoot,
    contextCheckpointPath,
  );
  fileSystem.mkdirSync(path.dirname(target), { recursive: true });
  const temporaryPath =
    `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fileSystem.writeFileSync(temporaryPath, serialized, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fileSystem.renameSync(temporaryPath, target);
  } catch (error) {
    if (fileSystem.existsSync(temporaryPath)) {
      try {
        fileSystem.rmSync(temporaryPath, { force: true });
      } catch {
        // Preserve the original write failure.
      }
    }
    throw error;
  }
  return {
    path: contextCheckpointPath,
    bytes,
    checkpoint: document,
  };
}

export function readContextCheckpoint(projectRoot) {
  const target = resolveInsideProject(
    projectRoot,
    contextCheckpointPath,
  );
  if (!fs.existsSync(target)) {
    throw new Error(`checkpoint not found: ${contextCheckpointPath}`);
  }
  const bytes = fs.statSync(target).size;
  if (bytes > contextCheckpointBudgets.bytes) {
    throw new Error(
      `checkpoint exceeds ${contextCheckpointBudgets.bytes} bytes: ${bytes}`,
    );
  }
  let document;
  try {
    document = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    throw new Error(`checkpoint is not valid JSON: ${error.message}`);
  }
  validateContextCheckpointDocument(document);
  const serialized = serializeContextCheckpoint(document);
  validateCheckpointSize(serialized, bytes);
  const git = validateCheckpointGit(
    projectRoot,
    document.latest_commit,
  );
  return {
    path: contextCheckpointPath,
    bytes,
    checkpoint: document,
    git,
  };
}

function compactCheckpointValue(value) {
  return typeof value === 'string' && !/[\r\n]/.test(value)
    ? value
    : JSON.stringify(value);
}

export function formatContextCheckpointRecovery(recovery) {
  const document = recovery?.checkpoint ?? recovery;
  if (!document || typeof document !== 'object') {
    throw new Error('checkpoint recovery payload is required');
  }
  const lines = [
    'checkpoint: valid',
    `task_id: ${compactCheckpointValue(document.task_id)}`,
    `status: ${compactCheckpointValue(document.status)}`,
    `phase: ${compactCheckpointValue(document.phase)}`,
    `objective: ${compactCheckpointValue(document.objective)}`,
    `latest_commit: ${document.latest_commit}`,
  ];
  if (recovery?.git) {
    lines.push(
      `git: ${recovery.git.relation}; ahead=${recovery.git.ahead_commits}; head=${recovery.git.head}`,
    );
  }
  lines.push(
    `completed: ${JSON.stringify(document.completed)}`,
    `pending: ${JSON.stringify(document.pending)}`,
    `verification: ${JSON.stringify(document.verification)}`,
    `agent_status: ${JSON.stringify(document.agent_status)}`,
    `blockers: ${JSON.stringify(document.blockers)}`,
    `updated_at: ${document.updated_at}`,
    `next_action: ${compactCheckpointValue(document.next_action)}`,
  );
  return lines.join('\n');
}

export function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return {};
  }
  const result = {};
  let currentListKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    const keyValue = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (keyValue) {
      const [, key, rawValue] = keyValue;
      const value = rawValue.trim();
      if (!value) {
        result[key] = [];
        currentListKey = key;
        continue;
      }
      currentListKey = null;
      if (value.startsWith('[') && value.endsWith(']')) {
        result[key] = value
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
      } else {
        result[key] = value.replace(/^['"]|['"]$/g, '');
      }
      continue;
    }
    const listItem = line.match(/^\s+-\s+(.+?)\s*$/);
    if (listItem && currentListKey && Array.isArray(result[currentListKey])) {
      result[currentListKey].push(
        listItem[1].replace(/^['"]|['"]$/g, ''),
      );
    }
  }
  return result;
}

export function listTaskFiles(projectRoot) {
  const directory = resolveInsideProject(projectRoot, 'context/tasks');
  if (!fs.existsSync(directory)) {
    return [];
  }
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.md') &&
        !entry.name.startsWith('_'),
    )
    .map((entry) => `context/tasks/${entry.name}`)
    .sort();
}

export function getActiveTaskIds(projectRoot) {
  const active = [];
  for (const relativePath of listTaskFiles(projectRoot)) {
    const filePath = resolveInsideProject(projectRoot, relativePath);
    const metadata = parseFrontmatter(readText(filePath));
    if (metadata.status === 'active' && metadata.id) {
      active.push(metadata.id);
    }
  }
  return active;
}

const inactiveDecisionStatuses = new Set([
  'superseded',
  'retired',
  'revoked',
  'rejected',
  'expired',
  'obsolete',
]);

export function inactiveDecisionReason(metadata) {
  const status = String(metadata.status || '').trim().toLowerCase();
  if (inactiveDecisionStatuses.has(status)) {
    return `decision is not current: status=${status}`;
  }
  if (
    metadata.current_effective === false ||
    String(metadata.current_effective || '').trim().toLowerCase() === 'false'
  ) {
    return 'decision is not current: current_effective=false';
  }
  return null;
}

export function findInactiveDecisionReferences(projectRoot, referencedFiles) {
  const inactive = [];
  for (const relativePath of referencedFiles) {
    if (
      !relativePath.startsWith('context/decisions/') ||
      !relativePath.endsWith('.md')
    ) {
      continue;
    }
    const filePath = resolveInsideProject(projectRoot, relativePath);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const reason = inactiveDecisionReason(
      parseFrontmatter(readText(filePath)),
    );
    if (reason) {
      inactive.push({ relativePath, reason });
    }
  }
  return inactive;
}

export function getTaskSelection(projectRoot, taskId) {
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(taskId || '')) {
    throw new Error(`invalid task id: ${taskId}`);
  }
  const taskPath = `context/tasks/${taskId}.md`;
  const taskAbsolutePath = resolveInsideProject(projectRoot, taskPath);
  if (!fs.existsSync(taskAbsolutePath)) {
    throw new Error(`task file not found: ${taskPath}`);
  }
  const metadata = parseFrontmatter(readText(taskAbsolutePath));
  if (metadata.id !== taskId) {
    throw new Error(
      `task id mismatch: expected ${taskId}, found ${metadata.id || 'missing'}`,
    );
  }
  const referencedFiles = [
    ...(Array.isArray(metadata.decision_files)
      ? metadata.decision_files
      : []),
    ...(Array.isArray(metadata.handoff_files)
      ? metadata.handoff_files
      : []),
  ];
  const inactiveDecisions = findInactiveDecisionReferences(
    projectRoot,
    referencedFiles,
  );
  if (inactiveDecisions.length > 0) {
    throw new Error(
      inactiveDecisions
        .map((item) => `inactive decision reference: ${item.relativePath}: ${item.reason}`)
        .join('; '),
    );
  }
  return {
    taskId,
    metadata,
    taskPath,
    referencedFiles,
  };
}

function getLineNumber(text, index) {
  return text.slice(0, index).split(/\r?\n/).length;
}

function stripFencedCode(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, (block) =>
    block.replace(/[^\r\n]/g, ' '),
  );
}

function scanSecrets(relativePath, text, errors) {
  for (const rule of secretRules) {
    const match = rule.pattern.exec(text);
    if (match) {
      errors.push(
        `${relativePath}:${getLineNumber(text, match.index)}: forbidden ${rule.id}`,
      );
    }
  }
}

function scanLinks(projectRoot, relativePath, text, errors) {
  const border = `\n${stripFencedCode(text)}\n`;
  const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = linkPattern.exec(border)) !== null) {
    const rawTarget = match[1].trim().split(/\s+/)[0];
    const target = rawTarget.replace(/^<|>$/g, '').split('#')[0];
    if (
      !target ||
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      target.startsWith('/')
    ) {
      continue;
    }
    const sourceDirectory = path.posix.dirname(relativePath);
    const resolvedRelative = path.posix.normalize(
      path.posix.join(sourceDirectory, decodeURIComponent(target)),
    );
    if (
      resolvedRelative === '..' ||
      resolvedRelative.startsWith('../') ||
      path.posix.isAbsolute(resolvedRelative)
    ) {
      errors.push(`${relativePath}: link escapes project: ${rawTarget}`);
      continue;
    }
    const absoluteTarget = resolveInsideProject(
      projectRoot,
      resolvedRelative,
    );
    if (!fs.existsSync(absoluteTarget)) {
      errors.push(`${relativePath}: broken link: ${rawTarget}`);
    }
  }
}

function loadEvidenceIndex(projectRoot, errors) {
  const evidencePath = resolveInsideProject(
    projectRoot,
    'context/evidence-index.json',
  );
  let index;
  try {
    index = JSON.parse(readText(evidencePath));
  } catch (error) {
    errors.push(`context/evidence-index.json: invalid JSON: ${error.message}`);
    return { evidence: [], statuses: [], index: null };
  }
  if (!index || !Array.isArray(index.evidence)) {
    errors.push('context/evidence-index.json: evidence must be an array');
    return { evidence: [], statuses: [], index: null };
  }
  return { evidence: index.evidence, statuses: [], index };
}

function auditEvidenceHotIndex(projectRoot, evidenceIndex, errors) {
  if (!evidenceIndex) {
    return null;
  }
  const hotPath = resolveInsideProject(
    projectRoot,
    EVIDENCE_HOT_PATH,
  );
  if (!fs.existsSync(hotPath)) {
    return null;
  }
  try {
    const hotIndex = JSON.parse(readText(hotPath));
    const expected = buildEvidenceHotSummary(evidenceIndex);
    const differences = diffEvidenceHotSummary(expected, hotIndex);
    const matches = differences.length === 0;
    if (!matches) {
      errors.push(
        `${EVIDENCE_HOT_PATH}: stale or invalid (${differences.join(', ')}); run npm run context:heat`,
      );
    }
    return {
      path: EVIDENCE_HOT_PATH,
      matches,
      counts: hotIndex?.counts ?? null,
      recent_active: Array.isArray(hotIndex?.recent_active)
        ? hotIndex.recent_active.length
        : 0,
    };
  } catch (error) {
    errors.push(
      `${EVIDENCE_HOT_PATH}: invalid JSON: ${error.message}`,
    );
    return null;
  }
}

function auditEvidence(projectRoot, evidence, errors) {
  const ids = new Set();
  const statuses = [];
  for (const [index, item] of evidence.entries()) {
    const label = item?.id || `evidence[${index}]`;
    if (!item || typeof item !== 'object') {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    if (!item.id || ids.has(item.id)) {
      errors.push(`${label}: missing or duplicate id`);
    }
    ids.add(item.id);
    for (const field of ['kind', 'status', 'path', 'sha256']) {
      if (typeof item[field] !== 'string' || !item[field]) {
        errors.push(`${label}: missing ${field}`);
      }
    }
    if (!/^[a-f0-9]{64}$/i.test(item.sha256 || '')) {
      errors.push(`${label}: sha256 must contain 64 hex characters`);
    }
    if (
      item.kind === 'report' &&
      (!item.data_as_of || typeof item.data_as_of !== 'object')
    ) {
      errors.push(`${label}: report evidence requires data_as_of`);
    }
    if (
      item.kind === 'report' &&
      item.validation?.status === 'passed' &&
      (!Number.isInteger(item.validation.assertion_count) ||
        item.validation.assertion_count < 1)
    ) {
      errors.push(`${label}: passed validation requires assertion_count`);
    }
    if (
      item.kind === 'report' &&
      item.validation?.status === 'passed' &&
      !item.validation.command
    ) {
      errors.push(`${label}: passed validation requires command`);
    }
    if (item.status === 'active' && item.validation?.status === 'failed') {
      errors.push(`${label}: active evidence cannot have failed validation`);
    }
    let target;
    try {
      target = resolveInsideProject(projectRoot, item.path);
    } catch (error) {
      errors.push(`${label}: ${error.message}`);
      continue;
    }
    if (!fs.existsSync(target)) {
      errors.push(`${label}: evidence file not found: ${item.path}`);
      statuses.push({ id: item.id, status: 'missing', path: item.path });
      continue;
    }
    const actualHash = sha256File(target);
    const actualSize = fs.statSync(target).size;
    const fresh =
      actualHash.toLowerCase() === String(item.sha256).toLowerCase();
    if (!fresh && item.status === 'active') {
      errors.push(
        `${label}: stale active evidence: ${item.path} expected=${item.sha256} actual=${actualHash}`,
      );
    }
    if (
      Number.isInteger(item.size_bytes) &&
      item.size_bytes !== actualSize &&
      item.status === 'active'
    ) {
      errors.push(
        `${label}: size mismatch: ${item.path} expected=${item.size_bytes} actual=${actualSize}`,
      );
    }
    statuses.push({
      id: item.id,
      status: fresh ? 'fresh' : 'stale',
      path: item.path,
      sha256: actualHash,
      data_as_of: item.data_as_of || null,
      validation: item.validation?.status || 'unknown',
    });
  }
  return statuses;
}

function collectScannableFiles(projectRoot) {
  const files = new Set(['AGENTS.md']);
  const contextDirectory = resolveInsideProject(projectRoot, 'context');
  if (!fs.existsSync(contextDirectory)) {
    return [...files];
  }
  const pending = [contextDirectory];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, {
      withFileTypes: true,
    })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolutePath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.md') || entry.name.endsWith('.json'))
      ) {
        files.add(toPosixPath(path.relative(projectRoot, absolutePath)));
      }
    }
  }
  return [...files].sort();
}

function measureFiles(projectRoot, files) {
  let bytes = 0;
  const details = [];
  for (const relativePath of files) {
    const filePath = resolveInsideProject(projectRoot, relativePath);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const fileBytes = fs.statSync(filePath).size;
    bytes += fileBytes;
    details.push({ path: relativePath, bytes: fileBytes });
  }
  return { bytes, files: details };
}

export function contextBudgetWarning(size, limit) {
  const warningThreshold = Math.floor(limit * 0.9);
  if (size > limit || size <= warningThreshold) {
    return null;
  }
  const percent = Math.ceil((size / limit) * 100);
  return `budget near limit: ${size}/${limit} bytes (${percent}%)`;
}

export function summarizeEvidenceStatuses(evidenceStatuses) {
  if (evidenceStatuses.length === 0) {
    return ['No evidence status available.'];
  }
  const counts = { fresh: 0, stale: 0, missing: 0 };
  for (const item of evidenceStatuses) {
    if (Object.hasOwn(counts, item.status)) {
      counts[item.status] += 1;
    }
  }
  const lines = [
    `summary: fresh=${counts.fresh}; stale=${counts.stale}; missing=${counts.missing}`,
  ];
  for (const item of evidenceStatuses) {
    if (item.status === 'fresh' && item.validation === 'passed') {
      continue;
    }
    lines.push(
      `- ${item.id}: ${item.status}; validation=${item.validation}`,
    );
  }
  return lines;
}

function auditContextCheckpoint(projectRoot, errors) {
  const target = resolveInsideProject(
    projectRoot,
    contextCheckpointPath,
  );
  if (!fs.existsSync(target)) {
    return { present: false, valid: true };
  }
  try {
    const recovery = readContextCheckpoint(projectRoot);
    return {
      present: true,
      valid: true,
      path: contextCheckpointPath,
      bytes: recovery.bytes,
      task_id: recovery.checkpoint.task_id,
      status: recovery.checkpoint.status,
      updated_at: recovery.checkpoint.updated_at,
      latest_commit: recovery.checkpoint.latest_commit,
      current_head: recovery.git.head,
      git_relation: recovery.git.relation,
      ahead_commits: recovery.git.ahead_commits,
    };
  } catch (error) {
    errors.push(`${contextCheckpointPath}: ${error.message}`);
    return {
      present: true,
      valid: false,
      path: contextCheckpointPath,
      error: error.message,
    };
  }
}

export function buildContextPack({
  projectRoot,
  taskId,
  evidenceStatuses = [],
}) {
  const task = getTaskSelection(projectRoot, taskId);
  const baseFiles = [...startupContextFiles, task.taskPath];
  const referencedFiles = [...task.referencedFiles];
  const missingReferences = referencedFiles.filter(
    (relativePath) =>
      !fs.existsSync(resolveInsideProject(projectRoot, relativePath)),
  );
  const contentFiles = [...new Set([...baseFiles, ...referencedFiles])];
  const sections = [];
  sections.push('# Task Context Pack');
  sections.push(`task: ${taskId}`);
  sections.push('generated: true; do not edit');
  sections.push('');
  for (const relativePath of contentFiles) {
    const filePath = resolveInsideProject(projectRoot, relativePath);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const text = readText(filePath).replace(/\s+$/, '');
    sections.push(
      `<!-- BEGIN FILE ${relativePath} -->`,
      text,
      `<!-- END FILE ${relativePath} -->`,
      '',
    );
  }
  const checkpointTarget = resolveInsideProject(
    projectRoot,
    contextCheckpointPath,
  );
  if (fs.existsSync(checkpointTarget)) {
    const recovery = readContextCheckpoint(projectRoot);
    sections.push('<!-- BEGIN CHECKPOINT SNAPSHOT -->');
    sections.push(formatContextCheckpointRecovery(recovery));
    sections.push('<!-- END CHECKPOINT SNAPSHOT -->', '');
  }
  sections.push('<!-- BEGIN EVIDENCE SNAPSHOT -->');
  sections.push(...summarizeEvidenceStatuses(evidenceStatuses));
  sections.push('<!-- END EVIDENCE SNAPSHOT -->', '');
  return {
    task,
    content: sections.join('\n'),
    contentFiles,
    missingReferences,
  };
}

export function auditContext(projectRoot, requestedTaskId = null) {
  const errors = [];
  const warnings = [];
  const checkpoint = auditContextCheckpoint(projectRoot, errors);
  for (const relativePath of requiredContextFiles) {
    const filePath = resolveInsideProject(projectRoot, relativePath);
    if (!fs.existsSync(filePath)) {
      errors.push(`missing required file: ${relativePath}`);
    }
  }

  const scannableFiles = collectScannableFiles(projectRoot);
  for (const relativePath of scannableFiles) {
    const filePath = resolveInsideProject(projectRoot, relativePath);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const text = readText(filePath);
    scanSecrets(relativePath, text, errors);
    if (relativePath.endsWith('.md')) {
      scanLinks(projectRoot, relativePath, text, errors);
    }
  }

  const { evidence, index: evidenceIndex } = loadEvidenceIndex(
    projectRoot,
    errors,
  );
  const evidenceStatuses = auditEvidence(
    projectRoot,
    evidence,
    errors,
  );
  const evidenceHot = auditEvidenceHotIndex(
    projectRoot,
    evidenceIndex,
    errors,
  );

  const startup = measureFiles(projectRoot, startupContextFiles);
  if (startup.bytes > contextBudgets.startupBytes) {
    errors.push(
      `startup budget exceeded: ${startup.bytes} > ${contextBudgets.startupBytes}`,
    );
  } else {
    const warning = contextBudgetWarning(
      startup.bytes,
      contextBudgets.startupBytes,
    );
    if (warning) {
      warnings.push(`startup: ${warning}`);
    }
  }

  let taskIds = [];
  if (requestedTaskId) {
    taskIds = [requestedTaskId];
  } else {
    taskIds = getActiveTaskIds(projectRoot);
  }
  if (taskIds.length === 0) {
    warnings.push('no active task found');
  }

  const taskResults = [];
  for (const taskId of taskIds) {
    try {
      const selection = getTaskSelection(projectRoot, taskId);
      const attachmentFiles = [
        selection.taskPath,
        ...selection.referencedFiles,
      ];
      const attachment = measureFiles(projectRoot, attachmentFiles);
      if (attachment.bytes > contextBudgets.taskBytes) {
        errors.push(
          `${taskId}: task budget exceeded: ${attachment.bytes} > ${contextBudgets.taskBytes}`,
        );
      } else {
        const warning = contextBudgetWarning(
          attachment.bytes,
          contextBudgets.taskBytes,
        );
        if (warning) {
          warnings.push(`${taskId}: task ${warning}`);
        }
      }
      for (const relativePath of selection.referencedFiles) {
        if (
          !fs.existsSync(
            resolveInsideProject(projectRoot, relativePath),
          )
        ) {
          errors.push(
            `${taskId}: referenced file not found: ${relativePath}`,
          );
        }
      }
      const pack = buildContextPack({
        projectRoot,
        taskId,
        evidenceStatuses,
      });
      const packBytes = Buffer.byteLength(pack.content, 'utf8');
      if (packBytes > contextBudgets.packBytes) {
        errors.push(
          `${taskId}: pack budget exceeded: ${packBytes} > ${contextBudgets.packBytes}`,
        );
      } else {
        const warning = contextBudgetWarning(
          packBytes,
          contextBudgets.packBytes,
        );
        if (warning) {
          warnings.push(`${taskId}: pack ${warning}`);
        }
      }
      taskResults.push({
        taskId,
        taskBytes: attachment.bytes,
        packBytes,
        packHeadroomBytes: contextBudgets.packBytes - packBytes,
        packFiles: pack.contentFiles.length,
        missingReferences: pack.missingReferences,
      });
    } catch (error) {
      errors.push(`${taskId}: ${error.message}`);
    }
  }

  return {
    ok: errors.length === 0,
    checked_at: new Date().toISOString(),
    project_root: projectRoot,
    files_checked: scannableFiles.length,
    startup_bytes: startup.bytes,
    checkpoint,
    tasks: taskResults,
    evidence: {
      total: evidence.length,
      fresh: evidenceStatuses.filter((item) => item.status === 'fresh')
        .length,
      stale: evidenceStatuses.filter((item) => item.status === 'stale')
        .length,
      missing: evidenceStatuses.filter((item) => item.status === 'missing')
        .length,
      hot: evidenceHot,
      statuses: evidenceStatuses,
    },
    errors,
    warnings,
  };
}
