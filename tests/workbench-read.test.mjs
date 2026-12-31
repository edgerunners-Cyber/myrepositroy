import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  WorkbenchReadError,
  WorkbenchReadService,
  listReportDocuments,
  resolveReportFilePath,
  sanitizeBackupHealth,
  toApprovalDto,
  toShopDto,
  toTaskDto,
} from '../workbench/read-service.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const MEMBER = {
  memberId: MEMBER_ID,
  displayName: 'Owner',
  memberRole: 'owner',
  active: true,
};

function dirent(name, isFile = true) {
  return {
    name,
    isFile: () => isFile,
  };
}

test('approval and task DTOs never expose payload, plan or result', () => {
  const row = {
    request_id: REQUEST_ID,
    workflow_code: 'tap_link_export',
    node_code: 'tap.link.generate',
    risk_kind: 'key_node',
    approval_policy: 'one_active_member',
    source_kind: 'excel',
    shop_code: 'SGSGLCCVLL3U',
    state: 'awaiting_approval',
    plan_sha256: 'a'.repeat(64),
    requested_by: MEMBER_ID,
    requested_by_name: 'Owner',
    approved_by: null,
    approved_by_name: null,
    error_code: null,
    created_at: '2026-12-31T08:00:00.000Z',
    updated_at: '2026-12-31T08:00:00.000Z',
    finished_at: null,
    payload: { secret: 'must-not-leak' },
    plan: { secret: 'must-not-leak' },
    result: { secret: 'must-not-leak' },
  };
  const approval = toApprovalDto(row);
  const task = toTaskDto(row);
  for (const dto of [approval, task]) {
    assert.equal(Object.hasOwn(dto, 'payload'), false);
    assert.equal(Object.hasOwn(dto, 'plan'), false);
    assert.equal(Object.hasOwn(dto, 'result'), false);
    assert.equal(dto.actionLabel, '生成 TAP 链接');
    assert.equal(dto.shopCode, 'SGSGLCCVLL3U');
  }
  assert.equal(approval.planSha256, 'a'.repeat(64));
});

test('shop DTO excludes credential references and scopes', () => {
  const dto = toShopDto({
    shop_id: '7494467531156522689',
    shop_code: 'SGSGLCCVLL3U',
    shop_name: 'Food SG',
    region: 'SG',
    currency: 'SGD',
    credential_status: 'authorized',
    runtime_profile_status: 'ready',
    is_primary_shop: false,
    verified_at: '2026-12-31T02:42:37.117Z',
    shop_cipher: 'secret-cipher',
    token_secret_name: 'secret-token-name',
    granted_scopes: ['secret-scope'],
  });
  assert.equal(dto.shopCode, 'SGSGLCCVLL3U');
  assert.equal(Object.hasOwn(dto, 'shopCipher'), false);
  assert.equal(Object.hasOwn(dto, 'tokenSecretName'), false);
  assert.equal(Object.hasOwn(dto, 'grantedScopes'), false);
});

test('report catalog groups safe DOCX and PDF siblings newest first', async () => {
  const reportsRoot = path.resolve('reports');
  const entries = [
    dirent('multistore-daily-brief-2026-12-31.docx'),
    dirent('multistore-daily-brief-2026-12-31.pdf'),
    dirent('multistore-daily-brief-2026-12-30.docx'),
    dirent('multistore-daily-brief-2026-12-29.docx', false),
    dirent('other-report.pdf'),
  ];
  const metadata = new Map([
    [
      path.join(reportsRoot, 'multistore-daily-brief-2026-12-31.docx'),
      {
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 1200,
        mtime: new Date('2026-12-31T08:00:00.000Z'),
      },
    ],
    [
      path.join(reportsRoot, 'multistore-daily-brief-2026-12-31.pdf'),
      {
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 2400,
        mtime: new Date('2026-12-31T08:01:00.000Z'),
      },
    ],
    [
      path.join(reportsRoot, 'multistore-daily-brief-2026-12-30.docx'),
      {
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 900,
        mtime: new Date('2026-12-30T08:00:00.000Z'),
      },
    ],
  ]);
  const fileSystem = {
    async readdir() {
      return entries;
    },
    async lstat(filePath) {
      return metadata.get(filePath);
    },
  };
  const reports = await listReportDocuments(reportsRoot, {
    fileSystem,
    limit: 10,
  });
  assert.equal(reports.length, 2);
  assert.equal(reports[0].businessDate, '2026-12-31');
  assert.equal(reports[0].complete, true);
  assert.equal(reports[0].docx.bytes, 1200);
  assert.equal(reports[0].pdf.bytes, 2400);
  assert.equal(reports[1].businessDate, '2026-12-30');
  assert.equal(reports[1].complete, false);
  assert.equal(reports[1].pdf, null);
});

