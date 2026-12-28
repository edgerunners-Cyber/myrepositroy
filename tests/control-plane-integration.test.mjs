import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { sha256Bytes, sha256Json } from '../lib/domain-crypto.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { BusinessPlatformService } from '../business-platform/service.mjs';
import {
  BusinessDispatchSource,
  PostgresWmsMappingVerifier,
  ToolFactoryService,
} from '../tool-factory/service.mjs';
import { OperationsPlatformService } from '../operations-platform/service.mjs';
import {
  LocalReadOnlyRecoveryHandlers,
  OperationsWorker,
} from '../operations-platform/worker.mjs';
import { ControlPlaneWorker } from '../lib/control-plane-worker.mjs';

const database = process.env.TIKTOK_SHOP_PG_DATABASE ?? '';
const enabled = /^tiktok_shop_platform_test_[a-z0-9]+$/.test(database);
const SHOP_ID = '8647084055408379024';
const SHOP_CIPHER = 'TEST-CIPHER-ONLY';
const TOOL = 'boostware.order.cancel';

function memoryStore(pool, { table, objectTable }) {
  const blobs = new Map();
  return {
    blobs,
    async save(client, input) {
      const raw = Buffer.from(input.bytes);
      const sha = sha256Bytes(raw);
      const relative = `test/${table}/${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO ${objectTable}
             (sha256, object_rel_path, byte_size, content_type, immutable)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (sha256) DO NOTHING`,
        [sha, relative, raw.byteLength, input.contentType ?? 'application/json'],
      );
      const inserted = await client.query(
        `INSERT INTO ${table} (
             source_domain, source_account_ref, dataset, operation_id,
             source_ref, raw_object_sha256, byte_size, content_type,
             encryption_algorithm, storage_rel_path, fetched_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                 'aes-256-gcm', $9, $10)
         ON CONFLICT (
             source_domain, source_account_ref, dataset, operation_id,
             source_ref, raw_object_sha256
         ) DO NOTHING
         RETURNING payload_id`,
        [
          input.sourceDomain,
          input.sourceAccountRef,
          input.dataset,
          input.operationId,
          input.sourceRef,
          sha,
          raw.byteLength,
          input.contentType ?? 'application/json',
          relative,
          input.fetchedAt,
        ],
      );
      let payloadId = inserted.rows[0]?.payload_id;
      if (payloadId === undefined) {
        const existing = await client.query(
          `SELECT payload_id
             FROM ${table}
            WHERE source_domain = $1
              AND source_account_ref = $2
              AND dataset = $3
              AND operation_id = $4
              AND source_ref = $5
              AND raw_object_sha256 = $6`,
          [
            input.sourceDomain,
            input.sourceAccountRef,
            input.dataset,
            input.operationId,
            input.sourceRef,
            sha,
          ],
        );
        payloadId = existing.rows[0]?.payload_id;
      }
      assert.notEqual(payloadId, undefined);
      blobs.set(String(payloadId), raw);
      return { payloadId: String(payloadId), payloadSha256: sha };
    },
    async read(client, payloadId) {
      const raw = blobs.get(String(payloadId));
      if (!raw) throw new Error(`Memory payload missing: ${payloadId}`);
      return raw;
    },
  };
}

function planFor(orderSuffix = crypto.randomUUID().slice(0, 8)) {
  return {
    shopId: SHOP_ID,
    wmsOrderId: `wms-order-${orderSuffix}`,
    platformOrderId: `57600000000000${Math.floor(Math.random() * 90000 + 10000)}`,
    remarks: 'customer request',
  };
}

