import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { platformRoot } from '../lib/runtime.mjs';
import { runExternalWorkflow } from '../tool-factory/external-workflow-runtime.mjs';
import {
  buildListingBatchManifest,
  buildListingPayloadInput,
  createListingDraftRequests,
  createListingImageUploadRequests,
} from '../workflow-platform/listing-intake.mjs';
import {
  freezeListingDraftPlans,
} from '../workflow-platform/listing-exact-plan-builder.mjs';
import {
  GlobalSkuIdentityRegistry,
} from '../workflow-platform/sku-registry.mjs';
import {
  authorizedStoreRuntimeProfiles,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';

const ARGUMENTS = process.argv.slice(2);
const EXECUTE = ARGUMENTS.includes('--execute');

function value(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

async function actorIdFor(pool, subject) {
  const actor = (await pool.query(
    `SELECT member_id::text
       FROM workflow_platform.member
      WHERE external_subject = $1
        AND active = true`,
    [subject],
  )).rows[0];
  if (!actor) throw new Error('Listing intake actor not found');
  return actor.member_id;
}

async function toolsReady(pool, toolNames) {
  const rows = (await pool.query(
    `SELECT tool_name
       FROM tool_factory.tool_registry
      WHERE tool_name = ANY($1::text[])
        AND registration_status = 'ready'
        AND enabled = true`,
    [toolNames],
  )).rows;
  return new Set(rows.map((row) => row.tool_name));
}

async function prepare({ pool, actorSubject }) {
  const inputFile = value('input');
  const copyManifestPath = value('copy-manifest');
  if (!inputFile || !copyManifestPath) {
    throw new Error(
      'prepare requires --input and --copy-manifest',
    );
  }
  const shopProfiles = await authorizedStoreRuntimeProfiles(pool);
  const planRun = await runExternalWorkflow('listing.plan', {
    sourceFile: inputFile,
    options: {
      merge_same_product: !ARGUMENTS.includes('--no-merge'),
      runtime_profiles: shopProfiles,
    },
  });
  const resultDocument = JSON.parse(
    await fs.readFile(planRun.resultPath, 'utf8'),
  );
  const copyManifest = JSON.parse(
    await fs.readFile(copyManifestPath, 'utf8'),
  );
  const batchId = value('batch-id', crypto.randomUUID());
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(batchId)
  ) {
    throw new Error('Listing intake batch id invalid');
  }
  const manifest = buildListingBatchManifest({
    batchId,
    planRun,
    resultDocument,
    copyManifest,
    shopProfiles,
  });
  const imageRequests = createListingImageUploadRequests(manifest);
  const created = [];
  if (EXECUTE) {
    const ready = await toolsReady(pool, ['tiktok.product.image.upload']);
    if (!ready.has('tiktok.product.image.upload')) {
      throw new Error('Image upload tool is not ready');
    }
    const actorId = await actorIdFor(pool, actorSubject);
    const vault = new CoreDpapiCredentialVault();
    const encryptedStore = new CoreEncryptedPayloadStore({
      vault,
      table: 'tool_factory.encrypted_payload',
    });
    await encryptedStore.save(pool, {
      sourceDomain: 'tool_audit',
      sourceAccountRef: `listing-intake:${actorSubject}`,
      dataset: 'listing.intake.manifest',
      operationId: 'listing.intake.prepare',
      sourceRef: batchId,
      fetchedAt: new Date().toISOString(),
      bytes: jsonBytes(manifest),
    });
    const requests = new WorkflowRequestService({ pool });
    for (const item of imageRequests) {
      const result = await requests.createRequest({
        request: item.request,
        actorId,
        plan: item.plan,
      });
      let state = result.state;
      if (result.duplicate) {
        state = (await requests.getRequest(result.requestId))?.state ?? null;
      } else if (state === 'draft') {
        state = (await requests.submitRequest({
          requestId: result.requestId,
          actorId,
        })).state;
      }
      created.push({
        imageKey: item.imageKey,
        requestId: result.requestId,
        duplicate: result.duplicate,
        state,
      });
    }
  }
  return {
    ok: manifest.products.length > 0,
    mode: EXECUTE ? 'execute' : 'dry_run',
    command: 'listing.intake.prepare',
    batchId,
    manifestSha256: manifest.manifestSha256,
    productCount: manifest.products.length,
    imageUploadCount: imageRequests.length,
    imageRequests: created,
    queuedImageUploads: created.filter((item) => item.state === 'queued')
      .length,
    blocked: resultDocument.blocked ?? [],
    externalWrites: 0,
    nextCommand: EXECUTE
      ? `npm run listing:intake -- --mode=resume --batch-id=${batchId} --actor=${actorSubject} --execute`
      : null,
  };
}

async function loadManifest(pool, encryptedStore, batchId) {
  const row = (await pool.query(
    `SELECT payload_id
       FROM tool_factory.encrypted_payload
      WHERE source_domain = 'tool_audit'
        AND dataset = 'listing.intake.manifest'
        AND operation_id = 'listing.intake.prepare'
        AND source_ref = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [batchId],
  )).rows[0];
  if (!row) throw new Error('Listing intake batch not found');
  return JSON.parse(
    (await encryptedStore.read(pool, row.payload_id)).toString('utf8'),
  );
}

async function resume({ pool, actorSubject }) {
  const batchId = value('batch-id');
  if (!batchId) throw new Error('resume requires --batch-id');
  const vault = new CoreDpapiCredentialVault();
  const encryptedStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'tool_factory.encrypted_payload',
  });
  const manifest = await loadManifest(pool, encryptedStore, batchId);
  const rows = (await pool.query(
    `SELECT request_id, state, payload, result
       FROM workflow_platform.request
      WHERE node_code = 'listing.image.upload'
        AND payload->>'batch_id' = $1
      ORDER BY created_at, request_id`,
    [batchId],
  )).rows;
  const expected = manifest.products.reduce(
    (sum, product) => sum + product.images.length,
    0,
  );
  const pending = rows.filter((row) => row.state !== 'succeeded');
  if (!EXECUTE) {
    return {
      ok: rows.length === expected && pending.length === 0,
      mode: 'dry_run',
      command: 'listing.intake.resume',
      batchId,
      expectedImageUploads: expected,
      observedImageUploads: rows.length,
      pendingImageUploads: pending.map((row) => ({
        requestId: row.request_id,
        state: row.state,
      })),
      externalWrites: 0,
    };
  }
  if (rows.length !== expected || pending.length > 0) {
    return {
      ok: false,
      mode: 'execute',
      command: 'listing.intake.resume',
      batchId,
      expectedImageUploads: expected,
      observedImageUploads: rows.length,
      pendingImageUploads: pending.map((row) => ({
        requestId: row.request_id,
        state: row.state,
      })),
      externalWrites: 0,
    };
  }
  const ready = await toolsReady(pool, ['tiktok.product.create']);
  if (!ready.has('tiktok.product.create')) {
    throw new Error('Product create tool is not ready');
  }
  const uploadedByKey = new Map();
  for (const row of rows) {
    const payloadId = row.result?.encrypted_result_ref;
    if (!payloadId) throw new Error('Image upload response reference missing');
    const bytes = await encryptedStore.read(pool, payloadId);
    const response = JSON.parse(bytes.toString('utf8'));
    const data = response?.data;
    if (
      response?.code !== 0
      || typeof data?.uri !== 'string'
      || !data.uri
    ) {
      throw new Error('Official image upload response invalid');
    }
    uploadedByKey.set(
      `${row.payload.item_index}:${row.payload.image_index}`,
      {
        uri: data.uri,
        url: typeof data.url === 'string' ? data.url : '',
        name: row.payload.image_name,
      },
    );
  }
  const payloadInput = buildListingPayloadInput(
    manifest,
    uploadedByKey,
  );
  const tempRoot = path.join(
    platformRoot,
    'listing-intake-inputs',
    batchId,
  );
  const inputPath = path.join(tempRoot, 'payload-input.json');
  await fs.mkdir(tempRoot, { recursive: true });
  await fs.writeFile(inputPath, `${JSON.stringify(payloadInput)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  let payloadRun;
  let payloadDocument;
  try {
    payloadRun = await runExternalWorkflow('listing.payload', {
      sourceFile: inputPath,
    });
    payloadDocument = JSON.parse(
      await fs.readFile(payloadRun.resultPath, 'utf8'),
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
  if (payloadDocument.blocked?.length > 0) {
    return {
      ok: false,
      mode: 'execute',
      command: 'listing.intake.resume',
      batchId,
      stage: 'listing_payload_blocked',
      blocked: payloadDocument.blocked,
      draftRequests: [],
      externalWrites: 0,
    };
  }
  const frozen = await freezeListingDraftPlans({
    payloadResult: payloadDocument,
    skuRegistry: new GlobalSkuIdentityRegistry({ pool }),
    ownerRunId: batchId,
  });
  if (frozen.blocked.length > 0) {
    return {
      ok: false,
      mode: 'execute',
      command: 'listing.intake.resume',
      batchId,
      stage: 'listing_plan_blocked',
      blocked: frozen.blocked,
      draftRequests: [],
      externalWrites: 0,
    };
  }
  const actorId = await actorIdFor(pool, actorSubject);
  const requests = new WorkflowRequestService({ pool });
  const draftRequests = [];
  for (const item of createListingDraftRequests({
    manifest,
    plans: frozen.plans,
    ruleVersion: payloadRun.ruleVersion,
  })) {
    const created = await requests.createRequest({
      request: item.request,
      actorId,
      plan: item.plan,
    });
    let state = created.state;
    if (created.duplicate) {
      state = (await requests.getRequest(created.requestId))?.state ?? null;
    } else if (state === 'draft') {
      state = (await requests.submitRequest({
        requestId: created.requestId,
        actorId,
      })).state;
    }
    draftRequests.push({
      itemIndex: item.index,
      requestId: created.requestId,
      duplicate: created.duplicate,
      state,
    });
  }
  return {
    ok: true,
    mode: 'execute',
    command: 'listing.intake.resume',
    batchId,
    payloadRunId: payloadRun.runId,
    payloadResultSha256: payloadRun.resultSha256,
    draftRequests,
    queuedDrafts: draftRequests.filter((item) => item.state === 'queued')
      .length,
    workerTask: 'TikTokListingWorkflowWorker1m',
    externalWrites: 0,
  };
}

async function main() {
  const mode = value('mode', 'prepare');
  const actorSubject = value('actor', 'local-owner-27896');
  const pool = getPool();
  const result = mode === 'prepare'
    ? await prepare({ pool, actorSubject })
    : mode === 'resume'
      ? await resume({ pool, actorSubject })
      : null;
  if (!result) throw new Error('listing:intake mode must be prepare or resume');
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