test('report resolver only accepts exact daily brief file names', async () => {
  const reportsRoot = path.resolve('reports');
  const fileName = 'multistore-daily-brief-2026-12-31.pdf';
  const expected = path.join(reportsRoot, fileName);
  const fileSystem = {
    async lstat(filePath) {
      assert.equal(filePath, expected);
      return {
        isFile: () => true,
        isSymbolicLink: () => false,
      };
    },
  };
  assert.equal(
    await resolveReportFilePath(reportsRoot, fileName, { fileSystem }),
    expected,
  );
  await assert.rejects(
    () => resolveReportFilePath(
      reportsRoot,
      '../multistore-daily-brief-2026-12-31.pdf',
      { fileSystem },
    ),
    (error) => error instanceof WorkbenchReadError
      && error.code === 'WORKBENCH_REPORT_NAME_INVALID',
  );
});

test('overview returns filtered shop DTOs and request counts', async () => {
  const fileSystem = {
    async readdir() {
      return [];
    },
  };
  const pool = {
    async query(sql) {
      if (sql.includes('shop_authorization_profile')) {
        return {
          rows: [{
            shop_id: '7494467531156522689',
            shop_code: 'SGSGLCCVLL3U',
            shop_name: 'Food SG',
            region: 'SG',
            currency: 'SGD',
            credential_status: 'authorized',
            runtime_profile_status: 'ready',
            is_primary_shop: false,
            verified_at: '2026-12-31T02:42:37.117Z',
            shop_cipher: 'never-return-this',
          }],
        };
      }
      return {
        rows: [{
          task_count: 12,
          awaiting_approval: 2,
          queued: 3,
          running: 1,
          succeeded: 5,
          blocked: 1,
          outcome_unknown: 0,
        }],
      };
    },
  };
  const service = new WorkbenchReadService({
    pool,
    projectRoot: path.resolve('.'),
    reportsRoot: path.resolve('reports'),
    controlPlaneHealth: { snapshot: async () => ({}) },
    gitReader: () => ({ ok: false, stdout: '' }),
    backupHealthReader: async () => null,
    fileSystem,
  });
  const overview = await service.getOverview(MEMBER);
  assert.equal(overview.counts.shopCount, 1);
  assert.equal(overview.counts.awaitingApproval, 2);
  assert.equal(overview.shops[0].shopCode, 'SGSGLCCVLL3U');
  assert.equal(Object.hasOwn(overview.shops[0], 'shopCipher'), false);
});

test('maintenance snapshot is owner-only before any database query', async () => {
  const service = new WorkbenchReadService({
    pool: {
      async query() {
        throw new Error('must not query');
      },
    },
    projectRoot: path.resolve('.'),
    reportsRoot: path.resolve('reports'),
    controlPlaneHealth: { snapshot: async () => ({}) },
    gitReader: () => ({ ok: false, stdout: '' }),
    backupHealthReader: async () => null,
    fileSystem: {
      async readdir() {
        return [];
      },
    },
  });
  await assert.rejects(
    () => service.adminMaintenanceSnapshot({
      ...MEMBER,
      memberRole: 'member',
    }),
    (error) => error instanceof WorkbenchReadError
      && error.httpStatus === 403,
  );
});

