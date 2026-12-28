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
