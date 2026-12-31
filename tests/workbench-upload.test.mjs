import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  WorkbenchUploadService,
  WorkbenchUploadValidationError,
  inspectZipEntries,
  normalizeTapRows,
  parseCsv,
} from '../workbench/upload-service.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BATCH_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR_ID = '22222222-2222-4222-8222-222222222222';
const SHOP_CODE = 'CNSGCBCPLLCV';

function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data ?? '');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, eocd]);
}

class FakePool {
  constructor() {
    this.queries = [];
  }

  async query(sql, parameters = []) {
    this.queries.push({ sql, parameters });
    if (sql.includes('shop_authorization_profile')) {
      return {
        rows: [{ shop_code: SHOP_CODE }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 1 };
  }
}

function fakeEncryptedStore() {
  const saved = [];
  return {
    saved,
    async save(_pool, input) {
      saved.push(input);
      return {
        payloadId: `payload-${saved.length}`,
        payloadSha256: 'a'.repeat(64),
        size: input.bytes.length,
      };
    },
  };
}

function fakeWorkflowRequests() {
  const created = [];
  const submitted = [];
  let next = 1;
  return {
    created,
    submitted,
    async createRequest(input) {
      created.push(input);
      const requestId = `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
      next += 1;
      return {
        requestId,
        duplicate: false,
        state: 'draft',
        externalWrites: 0,
      };
    },
    async submitRequest(input) {
      submitted.push(input);
      return {
        requestId: input.requestId,
        state: 'queued',
        approvalRequired: false,
        externalWrites: 0,
      };
    },
  };
}

function workflowHarness(observedInputs) {
  const runWorkflow = async (_command, { sourceFile }) => {
    const document = JSON.parse(await fs.readFile(sourceFile, 'utf8'));
    observedInputs.push(document);
    return {
      workflowCode: 'tap_link_export',
      runId: 'run-tap-upload-test',
      inputSha256: 'a'.repeat(64),
      resultSha256: 'b'.repeat(64),
      ruleVersion: 'legacy-tap-links-20261218',
      resultDocument: {
        rows: document.products.map((row) => ({
          recordId: row.record_id,
          shopCode: row.shop_code,
          productId: row.product_id,
        })),
      },
    };
  };
  const prepareRequests = ({
    workflowRun,
    resultDocument,
    authorizedShopCodes,
  }) => {
    const requests = [];
    const blocked = [];
    for (const row of resultDocument.rows) {
      if (!authorizedShopCodes.has(row.shopCode)) {
        blocked.push({
          record_id: row.recordId,
          shop_code: row.shopCode,
          product_id: row.productId,
          reason: 'shop_not_authorized',
        });
        continue;
      }
      requests.push({
        request: {
          workflow_code: 'tap_link_export',
          shop_code: row.shopCode,
          source: { source_ref: `upload:${row.recordId}` },
          payload: {
            product_id: row.productId,
            campaign_id: '123456',
            creator_commission_rate: 2000,
          },
        },
        plan: {
          sourceRowId: row.recordId,
          shopCode: row.shopCode,
          productId: row.productId,
          campaignId: '123456',
          creatorCommissionRate: 2000,
        },
      });
    }
    return {
      workflowCode: 'tap_link_export',
      runId: workflowRun.runId,
      requestCount: requests.length,
      blockedCount: blocked.length,
      requests,
      blocked,
    };
  };
  return { runWorkflow, prepareRequests };
}

async function serviceFixture(t, observedInputs = []) {
  const pool = new FakePool();
  const encryptedStore = fakeEncryptedStore();
  const workflowRequests = fakeWorkflowRequests();
  const { runWorkflow, prepareRequests } = workflowHarness(observedInputs);
  const temporaryRoot = await fs.mkdtemp(
    path.join(projectRoot, 'tmp', 'workbench-upload-test-'),
  );
  t.after(async () => {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  });
  const service = new WorkbenchUploadService({
    pool,
    encryptedStore,
    workflowRequests,
    runWorkflow,
    prepareRequests,
    authorizedShopCodes: new Set([SHOP_CODE]),
    clock: () => new Date('2026-12-31T08:30:00.000Z'),
    id: () => BATCH_ID,
    tempRoot: temporaryRoot,
    maximumUploadBytes: 20 * 1024 * 1024,
  });
  return {
    service,
    pool,
    encryptedStore,
    workflowRequests,
    observedInputs,
  };
}

test('CSV parser handles quoted commas, escaped quotes and CRLF', () => {
  assert.deepEqual(
    parseCsv('Shop Code,Product ID\r\n"CN, SG","12""34"\r\n'),
    [
      ['Shop Code', 'Product ID'],
      ['CN, SG', '12"34'],
    ],
  );
  assert.throws(
    () => parseCsv('a,b\n"unclosed,1'),
    /unclosed quoted field/u,
  );
});

test('TAP row normalization blocks invalid and duplicate rows without guessing', () => {
  const normalized = normalizeTapRows({
    batchId: BATCH_ID,
    fields: { rate: '2000' },
    rawRows: [
      {
        rowNumber: 2,
        shopCode: SHOP_CODE,
        productId: '10001',
        campaignId: '123456',
      },
      {
        rowNumber: 3,
        shopCode: SHOP_CODE,
        productId: '10002',
        campaignId: '123456',
      },
      {
        rowNumber: 4,
        shopCode: 'bad store',
        productId: 'abc',
        campaignId: '123456',
      },
      {
        rowNumber: 5,
        shopCode: SHOP_CODE,
        productId: '10001',
        campaignId: '123456',
      },
    ],
  });
  assert.equal(normalized.rate, 2000);
  assert.equal(normalized.campaignId, '123456');
  assert.deepEqual(
    normalized.rows.map((row) => [row.rowNumber, row.status, row.errorCode]),
    [
      [2, 'accepted', null],
      [3, 'accepted', null],
      [4, 'blocked', 'TAP_SHOP_CODE_INVALID'],
      [5, 'blocked', 'TAP_DUPLICATE_ROW'],
    ],
  );
  assert.equal(normalized.validRows.length, 2);
});

test('TAP CSV dry-run persists encrypted source and returns row preview', async (t) => {
  const observedInputs = [];
  const fixture = await serviceFixture(t, observedInputs);
  const csv = Buffer.from([
    'Shop Code,Product ID,Campaign ID',
    `${SHOP_CODE},10001,123456`,
    `${SHOP_CODE},10002,123456`,
    `BAD STORE,not-a-pid,123456`,
    `${SHOP_CODE},10001,123456`,
    '',
  ].join('\r\n'));

  const result = await fixture.service.upload({
    actorMemberId: ACTOR_ID,
    workflowCode: 'tap_link_export',
    filename: 'tap-demand.csv',
    mimeType: 'text/csv',
    bytes: csv,
    fields: { rate: '2000' },
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'preview_ready');
  assert.equal(result.batchId, BATCH_ID);
  assert.equal(result.workflowCode, 'tap_link_export');
  assert.equal(result.externalWrites, 0);
  assert.deepEqual(result.summary.counts, {
    total: 4,
    accepted: 2,
    blocked: 2,
    queued: 0,
    awaitingApproval: 0,
    duplicate: 0,
    failed: 0,
  });
  assert.deepEqual(result.rows.map((row) => row.status), [
    'accepted',
    'accepted',
    'blocked',
    'blocked',
  ]);
  assert.equal(result.requests.length, 0);
  assert.equal(fixture.workflowRequests.created.length, 0);
  assert.equal(fixture.encryptedStore.saved.length, 2);
  assert.equal(fixture.encryptedStore.saved[0].dataset, 'workbench.upload.original');
  assert.equal(fixture.encryptedStore.saved[1].dataset, 'workbench.upload.manifest');
  assert.equal(observedInputs.length, 1);
  assert.deepEqual(
    observedInputs[0].products.map((row) => row.product_id),
    ['10001', '10002'],
  );
  const batchUpdate = fixture.pool.queries.find((query) =>
    query.sql.includes('UPDATE workbench.upload_batch'));
  assert.equal(batchUpdate.parameters[1], 'preview_ready');
  assert.equal(batchUpdate.parameters[3], null);
  assert.ok(batchUpdate.parameters[4]);
  assert.equal(batchUpdate.parameters[5], null);
});

test('preview batch finish keeps updated_at populated when completed_at is null', async () => {
  const pool = new FakePool();
  const service = new WorkbenchUploadService({
    pool,
    encryptedStore: fakeEncryptedStore(),
    workflowRequests: fakeWorkflowRequests(),
  });
  await service.finishBatch({
    batchId: BATCH_ID,
    status: 'preview_ready',
    summary: { counts: { accepted: 1 } },
    errorCode: null,
    updatedAt: '2026-12-31T08:00:00.000Z',
    completedAt: null,
  });
  const update = pool.queries.find((query) =>
    query.sql.includes('UPDATE workbench.upload_batch'));
  assert.ok(update);
  assert.equal(update.parameters[4], '2026-12-31T08:00:00.000Z');
  assert.equal(update.parameters[5], null);
});

test('identical upload bytes get batch-unique encrypted storage envelopes', async () => {
  const pool = new FakePool();
  const encryptedStore = fakeEncryptedStore();
  const service = new WorkbenchUploadService({
    pool,
    encryptedStore,
    workflowRequests: fakeWorkflowRequests(),
    storageChunkBytes: 1024,
  });
  const bytes = Buffer.from('Shop Code,Product ID\nSGSGLCCVLL3U,123456\n');
  await service.storeOriginal({
    actorMemberId: ACTOR_ID,
    batchId: BATCH_ID,
    filename: 'same.csv',
    mimeType: 'text/csv',
    bytes,
    fetchedAt: '2026-12-31T08:00:00.000Z',
  });
  await service.storeOriginal({
    actorMemberId: ACTOR_ID,
    batchId: '33333333-3333-4333-8333-333333333333',
    filename: 'same.csv',
    mimeType: 'text/csv',
    bytes,
    fetchedAt: '2026-12-31T08:00:01.000Z',
  });
  const chunks = encryptedStore.saved.filter(
    (item) => item.dataset === 'workbench.upload.original',
  );
  assert.equal(chunks.length, 2);
  assert.notDeepEqual(chunks[0].bytes, chunks[1].bytes);
  assert.ok(chunks[0].bytes.includes(bytes));
  assert.ok(chunks[1].bytes.includes(bytes));
});

test('TAP execute creates and submits standard workflow requests', async (t) => {
  const fixture = await serviceFixture(t);
  const csv = Buffer.from([
    'Shop Code,Product ID',
    `${SHOP_CODE},20001`,
    `${SHOP_CODE},20002`,
    '',
  ].join('\n'));
  const result = await fixture.service.upload({
    actorMemberId: ACTOR_ID,
    workflowCode: 'tap_link_export',
    filename: 'tap-demand.csv',
    mimeType: 'text/csv',
    bytes: csv,
    fields: { rate: '2500', campaignId: '987654' },
    dryRun: false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'queued');
  assert.equal(result.requests.length, 2);
  assert.deepEqual(result.requests.map((item) => item.state), [
    'queued',
    'queued',
  ]);
  assert.equal(fixture.workflowRequests.created.length, 2);
  assert.equal(fixture.workflowRequests.submitted.length, 2);
  assert.ok(fixture.workflowRequests.created.every((item) =>
    item.actorId === ACTOR_ID));
  assert.ok(result.rows.every((row) => row.status === 'queued'));
  assert.equal(result.externalWrites, 0);
  const batchUpdate = fixture.pool.queries.find((query) =>
    query.sql.includes('UPDATE workbench.upload_batch'));
  assert.equal(batchUpdate.parameters[1], 'queued');
});

test('ZIP inspection rejects traversal and listing package valid shape stays blocked', async (t) => {
  assert.throws(
    () => inspectZipEntries(storedZip([
      { name: '../escape.xlsx' },
    ])),
    (error) =>
      error instanceof WorkbenchUploadValidationError
      && error.code === 'WORKBENCH_ZIP_PATH_UNSAFE',
  );

  const fixture = await serviceFixture(t);
  const archive = storedZip([
    { name: 'request.xlsx', data: Buffer.from('synthetic') },
    { name: 'images/main.png', data: Buffer.from('synthetic-image') },
    { name: 'copy-manifest.json', data: Buffer.from('{}') },
  ]);
  const result = await fixture.service.upload({
    actorMemberId: ACTOR_ID,
    workflowCode: 'auto_listing',
    filename: 'listing-package.zip',
    mimeType: 'application/zip',
    bytes: archive,
    fields: {},
    dryRun: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'LISTING_PACKAGE_INTAKE_NOT_ENABLED');
  assert.equal(result.summary.listingPackage.workbookCount, 1);
  assert.equal(result.externalWrites, 0);
});

test('upload size limit rejects before any persistence', async (t) => {
  const fixture = await serviceFixture(t);
  const service = new WorkbenchUploadService({
    pool: fixture.pool,
    encryptedStore: fixture.encryptedStore,
    workflowRequests: fixture.workflowRequests,
    runWorkflow: async () => {
      throw new Error('must not run');
    },
    prepareRequests: () => {
      throw new Error('must not run');
    },
    authorizedShopCodes: new Set([SHOP_CODE]),
    id: () => BATCH_ID,
    maximumUploadBytes: 64,
  });
  await assert.rejects(
    () => service.upload({
      actorMemberId: ACTOR_ID,
      workflowCode: 'tap_link_export',
      filename: 'too-large.csv',
      mimeType: 'text/csv',
      bytes: Buffer.alloc(65, 'a'),
      fields: { rate: 2000 },
    }),
    (error) =>
      error instanceof WorkbenchUploadValidationError
      && error.code === 'WORKBENCH_UPLOAD_TOO_LARGE'
      && error.httpStatus === 413,
  );
  assert.equal(fixture.pool.queries.length, 0);
  assert.equal(fixture.encryptedStore.saved.length, 0);
});

test('invalid TAP rate is recorded as a blocked batch', async (t) => {
  const fixture = await serviceFixture(t);
  const result = await fixture.service.upload({
    actorMemberId: ACTOR_ID,
    workflowCode: 'tap_link_export',
    filename: 'bad-rate.csv',
    mimeType: 'text/csv',
    bytes: Buffer.from(`Shop Code,Product ID\n${SHOP_CODE},30001\n`),
    fields: { rate: 50 },
    dryRun: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'WORKBENCH_TAP_RATE_INVALID');
  assert.equal(fixture.workflowRequests.created.length, 0);
  assert.equal(result.externalWrites, 0);
  const batchUpdate = fixture.pool.queries.find((query) =>
    query.sql.includes('UPDATE workbench.upload_batch'));
  assert.equal(batchUpdate.parameters[1], 'blocked');
});
