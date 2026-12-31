import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { ControlPlaneHealth } from '../lib/control-plane-health.mjs';
import { projectRoot as defaultProjectRoot } from '../lib/runtime.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const REPORT_FILE = /^multistore-daily-brief-(\d{4}-\d{2}-\d{2})\.(docx|pdf)$/u;
const SAFE_STATUS = /^[a-z][a-z0-9_.-]{1,79}$/u;
const WORKFLOW_LABELS = Object.freeze({
  auto_listing: '自动上架',
  tap_link_export: 'TAP 佣金链接',
  'listing.product.create': '创建上架草稿',
  'listing.product.submit': '提交商品',
  'listing.product.deactivate': '停用商品',
  'listing.product.delete': '删除商品',
  'listing.image.upload': '上传商品图片',
  'tap.link.generate': '生成 TAP 链接',
});

export class WorkbenchReadError extends Error {
  constructor(message, code, httpStatus = 400) {
    super(message);
    this.name = 'WorkbenchReadError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function safeIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function safeNumber(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function safeText(value, maximum = 160) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maximum) : null;
}

function safeCode(value) {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : null;
}

function safeStatus(value) {
  return typeof value === 'string' && SAFE_STATUS.test(value) ? value : null;
}

function checkedLimit(value, maximum = 200) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new WorkbenchReadError(
      `limit must be between 1 and ${maximum}`,
      'WORKBENCH_LIMIT_INVALID',
      400,
    );
  }
  return parsed;
}

function memberIdentity(member) {
  const memberId = member?.memberId ?? member?.member_id ?? null;
  const memberRole = member?.memberRole ?? member?.member_role ?? null;
  const displayName = member?.displayName ?? member?.display_name ?? null;
  const active = member?.active;
  if (
    typeof memberId !== 'string'
    || !UUID.test(memberId)
    || typeof displayName !== 'string'
    || displayName.trim().length === 0
    || !['owner', 'member'].includes(memberRole)
    || active !== true
  ) {
    throw new WorkbenchReadError(
      'Active workbench member is required',
      'WORKBENCH_MEMBER_REQUIRED',
      401,
    );
  }
  return {
    memberId: memberId.toLowerCase(),
    memberRole,
    displayName: displayName.trim().slice(0, 120),
  };
}

function assertOwner(member) {
  const identity = memberIdentity(member);
  if (identity.memberRole !== 'owner') {
    throw new WorkbenchReadError(
      'Workbench maintenance is owner-only',
      'WORKBENCH_OWNER_REQUIRED',
      403,
    );
  }
  return identity;
}

function checkedRequestId(requestId) {
  if (typeof requestId !== 'string' || !UUID.test(requestId)) {
    throw new WorkbenchReadError(
      'request id invalid',
      'WORKBENCH_REQUEST_ID_INVALID',
      400,
    );
  }
  return requestId.toLowerCase();
}

function checkedReportDate(dateText) {
  if (
    typeof dateText !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/u.test(dateText)
    || new Date(`${dateText}T00:00:00.000Z`).toISOString().slice(0, 10)
      !== dateText
  ) {
    throw new WorkbenchReadError(
      'report date invalid',
      'WORKBENCH_REPORT_NAME_INVALID',
      400,
    );
  }
  return dateText;
}

function workflowLabel(workflowCode, nodeCode) {
  if (typeof nodeCode === 'string' && WORKFLOW_LABELS[nodeCode]) {
    return WORKFLOW_LABELS[nodeCode];
  }
  if (typeof workflowCode === 'string' && WORKFLOW_LABELS[workflowCode]) {
    return WORKFLOW_LABELS[workflowCode];
  }
  return safeText(workflowCode ?? nodeCode, 120) ?? '工作流任务';
}