function createRuntime({ pool, sender, readback, mappingVerifier = null }) {
  const businessStore = memoryStore(pool, {
    table: 'business_platform.encrypted_payload',
    objectTable: 'business_platform.object',
  });
  const toolStore = memoryStore(pool, {
    table: 'tool_factory.encrypted_payload',
    objectTable: 'tool_factory.object',
  });
  const business = new BusinessPlatformService({
    pool,
    encryptedStore: businessStore,
  });
  const toolFactory = new ToolFactoryService({
    pool,
    encryptedStore: toolStore,
    dispatchSource: new BusinessDispatchSource({
      businessPool: pool,
      businessStore,
    }),
    sender,
    readback,
    mappingVerifier: mappingVerifier ?? new PostgresWmsMappingVerifier({ pool }),
    resultReceiver: business,
  });
  const operations = new OperationsPlatformService({
    pool,
    businessPlatform: business,
    handlers: new LocalReadOnlyRecoveryHandlers({
      pool,
      redeliverResults: () => toolFactory.deliverResults(),
    }).handlers(),
  });
  const operationsWorker = new OperationsWorker({ pool, operations });
  const worker = new ControlPlaneWorker({ pool, toolFactory, operationsWorker });
  return { business, toolFactory, operations, operationsWorker, worker };
}

function recordingSender(result) {
  const calls = [];
  return {
    calls,
    async send(input) {
      calls.push(input);
      return typeof result === 'function' ? result(input) : result;
    },
  };
}

function recordingReadback(result) {
  const calls = [];
  return {
    calls,
    async read(input) {
      calls.push(input);
      return typeof result === 'function' ? result(input) : result;
    },
  };
}

function toggleableMappingVerifier() {
  const state = { allowed: true };
  const calls = [];
  return {
    state,
    calls,
    async verify(toolName, plan) {
      calls.push({ toolName, plan });
      return state.allowed
        ? { ok: true, missing: [] }
        : { ok: false, missing: [`outbound_order:${plan.wmsOrderId}`] };
    },
  };
}

async function createApprovedDispatch(pool, business, plan) {
  const signal = await business.receiveSignal({
    sourceType: 'external_command',
    idempotencyKey: `test-signal:${crypto.randomUUID()}`,
    shopId: SHOP_ID,
    severity: 'info',
    payload: { test: true },
    dataset: 'test.signal',
    operationId: 'test.receive',
  });
  const card = await business.createCard({
    signalId: signal.signalId,
    cardType: 'warehouse_operation',
    riskLevel: 'low',
    policyCode: 'test.tool',
    route: 'tool_factory',
    requiresApproval: true,
    payload: {
      schemaVersion: 'business-card.v1',
      title: 'Cancel WMS order test',
      toolName: TOOL,
      plan,
    },
  });
  const approved = await business.decideApproval({
    approvalId: card.approvalId,
    decision: 'approved',
    actorRole: 'test_operator',
    expectedCardSha256: card.cardSha256,
  });
  assert.equal(approved.dispatchId !== null, true);
  return { signal, card, dispatchId: approved.dispatchId };
}

async function approveMapping(pool, plan) {
  await pool.query(
    `INSERT INTO wms.external_record_link (
         shop_id, left_domain, left_record_type, left_record_key,
         right_domain, right_record_type, right_record_key,
         status, evidence, valid_from, reviewed_by, reviewed_at
     )
     VALUES (
         $1, 'wms', 'outbound_order', $2,
         'tiktok', 'order', $3,
         'approved', '{}'::jsonb, now(), 'test_reviewer', now()
     )
     ON CONFLICT DO NOTHING`,
    [SHOP_ID, plan.wmsOrderId, plan.platformOrderId],
  );
}

async function resetQueuedWork(pool) {
  await pool.query(
    `UPDATE business_platform.dispatch_outbox
        SET status = 'cancelled'
      WHERE status = 'queued'`,
  );
}