test('maintenance snapshot composes safe status without raw sensitive payloads', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('AS migration_count')) {
        return { rows: [{ migration_count: 68 }] };
      }
      if (sql.includes('FROM meta.schema_migration')) {
        return {
          rows: [{
            version: 'workflow_platform_015_workbench_portal',
            description: 'Workbench portal',
            applied_at: '2026-12-31T08:00:00.000Z',
          }],
        };
      }
      if (sql.includes('FROM meta.ingestion_run')) {
        return {
          rows: [{
            run_id: '33333333-3333-4333-8333-333333333333',
            region: 'SG',
            command: 'collect/products',
            status: 'succeeded',
            shop_id: '7494467531156522689',
            started_at: '2026-12-31T08:00:00.000Z',
            completed_at: '2026-12-31T08:01:00.000Z',
            has_error: false,
            error_message: 'must-not-leak',
          }],
        };
      }
      if (sql.includes('FROM ops.maintenance_run')) {
        return {
          rows: [{
            maintenance_run_id: '44444444-4444-4444-8444-444444444444',
            trigger_source: 'scheduled-15m',
            status: 'succeeded',
            started_at: '2026-12-31T08:00:00.000Z',
            completed_at: '2026-12-31T08:00:10.000Z',
            duration_ms: 10000,
            has_error: false,
            summary: { secret: 'must-not-leak' },
          }],
        };
      }
      return {
        rows: [{
          export_id: 'current-20261231',
          region: 'SG',
          generated_at: '2026-12-31T08:00:00.000Z',
          verified_at: '2026-12-31T08:01:00.000Z',
          table_count: 43,
          row_count: 283026,
          byte_size: 113432457,
          retired_at: null,
          relative_path: 'must-not-leak',
        }],
      };
    },
  };
  const service = new WorkbenchReadService({
    pool,
    projectRoot: path.resolve('.'),
    reportsRoot: path.resolve('reports'),
    controlPlaneHealth: {
      snapshot: async () => ({
        schemaVersion: 'control-plane-health.v9',
        pendingApprovals: 2,
      }),
    },
    gitReader(args) {
      if (args[0] === 'rev-parse') {
        return { ok: true, stdout: 'abcdef1234567890' };
      }
      if (args[0] === 'branch') {
        return { ok: true, stdout: 'main' };
      }
      return {
        ok: true,
        stdout: 'abcdef1234567890\x1f2026-12-31T08:00:00.000Z\x1fDaily brief',
      };
    },
    backupHealthReader: async () => ({
      ok: true,
      status: 'healthy',
      checked_at_utc: '2026-12-31T08:00:00.000Z',
      deep: false,
      issues: [],
      warnings: [],
      checks: {
        postgresql: {
          ok: true,
          status: 'healthy',
          root: 'must-not-leak',
          issues: [],
          warnings: [],
          latest_complete: {
            created_at_utc: '2026-12-31T08:00:00.000Z',
            age_hours: 0.2,
            bytes: 1000,
          },
        },
        object_store: {
          ok: true,
          status: 'healthy',
          root: 'must-not-leak',
          issues: [],
          warnings: [],
          latest_complete: {
            created_at_utc: '2026-12-31T08:00:00.000Z',
            age_hours: 0.1,
            archive_bytes: 2000,
          },
        },
      },
    }),
    fileSystem: {
      async readdir() {
        return [];
      },
    },
    clock: () => new Date('2026-12-31T08:10:00.000Z'),
  });

  const snapshot = await service.adminMaintenanceSnapshot(MEMBER);
  assert.equal(snapshot.git.head, 'abcdef1234567890');
  assert.equal(snapshot.git.commits[0].subject, 'Daily brief');
  assert.equal(snapshot.migrations.count, 68);
  assert.equal(snapshot.controlPlane.schemaVersion, 'control-plane-health.v9');
  assert.equal(Object.hasOwn(snapshot.collections[0], 'error_message'), false);
  assert.equal(snapshot.collections[0].hasError, false);
  assert.equal(Object.hasOwn(snapshot.maintenance[0], 'summary'), false);
  assert.equal(Object.hasOwn(snapshot.parquet[0], 'relativePath'), false);
  assert.equal(snapshot.backup.ok, true);
  assert.equal(Object.hasOwn(snapshot.backup.postgresql, 'root'), false);
  assert.equal(snapshot.actions.arbitraryShell, false);
});

test('backup sanitizer drops filesystem paths and archive names', () => {
  const backup = sanitizeBackupHealth({
    ok: true,
    status: 'healthy',
    checked_at_utc: '2026-12-31T08:00:00.000Z',
    issues: [],
    warnings: [{ code: 'historical' }],
    checks: {
      postgresql: {
        ok: true,
        status: 'healthy',
        root: 'must-not-leak',
        issues: [],
        warnings: [],
        latest_complete: {
          file: 'must-not-leak',
          sha256: 'must-not-leak',
          bytes: 1000,
        },
      },
      object_store: {
        ok: true,
        status: 'healthy',
        root: 'must-not-leak',
        issues: [],
        warnings: [],
        latest_complete: {
          archive: 'must-not-leak',
          archive_bytes: 2000,
        },
      },
    },
  });
  assert.equal(backup.ok, true);
  assert.equal(backup.warningCount, 1);
  assert.equal(Object.hasOwn(backup.postgresql, 'root'), false);
  assert.equal(Object.hasOwn(backup.postgresql, 'file'), false);
  assert.equal(Object.hasOwn(backup.objectStore, 'archive'), false);
});