export function toApprovalDto(row) {
  if (!row || typeof row !== 'object') {
    throw new WorkbenchReadError(
      'approval row missing',
      'WORKBENCH_APPROVAL_INVALID',
      500,
    );
  }
  const requestId = String(row.request_id ?? '');
  return {
    requestId,
    workflowCode: safeText(row.workflow_code, 120),
    nodeCode: safeText(row.node_code, 120),
    actionLabel: workflowLabel(row.workflow_code, row.node_code),
    riskKind: safeText(row.risk_kind, 40),
    approvalPolicy: safeText(row.approval_policy, 40),
    sourceKind: safeText(row.source_kind, 40),
    shopCode: safeText(row.shop_code, 64),
    state: safeText(row.state, 40),
    planSha256: typeof row.plan_sha256 === 'string'
      ? row.plan_sha256
      : null,
    requestedBy: row.requested_by ? String(row.requested_by) : null,
    requestedByName: safeText(row.requested_by_name, 120),
    createdAt: safeIso(row.created_at),
    updatedAt: safeIso(row.updated_at),
  };
}

export function toTaskDto(row) {
  if (!row || typeof row !== 'object') {
    throw new WorkbenchReadError(
      'task row missing',
      'WORKBENCH_TASK_INVALID',
      500,
    );
  }
  const errorCode = safeCode(row.error_code);
  return {
    requestId: String(row.request_id ?? ''),
    workflowCode: safeText(row.workflow_code, 120),
    nodeCode: safeText(row.node_code, 120),
    actionLabel: workflowLabel(row.workflow_code, row.node_code),
    riskKind: safeText(row.risk_kind, 40),
    approvalPolicy: safeText(row.approval_policy, 40),
    sourceKind: safeText(row.source_kind, 40),
    shopCode: safeText(row.shop_code, 64),
    state: safeText(row.state, 40),
    planSha256: typeof row.plan_sha256 === 'string'
      ? row.plan_sha256
      : null,
    requestedBy: row.requested_by ? String(row.requested_by) : null,
    requestedByName: safeText(row.requested_by_name, 120),
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedByName: safeText(row.approved_by_name, 120),
    errorCode,
    createdAt: safeIso(row.created_at),
    updatedAt: safeIso(row.updated_at),
    finishedAt: safeIso(row.finished_at),
  };
}

export function toShopDto(row) {
  return {
    shopId: String(row.shop_id ?? ''),
    shopCode: safeText(row.shop_code, 64),
    shopName: safeText(row.shop_name, 200),
    region: safeText(row.region, 16),
    currency: safeText(row.currency, 8),
    credentialStatus: safeStatus(row.credential_status),
    runtimeProfileStatus: safeStatus(row.runtime_profile_status),
    isPrimaryShop: row.is_primary_shop === true,
    hasCollectedData: row.has_collected_data === true,
    verifiedAt: safeIso(row.verified_at),
  };
}

function toIngestionDto(row) {
  return {
    runId: row.run_id ? String(row.run_id) : null,
    region: safeText(row.region, 16),
    command: safeText(row.command, 160),
    status: safeStatus(row.status),
    shopId: safeText(row.shop_id, 30),
    startedAt: safeIso(row.started_at),
    completedAt: safeIso(row.completed_at),
    hasError: row.has_error === true,
  };
}

function toMaintenanceDto(row) {
  return {
    runId: row.maintenance_run_id
      ? String(row.maintenance_run_id)
      : null,
    triggerSource: safeText(row.trigger_source, 80),
    status: safeStatus(row.status),
    startedAt: safeIso(row.started_at),
    completedAt: safeIso(row.completed_at),
    durationMs: safeNumber(row.duration_ms),
    hasError: row.has_error === true,
  };
}

function toParquetDto(row) {
  return {
    exportId: safeText(row.export_id, 160),
    region: safeText(row.region, 16),
    generatedAt: safeIso(row.generated_at),
    verifiedAt: safeIso(row.verified_at),
    tableCount: safeNumber(row.table_count),
    rowCount: safeNumber(row.row_count),
    byteSize: safeNumber(row.byte_size),
    retiredAt: safeIso(row.retired_at),
  };
}

function backupIssueCount(value) {
  return Array.isArray(value) ? value.length : 0;
}