test('control-plane integration acceptance', { skip: !enabled }, async (t) => {
  const pool = getPool();
  t.after(async () => { await closePool(); });

  await pool.query(
    `INSERT INTO meta.authorized_shop (shop_id, region, shop_name, shop_cipher)
     VALUES ($1, 'SG', 'Beauty with you', $2)
     ON CONFLICT (shop_id) DO NOTHING`,
    [SHOP_ID, SHOP_CIPHER],
  );
  await pool.query(
    `UPDATE tool_factory.tool_registry
        SET registration_status = 'ready', enabled = true
      WHERE tool_name = $1`,
    [TOOL],
  );

  await t.test('exact approval and confirmed readback closes loop', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({
      kind: 'accepted',
      httpStatus: 200,
      apiCode: 0,
      responseBytes: Buffer.from('{"ok":true}'),
    });
    const readback = recordingReadback({
      confirmed: true,
      payload: { status: 'cancelled' },
    });
    const runtime = createRuntime({ pool, sender, readback });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    const result = await runtime.worker.runOnce();
    assert.equal(result.locked, true);
    assert.equal(result.execution?.outcome, 'succeeded');
    assert.equal(sender.calls.length, 1);
    assert.equal(readback.calls.length, 1);
    assert.equal(sender.calls[0].toolName, TOOL);
    const job = (await pool.query(
      `SELECT j.status, l.outcome, l.dispatch_attempt,
              i.shop_id AS inbox_shop_id,
              j.shop_id AS job_shop_id,
              l.shop_id AS ledger_shop_id
         FROM tool_factory.dispatch_inbox i
         JOIN tool_factory.execution_job j ON j.inbox_id = i.inbox_id
         JOIN tool_factory.execution_ledger l ON l.job_id = j.job_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(job, {
      status: 'succeeded',
      outcome: 'succeeded',
      dispatch_attempt: 1,
      inbox_shop_id: SHOP_ID,
      job_shop_id: SHOP_ID,
      ledger_shop_id: SHOP_ID,
    });
    const card = (await pool.query(
      `SELECT c.status AS card_status, d.status AS dispatch_status,
              r.outcome AS receipt_outcome
         FROM business_platform.business_card c
         JOIN business_platform.dispatch_outbox d ON d.card_id = c.card_id
         LEFT JOIN business_platform.result_receipt r
           ON r.dispatch_id = d.dispatch_id
        WHERE d.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(card, {
      card_status: 'completed',
      dispatch_status: 'completed',
      receipt_outcome: 'succeeded',
    });
  });

  await t.test('mismatched hash, expiry and rejection never dispatch', async () => {
    const runtime = createRuntime({
      pool,
      sender: recordingSender({ kind: 'accepted' }),
      readback: recordingReadback({ confirmed: true }),
    });
    const signal = await runtime.business.receiveSignal({
      sourceType: 'external_command',
      idempotencyKey: `test-signal:${crypto.randomUUID()}`,
      shopId: SHOP_ID,
      severity: 'info',
      payload: { test: true },
      dataset: 'test.signal',
      operationId: 'test.receive',
    });
    const card = await runtime.business.createCard({
      signalId: signal.signalId,
      cardType: 'warehouse_operation',
      riskLevel: 'low',
      policyCode: 'test.tool',
      route: 'tool_factory',
      requiresApproval: true,
      payload: {
        schemaVersion: 'business-card.v1',
        title: 'Hash check',
        toolName: TOOL,
        plan: planFor(),
      },
    });
    await assert.rejects(
      runtime.business.decideApproval({
        approvalId: card.approvalId,
        decision: 'approved',
        actorRole: 'test_operator',
        expectedCardSha256: 'f'.repeat(64),
      }),
      /Business approval card hash changed/,
    );
    const rejected = await runtime.business.decideApproval({
      approvalId: card.approvalId,
      decision: 'rejected',
      actorRole: 'test_operator',
      expectedCardSha256: card.cardSha256,
    });
    assert.equal(rejected.dispatchId, null);

    const expiredSignal = await runtime.business.receiveSignal({
      sourceType: 'external_command',
      idempotencyKey: `test-signal:${crypto.randomUUID()}`,
      shopId: SHOP_ID,
      severity: 'info',
      payload: { test: true },
      dataset: 'test.signal',
      operationId: 'test.receive',
    });
    const expiredCard = await runtime.business.createCard({
      signalId: expiredSignal.signalId,
      cardType: 'warehouse_operation',
      riskLevel: 'low',
      policyCode: 'test.tool',
      route: 'tool_factory',
      requiresApproval: true,
      approvalExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      payload: {
        schemaVersion: 'business-card.v1',
        title: 'Expired check',
        toolName: TOOL,
        plan: planFor(),
      },
    });
    const expired = await runtime.business.decideApproval({
      approvalId: expiredCard.approvalId,
      decision: 'approved',
      actorRole: 'test_operator',
      expectedCardSha256: expiredCard.cardSha256,
    });
    assert.equal(expired.outcome, 'expired');
    assert.equal(expired.dispatchId, null);

    const batchSignal = await runtime.business.receiveSignal({
      sourceType: 'external_command',
      idempotencyKey: `test-signal:${crypto.randomUUID()}`,
      shopId: SHOP_ID,
      severity: 'info',
      payload: { test: true },
      dataset: 'test.signal',
      operationId: 'test.receive',
    });
    const batchExpiredCard = await runtime.business.createCard({
      signalId: batchSignal.signalId,
      cardType: 'warehouse_operation',
      riskLevel: 'low',
      policyCode: 'test.tool',
      route: 'tool_factory',
      requiresApproval: true,
      approvalExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      payload: {
        schemaVersion: 'business-card.v1',
        title: 'Batch expired check',
        toolName: TOOL,
        plan: planFor(),
      },
    });
    const swept = await runtime.business.expireDueApprovals({ limit: 200 });
    assert.equal(swept.expired >= 1, true);
    assert.equal(
      swept.approvalIds.includes(batchExpiredCard.approvalId),
      true,
    );
    const blocked = (await pool.query(
      `SELECT a.status AS approval_status, c.status AS card_status
         FROM business_platform.approval_request a
         JOIN business_platform.business_card c ON c.card_id = a.card_id
        WHERE a.approval_id = $1`,
      [batchExpiredCard.approvalId],
    )).rows[0];
    assert.deepEqual(blocked, {
      approval_status: 'cancelled',
      card_status: 'blocked',
    });
    await assert.rejects(
      runtime.business.decideApproval({
        approvalId: batchExpiredCard.approvalId,
        decision: 'approved',
        actorRole: 'test_operator',
        expectedCardSha256: batchExpiredCard.cardSha256,
      }),
      /already decided/,
    );
    const dispatches = await pool.query(
      `SELECT count(*)::int AS total
         FROM business_platform.dispatch_outbox
        WHERE card_id = ANY($1::uuid[])`,
      [[card.cardId, expiredCard.cardId, batchExpiredCard.cardId]],
    );
    assert.equal(dispatches.rows[0].total, 0);
  });

  await t.test('forbidden tool, plan override, extra fields and credentials rejected', async () => {
    const runtime = createRuntime({
      pool,
      sender: recordingSender({ kind: 'accepted' }),
      readback: recordingReadback({ confirmed: true }),
    });
    const signal = await runtime.business.receiveSignal({
      sourceType: 'external_command',
      idempotencyKey: `test-signal:${crypto.randomUUID()}`,
      shopId: SHOP_ID,
      severity: 'info',
      payload: { test: true },
      dataset: 'test.signal',
      operationId: 'test.receive',
    });
    const base = {
      signalId: signal.signalId,
      cardType: 'warehouse_operation',
      riskLevel: 'low',
      policyCode: 'test.tool',
      route: 'tool_factory',
      requiresApproval: true,
    };
    await assert.rejects(
      runtime.business.createCard({
        ...base,
        payload: {
          schemaVersion: 'business-card.v1',
          title: 'Bad tool',
          toolName: 'tiktok.ads.create',
          plan: planFor(),
        },
      }),
      /Tool not registered/,
    );
    await assert.rejects(
      runtime.business.createCard({
        ...base,
        payload: {
          schemaVersion: 'business-card.v1',
          title: 'Override tool',
          toolName: TOOL,
          plan: { ...planFor(), toolName: TOOL },
        },
      }),
      /Tool plan cannot override toolName|field forbidden: toolName/,
    );
    await assert.rejects(
      runtime.business.createCard({
        ...base,
        payload: {
          schemaVersion: 'business-card.v1',
          title: 'Extra field',
          toolName: TOOL,
          plan: { ...planFor(), method: 'DELETE', path: '/admin' },
        },
      }),
      /field forbidden: method/,
    );
    await assert.rejects(
      runtime.business.createCard({
        ...base,
        payload: {
          schemaVersion: 'business-card.v1',
          title: 'Credential',
          toolName: TOOL,
          plan: { ...planFor(), apiKey: 'x' },
        },
      }),
      /Credential field forbidden|field forbidden: apiKey/,
    );
  });

  await t.test('unapproved mapping blocks execution and returns blocked receipt', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    const sender = recordingSender({ kind: 'accepted' });
    const readback = recordingReadback({ confirmed: true });
    const runtime = createRuntime({ pool, sender, readback });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    const received = await runtime.toolFactory.receiveQueuedDispatches();
    const mine = received.find((item) => item.status === 'blocked_mapping');
    assert.ok(mine);
    assert.equal(sender.calls.length, 0);
    const refresh = await runtime.toolFactory.refreshMappingBlocks();
    assert.equal(refresh.released, 0);
    const job = (await pool.query(
      `SELECT j.status, j.job_id, j.plan_sha256
         FROM tool_factory.dispatch_inbox i
         JOIN tool_factory.execution_job j ON j.inbox_id = i.inbox_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.equal(job.status, 'blocked_mapping');
    const delivered = await runtime.toolFactory.deliverResults();
    assert.equal(delivered.delivered >= 1, true);
    const after = (await pool.query(
      `SELECT c.status AS card_status, d.status AS dispatch_status,
              r.outcome AS receipt_outcome, r.execution_id
         FROM business_platform.business_card c
         JOIN business_platform.dispatch_outbox d ON d.card_id = c.card_id
         JOIN business_platform.result_receipt r
           ON r.dispatch_id = d.dispatch_id
        WHERE d.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.equal(after.card_status, 'blocked');
    assert.equal(after.dispatch_status, 'failed');
    assert.equal(after.receipt_outcome, 'blocked');
    assert.equal(after.execution_id, null);
    assert.equal(await runtime.toolFactory.executeOne(), null);
    assert.equal(sender.calls.length, 0);
  });

  await t.test('claimed dispatches leave the queue so later dispatches are not starved', async () => {
    await resetQueuedWork(pool);
    const firstPlan = planFor(`first-${crypto.randomUUID().slice(0, 8)}`);
    const secondPlan = planFor(`second-${crypto.randomUUID().slice(0, 8)}`);
    await approveMapping(pool, firstPlan);
    await approveMapping(pool, secondPlan);
    const sender = recordingSender({
      kind: 'accepted',
      httpStatus: 200,
      apiCode: 0,
    });
    const readback = recordingReadback({ confirmed: true });
    const runtime = createRuntime({ pool, sender, readback });
    const first = await createApprovedDispatch(
      pool,
      runtime.business,
      firstPlan,
    );
    const second = await createApprovedDispatch(
      pool,
      runtime.business,
      secondPlan,
    );

    const firstReceive = await runtime.toolFactory.receiveQueuedDispatches(1);
    const secondReceive = await runtime.toolFactory.receiveQueuedDispatches(1);
    assert.equal(firstReceive.length, 1);
    assert.equal(secondReceive.length, 1);
    assert.equal(firstReceive[0].status, 'approved');
    assert.equal(secondReceive[0].status, 'approved');
    assert.notEqual(firstReceive[0].inboxId, secondReceive[0].inboxId);

    const outbox = (await pool.query(
      `SELECT dispatch_id, status
         FROM business_platform.dispatch_outbox
        WHERE dispatch_id = ANY($1::uuid[])
        ORDER BY dispatch_id`,
      [[first.dispatchId, second.dispatchId]],
    )).rows;
    assert.deepEqual(outbox.map((row) => row.status), ['claimed', 'claimed']);

    const firstClaim = await runtime.toolFactory.claimNext();
    const secondClaim = await runtime.toolFactory.claimNext();
    assert.ok(firstClaim);
    assert.ok(secondClaim);
    assert.notEqual(firstClaim.jobId, secondClaim.jobId);
    assert.equal(
      (await runtime.toolFactory.executeClaimed(firstClaim)).outcome,
      'succeeded',
    );
    assert.equal(
      (await runtime.toolFactory.executeClaimed(secondClaim)).outcome,
      'succeeded',
    );
    assert.equal(sender.calls.length, 2);
    assert.equal(readback.calls.length, 2);
  });

  await t.test('mapping revoked after inbox but before claim blocks without execution', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({ kind: 'accepted' });
    const readback = recordingReadback({ confirmed: true });
    const verifier = toggleableMappingVerifier();
    const runtime = createRuntime({
      pool,
      sender,
      readback,
      mappingVerifier: verifier,
    });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    const received = await runtime.toolFactory.receiveQueuedDispatches();
    assert.equal(received.length, 1);
    assert.equal(received[0].status, 'approved');

    verifier.state.allowed = false;
    assert.equal(await runtime.toolFactory.claimNext(), null);
    const state = (await pool.query(
      `SELECT j.status AS job_status, i.status AS inbox_status,
              r.outcome AS result_outcome, r.execution_id,
              (SELECT count(*)::int
                 FROM tool_factory.execution_ledger l
                WHERE l.job_id = j.job_id) AS ledger_count,
              b.status AS outbox_status
         FROM tool_factory.dispatch_inbox i
         JOIN tool_factory.execution_job j ON j.inbox_id = i.inbox_id
         JOIN tool_factory.result_outbox r ON r.dispatch_id = i.dispatch_id
         JOIN business_platform.dispatch_outbox b
           ON b.dispatch_id = i.dispatch_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(state, {
      job_status: 'blocked_mapping',
      inbox_status: 'blocked',
      result_outcome: 'blocked',
      execution_id: null,
      ledger_count: 0,
      outbox_status: 'claimed',
    });
    assert.equal(sender.calls.length, 0);
    assert.equal(readback.calls.length, 0);
  });

  await t.test('mapping revoked after claim blocks immediately before send and cannot retry', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({ kind: 'accepted' });
    const readback = recordingReadback({ confirmed: true });
    const verifier = toggleableMappingVerifier();
    const runtime = createRuntime({
      pool,
      sender,
      readback,
      mappingVerifier: verifier,
    });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    await runtime.toolFactory.receiveQueuedDispatches();
    const claim = await runtime.toolFactory.claimNext();
    assert.ok(claim);

    verifier.state.allowed = false;
    const executed = await runtime.toolFactory.executeClaimed(claim);
    assert.deepEqual(executed, {
      executionId: claim.executionId,
      outcome: 'blocked',
    });
    assert.equal(sender.calls.length, 0);
    assert.equal(readback.calls.length, 0);
    assert.equal(await runtime.toolFactory.claimNext(), null);
    assert.equal(await runtime.toolFactory.executeOne(), null);

    const state = (await pool.query(
      `SELECT l.outcome AS ledger_outcome, j.status AS job_status,
              i.status AS inbox_status, r.outcome AS result_outcome,
              r.execution_id AS result_execution_id
         FROM tool_factory.execution_ledger l
         JOIN tool_factory.execution_job j ON j.job_id = l.job_id
         JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
         JOIN tool_factory.result_outbox r
           ON r.dispatch_id = i.dispatch_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(state, {
      ledger_outcome: 'blocked',
      job_status: 'blocked_mapping',
      inbox_status: 'blocked',
      result_outcome: 'blocked',
      result_execution_id: claim.executionId,
    });

    assert.equal((await runtime.toolFactory.deliverResults()).delivered >= 1, true);
    const receipt = (await pool.query(
      `SELECT outcome, execution_id
         FROM business_platform.result_receipt
        WHERE dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(receipt, {
      outcome: 'blocked',
      execution_id: claim.executionId,
    });
    assert.equal(sender.calls.length, 0);
    assert.equal(readback.calls.length, 0);
  });

  await t.test('network unknown becomes outcome_unknown, opens safety event, never auto retries', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({
      kind: 'unknown',
      errorCode: 'HTTP_503',
      httpStatus: 503,
      responseBytes: Buffer.from('upstream unavailable'),
    });
    const readback = recordingReadback({ confirmed: true });
    const runtime = createRuntime({ pool, sender, readback });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    const first = await runtime.worker.runOnce();
    assert.equal(first.execution?.outcome, 'outcome_unknown');
    assert.equal(sender.calls.length, 1);
    assert.equal(readback.calls.length, 0);
    const safety = (await pool.query(
      `SELECT s.status, s.kind, d.status AS dispatch_status
         FROM business_platform.safety_event s
         JOIN business_platform.dispatch_outbox d
           ON d.dispatch_id = s.dispatch_id
        WHERE s.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(safety, {
      status: 'open',
      kind: 'outcome_unknown',
      dispatch_status: 'failed',
    });
    const caseRow = (await pool.query(
      `SELECT c.status, s.category, s.severity,
              c.shop_id AS case_shop_id
         FROM operations.signal s
         JOIN operations.case_file c ON c.signal_id = s.signal_id
        WHERE s.idempotency_key LIKE 'execution:%'
          AND s.category = 'outcome_unknown'
        ORDER BY s.received_at DESC
        LIMIT 1`,
    )).rows[0];
    assert.deepEqual(caseRow, {
      status: 'awaiting_human',
      category: 'outcome_unknown',
      severity: 'critical',
      case_shop_id: SHOP_ID,
    });
    const second = await runtime.worker.runOnce();
    assert.equal(second.execution, null);
    assert.equal(sender.calls.length, 1);
    const ledger = await pool.query(
      `SELECT count(*)::int AS total
         FROM tool_factory.execution_ledger l
         JOIN tool_factory.execution_job j ON j.job_id = l.job_id
         JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    );
    assert.equal(ledger.rows[0].total, 1);
  });

  await t.test('official readback failure is distinct and escalates', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({
      kind: 'accepted',
      httpStatus: 200,
      apiCode: 0,
    });
    const readback = recordingReadback({
      confirmed: false,
      payload: { status: 'pending' },
    });
    const runtime = createRuntime({ pool, sender, readback });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    const result = await runtime.worker.runOnce();
    assert.equal(result.execution?.outcome, 'failed_readback');
    assert.equal(sender.calls.length, 1);
    assert.equal(readback.calls.length, 1);
    const receipt = (await pool.query(
      `SELECT outcome FROM business_platform.result_receipt
        WHERE dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.equal(receipt.outcome, 'failed_readback');
    const caseRow = (await pool.query(
      `SELECT c.status, s.category
         FROM operations.signal s
         JOIN operations.case_file c ON c.signal_id = s.signal_id
        WHERE s.category = 'readback_failed'
        ORDER BY s.received_at DESC
        LIMIT 1`,
    )).rows[0];
    assert.deepEqual(caseRow, {
      status: 'awaiting_human',
      category: 'readback_failed',
    });
  });

  await t.test('process interruption recovers as outcome_unknown without resend', async () => {
    await resetQueuedWork(pool);
    const plan = planFor();
    await approveMapping(pool, plan);
    const sender = recordingSender({ kind: 'accepted' });
    const readback = recordingReadback({ confirmed: true });
    const runtime = createRuntime({ pool, sender, readback });
    const { dispatchId } = await createApprovedDispatch(
      pool,
      runtime.business,
      plan,
    );
    await runtime.toolFactory.receiveQueuedDispatches();
    const claim = await runtime.toolFactory.claimNext();
    assert.ok(claim);
    assert.equal(claim.toolName, TOOL);
    const recovered = await runtime.toolFactory.recoverInterrupted();
    assert.equal(recovered.recoveredUnknown >= 1, true);
    assert.equal(sender.calls.length, 0);
    await runtime.toolFactory.deliverResults();
    assert.equal(sender.calls.length, 0);
    assert.equal(await runtime.toolFactory.executeOne(), null);
    const ledger = (await pool.query(
      `SELECT l.outcome, j.status, d.status AS dispatch_status,
              s.status AS safety_status
         FROM tool_factory.execution_ledger l
         JOIN tool_factory.execution_job j ON j.job_id = l.job_id
         JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
         JOIN business_platform.dispatch_outbox d
           ON d.dispatch_id = i.dispatch_id
         LEFT JOIN business_platform.safety_event s
           ON s.dispatch_id = d.dispatch_id
        WHERE i.dispatch_id = $1`,
      [dispatchId],
    )).rows[0];
    assert.deepEqual(ledger, {
      outcome: 'outcome_unknown',
      status: 'outcome_unknown',
      dispatch_status: 'failed',
      safety_status: 'open',
    });
  });
});