export function sanitizeBackupHealth(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return {
      available: false,
      ok: false,
      status: 'unavailable',
    };
  }
  const postgresql = document.checks?.postgresql ?? {};
  const objectStore = document.checks?.object_store ?? {};
  return {
    available: true,
    ok: document.ok === true,
    status: safeStatus(document.status) ?? 'unknown',
    checkedAt: safeIso(document.checked_at_utc),
    deep: document.deep === true,
    issueCount: backupIssueCount(document.issues),
    warningCount: backupIssueCount(document.warnings),
    postgresql: {
      ok: postgresql.ok === true,
      status: safeStatus(postgresql.status) ?? 'unknown',
      latestCompleteAt: safeIso(
        postgresql.latest_complete?.created_at_utc,
      ),
      ageHours: Number.isFinite(Number(postgresql.latest_complete?.age_hours))
        ? Number(postgresql.latest_complete.age_hours)
        : null,
      bytes: safeNumber(postgresql.latest_complete?.bytes),
      issueCount: backupIssueCount(postgresql.issues),
      warningCount: backupIssueCount(postgresql.warnings),
    },
    objectStore: {
      ok: objectStore.ok === true,
      status: safeStatus(objectStore.status) ?? 'unknown',
      latestCompleteAt: safeIso(
        objectStore.latest_complete?.created_at_utc,
      ),
      ageHours: Number.isFinite(Number(objectStore.latest_complete?.age_hours))
        ? Number(objectStore.latest_complete.age_hours)
        : null,
      bytes: safeNumber(objectStore.latest_complete?.archive_bytes),
      issueCount: backupIssueCount(objectStore.issues),
      warningCount: backupIssueCount(objectStore.warnings),
    },
  };
}

export function reportFileNameParts(fileName) {
  if (typeof fileName !== 'string') return null;
  const match = REPORT_FILE.exec(fileName);
  if (!match) return null;
  try {
    return {
      businessDate: checkedReportDate(match[1]),
      format: match[2],
    };
  } catch {
    return null;
  }
}

export async function listReportDocuments(
  reportsRoot,
  {
    fileSystem = fs,
    limit = 14,
  } = {},
) {
  const safeLimit = checkedLimit(limit, 60);
  const root = path.resolve(reportsRoot);
  let entries;
  try {
    entries = await fileSystem.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const grouped = new Map();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parts = reportFileNameParts(entry.name);
    if (!parts) continue;
    const filePath = path.join(root, entry.name);
    const metadata = await fileSystem.lstat(filePath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
    if (!grouped.has(parts.businessDate)) {
      grouped.set(parts.businessDate, {});
    }
    grouped.get(parts.businessDate)[parts.format] = {
      fileName: entry.name,
      format: parts.format,
      bytes: Number.isSafeInteger(metadata.size) ? metadata.size : 0,
      modifiedAt: metadata.mtime instanceof Date
        ? metadata.mtime.toISOString()
        : safeIso(metadata.mtime),
    };
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .slice(0, safeLimit)
    .map(([businessDate, files]) => ({
      businessDate,
      complete: Boolean(files.docx && files.pdf),
      updatedAt: [files.docx?.modifiedAt, files.pdf?.modifiedAt]
        .filter(Boolean)
        .sort()
        .at(-1) ?? null,
      docx: files.docx ?? null,
      pdf: files.pdf ?? null,
    }));
}

export async function resolveReportFilePath(
  reportsRoot,
  fileName,
  { fileSystem = fs } = {},
) {
  const parts = reportFileNameParts(fileName);
  if (!parts) {
    throw new WorkbenchReadError(
      'report file name is not allowed',
      'WORKBENCH_REPORT_NAME_INVALID',
      400,
    );
  }
  const root = path.resolve(reportsRoot);
  const candidate = path.resolve(root, fileName);
  if (
    path.dirname(candidate) !== root
    || path.basename(candidate) !== fileName
  ) {
    throw new WorkbenchReadError(
      'report path escaped reports directory',
      'WORKBENCH_REPORT_PATH_INVALID',
      400,
    );
  }
  let metadata;
  try {
    metadata = await fileSystem.lstat(candidate);
  } catch {
    throw new WorkbenchReadError(
      'report file not found',
      'WORKBENCH_REPORT_NOT_FOUND',
      404,
    );
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new WorkbenchReadError(
      'report file is not a regular file',
      'WORKBENCH_REPORT_NOT_FOUND',
      404,
    );
  }
  return candidate;
}

function defaultGitReader(projectRoot) {
  return (args) => {
    const result = spawnSync(
      'git',
      ['-C', projectRoot, ...args],
      {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
        shell: false,
      },
    );
    return {
      ok: !result.error && result.status === 0,
      stdout: String(result.stdout ?? '').trim(),
    };
  };
}

function gitSnapshot(reader) {
  const head = reader(['rev-parse', 'HEAD']);
  const branch = reader(['branch', '--show-current']);
  const log = reader([
    'log',
    '--max-count=5',
    '--format=%H%x1f%aI%x1f%s',
  ]);
  const commits = log.ok
    ? log.stdout.split(/\r?\n/u).filter(Boolean).map((line) => {
      const [commit, authoredAt, ...subjectParts] = line.split('\x1f');
      return {
        commit: safeText(commit, 64),
        authoredAt: safeIso(authoredAt),
        subject: safeText(subjectParts.join('\x1f'), 200),
      };
    })
    : [];
  return {
    available: head.ok,
    head: head.ok ? safeText(head.stdout, 64) : null,
    branch: branch.ok ? safeText(branch.stdout, 120) : null,
    commits,
  };
}

async function defaultBackupHealthReader(reportsRoot) {
  return JSON.parse(
    await fs.readFile(
      path.join(reportsRoot, 'backup-health-v1.json'),
      'utf8',
    ),
  );
}

export class WorkbenchReadService {
  constructor({
    pool,
    projectRoot = defaultProjectRoot,
    reportsRoot = null,
    controlPlaneHealth = null,
    gitReader = null,
    backupHealthReader = null,
    clock = () => new Date(),
    fileSystem = fs,
  }) {
    if (!pool || typeof pool.query !== 'function') {
      throw new Error('Workbench read service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.projectRoot = path.resolve(projectRoot);
    this.reportsRoot = path.resolve(
      reportsRoot ?? path.join(this.projectRoot, 'reports'),
    );
    this.controlPlaneHealth = controlPlaneHealth ?? new ControlPlaneHealth({ pool });
    this.gitReader = gitReader ?? defaultGitReader(this.projectRoot);
    this.backupHealthReader = backupHealthReader
      ?? (() => defaultBackupHealthReader(this.reportsRoot));
    this.clock = clock;
    this.fileSystem = fileSystem;
  }

  async listReports(member, { limit = 14 } = {}) {
    memberIdentity(member);
    return listReportDocuments(this.reportsRoot, {
      fileSystem: this.fileSystem,
      limit,
    });
  }

  async resolveReportFile(member, fileName) {
    memberIdentity(member);
    return resolveReportFilePath(this.reportsRoot, fileName, {
      fileSystem: this.fileSystem,
    });
  }

  async getOverview(member) {
    const identity = memberIdentity(member);
    const [shopsResult, countsResult, reports] = await Promise.all([
      this.pool.query(
        `SELECT p.shop_id, p.shop_code, p.shop_name, p.region, p.currency,
                p.credential_status, p.runtime_profile_status,
                p.is_primary_shop, p.verified_at,
                (
                  EXISTS (
                    SELECT 1 FROM mart.order_latest o
                     WHERE o.shop_id = p.shop_id
                  )
                  OR EXISTS (
                    SELECT 1 FROM core.product_snapshot ps
                     WHERE ps.shop_id = p.shop_id
                  )
                  OR EXISTS (
                    SELECT 1 FROM mart.finance_statement_transaction_latest f
                     WHERE f.shop_id = p.shop_id
                  )
                  OR EXISTS (
                    SELECT 1 FROM mart.completed_refund_latest r
                     WHERE r.shop_id = p.shop_id
                  )
                ) AS has_collected_data
           FROM workflow_platform.shop_authorization_profile p
          WHERE p.credential_status = 'authorized'
          ORDER BY p.region, p.shop_name, p.shop_code`,
      ),
      this.pool.query(
        `SELECT count(*)::int AS task_count,
                count(*) FILTER (WHERE state = 'awaiting_approval')::int
                  AS awaiting_approval,
                count(*) FILTER (WHERE state = 'queued')::int AS queued,
                count(*) FILTER (WHERE state = 'running')::int AS running,
                count(*) FILTER (WHERE state = 'succeeded')::int AS succeeded,
                count(*) FILTER (WHERE state = 'blocked')::int AS blocked,
                count(*) FILTER (WHERE state = 'outcome_unknown')::int
                  AS outcome_unknown
           FROM workflow_platform.request`,
      ),
      listReportDocuments(this.reportsRoot, {
        fileSystem: this.fileSystem,
        limit: 5,
      }),
    ]);
    const counts = countsResult.rows[0] ?? {};
    return {
      generatedAt: this.clock().toISOString(),
      member: identity,
      shops: shopsResult.rows.map(toShopDto),
      counts: {
        shopCount: shopsResult.rows.length,
        taskCount: safeNumber(counts.task_count),
        awaitingApproval: safeNumber(counts.awaiting_approval),
        queued: safeNumber(counts.queued),
        running: safeNumber(counts.running),
        succeeded: safeNumber(counts.succeeded),
        blocked: safeNumber(counts.blocked),
        outcomeUnknown: safeNumber(counts.outcome_unknown),
      },
      reports,
      latestReport: reports[0] ?? null,
    };
  }

  async listApprovals(member) {
    memberIdentity(member);
    const result = await this.pool.query(
      `SELECT request_id::text AS request_id,
              request.workflow_code, request.node_code, request.risk_kind,
              request.approval_policy, request.source_kind,
              request.shop_code, request.state, request.plan_sha256,
              request.requested_by::text AS requested_by,
              requested_member.display_name AS requested_by_name,
              request.created_at, request.updated_at
         FROM workflow_platform.request AS request
         LEFT JOIN workflow_platform.member AS requested_member
           ON requested_member.member_id = request.requested_by
        WHERE request.state = 'awaiting_approval'
        ORDER BY request.created_at, request.request_id
        LIMIT 200`,
    );
    return {
      generatedAt: this.clock().toISOString(),
      approvals: result.rows.map(toApprovalDto),
    };
  }

  async listTasks(member, { limit = 100 } = {}) {
    memberIdentity(member);
    const safeLimit = checkedLimit(limit, 200);
    const result = await this.pool.query(
      `SELECT request.request_id::text AS request_id,
              request.workflow_code, request.node_code,
              request.risk_kind, request.approval_policy,
              request.source_kind, request.shop_code, request.state,
              request.plan_sha256,
              request.requested_by::text AS requested_by,
              requested_member.display_name AS requested_by_name,
              request.approved_by::text AS approved_by,
              approved_member.display_name AS approved_by_name,
              request.error_code, request.created_at, request.updated_at,
              request.finished_at
         FROM workflow_platform.request AS request
         LEFT JOIN workflow_platform.member AS requested_member
           ON requested_member.member_id = request.requested_by
         LEFT JOIN workflow_platform.member AS approved_member
           ON approved_member.member_id = request.approved_by
        ORDER BY request.created_at DESC, request.request_id DESC
        LIMIT $1`,
      [safeLimit],
    );
    return {
      generatedAt: this.clock().toISOString(),
      tasks: result.rows.map(toTaskDto),
    };
  }

  async getTask(member, requestId) {
    memberIdentity(member);
    const id = checkedRequestId(requestId);
    const result = await this.pool.query(
      `SELECT request.request_id::text AS request_id,
              request.workflow_code, request.node_code,
              request.risk_kind, request.approval_policy,
              request.source_kind, request.shop_code, request.state,
              request.plan_sha256,
              request.requested_by::text AS requested_by,
              requested_member.display_name AS requested_by_name,
              request.approved_by::text AS approved_by,
              approved_member.display_name AS approved_by_name,
              request.error_code, request.created_at, request.updated_at,
              request.finished_at
         FROM workflow_platform.request AS request
         LEFT JOIN workflow_platform.member AS requested_member
           ON requested_member.member_id = request.requested_by
         LEFT JOIN workflow_platform.member AS approved_member
           ON approved_member.member_id = request.approved_by
        WHERE request.request_id = $1
        LIMIT 1`,
      [id],
    );
    return result.rows[0] ? toTaskDto(result.rows[0]) : null;
  }

  async approveRequest({ member, requestId, workflowService }) {
    const identity = memberIdentity(member);
    const id = checkedRequestId(requestId);
    if (
      !workflowService
      || typeof workflowService.approveAndQueue !== 'function'
    ) {
      throw new Error('Workflow request service is required for approval');
    }
    return workflowService.approveAndQueue({
      requestId: id,
      approverId: identity.memberId,
    });
  }

  async adminMaintenanceSnapshot(member) {
    assertOwner(member);
    const [
      migrationCountResult,
      migrationsResult,
      ingestionResult,
      maintenanceResult,
      parquetResult,
    ] = await Promise.all([
      this.pool.query(
        `SELECT count(*)::int AS migration_count
           FROM meta.schema_migration`,
      ),
      this.pool.query(
        `SELECT version, description, applied_at
           FROM meta.schema_migration
          ORDER BY applied_at DESC, version DESC
          LIMIT 8`,
      ),
      this.pool.query(
        `SELECT run_id::text AS run_id, region, command, status,
                metadata->>'shopId' AS shop_id,
                started_at, completed_at,
                error_message IS NOT NULL AS has_error
           FROM meta.ingestion_run
          ORDER BY started_at DESC, run_id DESC
          LIMIT 15`,
      ),
      this.pool.query(
        `SELECT maintenance_run_id::text AS maintenance_run_id,
                trigger_source, status, started_at, completed_at,
                duration_ms, error_message IS NOT NULL AS has_error
           FROM ops.maintenance_run
          ORDER BY started_at DESC, maintenance_run_id DESC
          LIMIT 10`,
      ),
      this.pool.query(
        `SELECT export_id, region, generated_at, verified_at,
                table_count, row_count, byte_size, retired_at
           FROM ops.parquet_export_registration
          ORDER BY generated_at DESC, export_id DESC
          LIMIT 5`,
      ),
    ]);

    let health;
    try {
      health = await this.controlPlaneHealth.snapshot();
    } catch {
      health = {
        available: false,
        errorCode: 'HEALTH_SNAPSHOT_UNAVAILABLE',
      };
    }
    let backup;
    try {
      backup = await this.backupHealthReader();
    } catch {
      backup = {
        available: false,
        ok: false,
        status: 'unavailable',
      };
    }
    return {
      generatedAt: this.clock().toISOString(),
      git: gitSnapshot(this.gitReader),
      migrations: {
        count: safeNumber(migrationCountResult.rows[0]?.migration_count),
        recent: migrationsResult.rows.map((row) => ({
          version: safeText(row.version, 180),
          description: safeText(row.description, 240),
          appliedAt: safeIso(row.applied_at),
        })),
      },
      controlPlane: health,
      collections: ingestionResult.rows.map(toIngestionDto),
      maintenance: maintenanceResult.rows.map(toMaintenanceDto),
      parquet: parquetResult.rows.map(toParquetDto),
      backup: sanitizeBackupHealth(backup),
      reports: await listReportDocuments(this.reportsRoot, {
        fileSystem: this.fileSystem,
        limit: 5,
      }),
      actions: {
        updateTrigger: 'control-machine-only',
        arbitraryShell: false,
      },
    };
  }
}
