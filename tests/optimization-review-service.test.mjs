import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  OptimizationReviewService,
  OptimizationReviewWorker,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  ProductAuditWebhookHandler,
} from '../workflow-platform/product-audit-webhook-handler.mjs';
import {
  createProductAuditWebhookServer,
} from '../workflow-platform/product-audit-webhook-server.mjs';
import {
  sha256Json,
} from '../workflow-platform/catalog.mjs';

const REQUEST_ID = '00000000-0000-4000-8000-000000000100';
const STORE = 'CNSGCBCPLLCV';
const PRODUCT_ID = '1729384000000000001';
const PROPOSAL_SHA = 'a'.repeat(64);
const NOW = Date.parse('2026-12-30T10:00:00.000Z');
const BODY = {
  save_mode: 'LISTING',
  title: 'Improved Product Title Long Enough For Search Exposure',
  description: '<p>Improved product description with factual information.</p>',
  search_terms: ['improved product'],
};

function fakePool() {
  const reviews = new Map();
  const requests = new Map([[
    REQUEST_ID,
    {
      request_id: REQUEST_ID,
      state: 'succeeded',
      shop_code: STORE,
      plan: {
        proposalSha256: PROPOSAL_SHA,
        referenceProfileSha256: null,
      },
      result: {
        platform_review_pending: true,
      },
    },
  ]]);
  let currentStep = 0;

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] };
    if (text.startsWith(
      'SELECT r.request_id, r.state, r.shop_code, r.plan, r.result, e.state AS review_state',
    )) {
      const request = requests.get(parameters[0]);
      const review = [...reviews.values()].find(
        (item) => item.request_id === request?.request_id,
      );
      return {
        rows: request ? [{
          ...request,
          review_state: review?.state ?? null,
        }] : [],
      };
    }
    if (text.startsWith(
      'SELECT review_id, expected_body_sha256 FROM workflow_platform.optimization_review',
    )) {
      const review = [...reviews.values()].find(
        (item) => item.request_id === parameters[0],
      );
      return { rows: review ? [review] : [] };
    }
    if (text.startsWith(
      'INSERT INTO workflow_platform.optimization_review',
    )) {
      const review = {
        review_id: parameters[0],
        request_id: parameters[1],
        store_code: parameters[2],
        product_id: parameters[3],
        expected_body: JSON.parse(parameters[4]),
        expected_body_sha256: parameters[5],
        proposal_sha256: parameters[6],
        reference_profile_sha256: parameters[7],
        state: 'pending',
        check_count: 0,
        next_check_at: parameters[8],
        lease_token: null,
        lease_owner: null,
        lease_expires_at: null,
        last_checked_at: null,
        last_error_code: null,
        created_at: parameters[8],
        updated_at: parameters[8],
        published_at: null,
        finished_at: null,
      };
      reviews.set(review.review_id, review);
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      "SELECT * FROM workflow_platform.optimization_review WHERE state = 'pending'",
    )) {
      const now = new Date(parameters[0]);
      const review = [...reviews.values()]
        .filter((item) => (
          item.state === 'pending'
          && new Date(item.next_check_at) <= now
          && (
            item.lease_token === null
            || new Date(item.lease_expires_at) <= now
          )
        ))
        .sort((a, b) => (
          new Date(a.next_check_at) - new Date(b.next_check_at)
          || a.review_id.localeCompare(b.review_id)
        ))[0];
      return { rows: review ? [{ ...review }] : [] };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.optimization_review SET lease_token = $2, lease_owner',
    )) {
      const review = reviews.get(parameters[4]);
      review.lease_token = parameters[1];
      review.lease_owner = parameters[2];
      review.lease_expires_at = parameters[3];
      review.check_count += 1;
      review.updated_at = parameters[0];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.optimization_review SET state = 'published'",
    )) {
      const review = reviews.get(parameters[0]);
      if (
        !review
        || review.state !== 'pending'
        || review.lease_token !== parameters[1]
      ) return { rows: [], rowCount: 0 };
      review.state = 'published';
      review.lease_token = null;
      review.lease_owner = null;
      review.lease_expires_at = null;
      review.last_checked_at = parameters[2];
      review.last_error_code = null;
      review.published_at = parameters[2];
      review.finished_at = parameters[2];
      review.updated_at = parameters[2];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.optimization_review SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_check_at',
    )) {
      const review = reviews.get(parameters[0]);
      if (
        !review
        || review.state !== 'pending'
        || review.lease_token !== parameters[1]
      ) return { rows: [], rowCount: 0 };
      review.lease_token = null;
      review.lease_owner = null;
      review.lease_expires_at = null;
      review.next_check_at = parameters[2];
      review.last_checked_at = parameters[3];
      review.last_error_code = parameters[4];
      review.updated_at = parameters[3];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      "UPDATE workflow_platform.optimization_review SET state = 'expired'",
    )) {
      const review = reviews.get(parameters[0]);
      if (!review || review.lease_token !== parameters[1]) {
        return { rows: [], rowCount: 0 };
      }
      review.state = 'expired';
      review.lease_token = null;
      review.lease_owner = null;
      review.lease_expires_at = null;
      review.last_checked_at = parameters[2];
      review.last_error_code = parameters[3];
      review.finished_at = parameters[2];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.optimization_review SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_check_at = $1',
    )) {
      let count = 0;
      for (const review of reviews.values()) {
        if (
          review.state === 'pending'
          && review.lease_token
          && new Date(review.lease_expires_at) <= new Date(parameters[0])
        ) {
          review.lease_token = null;
          review.lease_owner = null;
          review.lease_expires_at = null;
          review.next_check_at = parameters[0];
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    throw new Error(`Unexpected review query: ${text}`);
  }

  const client = { query, release() {} };
  return {
    reviews,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

function serviceFor(fake, now) {
  return new OptimizationReviewService({
    pool: fake.pool,
    id: () => crypto.randomUUID(),
    clock: () => new Date(now.current),
    checkIntervalMs: 10_000,
    reviewWindowMs: 60 * 60 * 1000,
  });
}

test('optimization review registration is idempotent and binds exact expected body', async () => {
  const fake = fakePool();
  const service = serviceFor(fake, { current: NOW });
  const input = {
    requestId: REQUEST_ID,
    storeCode: STORE,
    productId: PRODUCT_ID,
    expectedBody: BODY,
    proposalSha256: PROPOSAL_SHA,
  };
  const first = await service.register(input);
  assert.equal(first.state, 'pending');
  const duplicate = await service.register(input);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reviewId, first.reviewId);
  assert.equal(
    fake.reviews.get(first.reviewId).expected_body_sha256,
    sha256Json(BODY),
  );
});

test('optimization review polling becomes published only after exact official readback', async () => {
  const fake = fakePool();
  const now = { current: NOW };
  const service = serviceFor(fake, now);
  const registered = await service.register({
    requestId: REQUEST_ID,
    storeCode: STORE,
    productId: PRODUCT_ID,
    expectedBody: BODY,
    proposalSha256: PROPOSAL_SHA,
  });
  const pending = await service.reconcileNext({
    workerId: 'review-worker',
    readProduct: async () => ({
      title: 'Old live title',
      description: '<p>Old live description</p>',
      searchTerms: [],
    }),
  });
  assert.equal(pending.state, 'pending');
  assert.equal(fake.reviews.get(registered.reviewId).check_count, 1);
  now.current += 10_000;
  const published = await service.reconcileNext({
    workerId: 'review-worker',
    readProduct: async () => ({
      title: BODY.title,
      description: BODY.description,
      searchTerms: BODY.search_terms,
    }),
  });
  assert.equal(published.state, 'published');
  assert.equal(fake.reviews.get(registered.reviewId).state, 'published');
  assert.equal(await service.reconcileNext({
    workerId: 'review-worker',
    readProduct: async () => {
      throw new Error('must not read finished review');
    },
  }), null);
});

test('optimization review expires without resend after the review window', async () => {
  const fake = fakePool();
  const now = { current: NOW };
  const service = serviceFor(fake, now);
  await service.register({
    requestId: REQUEST_ID,
    storeCode: STORE,
    productId: PRODUCT_ID,
    expectedBody: BODY,
    proposalSha256: PROPOSAL_SHA,
  });
  now.current += 61 * 60 * 1000;
  const expired = await service.reconcileNext({
    workerId: 'review-worker',
    readProduct: async () => ({
      title: BODY.title,
      description: '<p>Not visible yet</p>',
      searchTerms: [],
    }),
  });
  assert.equal(expired.state, 'expired');
  assert.equal([...fake.reviews.values()][0].last_error_code, 'OPTIMIZATION_REVIEW_TIMEOUT');
});

test('optimization review migration forbids binding edits and resends', async () => {
  const fs = await import('node:fs');
  const sql = fs.readFileSync(
    new URL(
      '../workflow-platform/migrations/005_workflow_platform_optimization_review.sql',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(sql, /optimization review binding is immutable/u);
  assert.match(sql, /finished optimization review is immutable/u);
  assert.match(sql, /never resends partial_edit/u);
  assert.match(sql, /optimization review events are append-only/u);
});

test('optimization review worker only performs bounded readback reconciliation', async () => {
  const calls = [];
  const outcomes = [
    { state: 'pending', reviewId: 'one' },
    { state: 'published', reviewId: 'two' },
    null,
  ];
  const worker = new OptimizationReviewWorker({
    service: {
      async recoverExpiredLeases() {
        return { recovered: 1, externalWrites: 0 };
      },
      async reconcileNext(input) {
        calls.push(input);
        return outcomes[calls.length - 1];
      },
    },
    productClient: {
      async getProductDetail() {
        throw new Error('worker should pass callback without calling it in this stub');
      },
    },
    maximumPerRun: 10,
  });
  const result = await worker.runOnce({ workerId: 'review-worker' });
  assert.deepEqual(result, {
    recoveredLeases: 1,
    inspected: 2,
    published: 1,
    pending: 1,
    expired: 0,
    externalWrites: 0,
  });
  assert.equal(calls.length, 3);
  assert.equal(typeof calls[0].readProduct, 'function');
});

test('product audit webhook verifies raw HMAC before idempotent review processing', async () => {
  const calls = [];
  const handler = new ProductAuditWebhookHandler({
    service: {
      async recordProductAuditWebhook(input) {
        calls.push(input);
        return { state: 'rejected', externalWrites: 0 };
      },
    },
    appCredentialProvider: async () => ({
      appKey: 'test-app-key',
      appSecret: 'test-app-secret-only',
    }),
  });
  const payload = Buffer.from(
    '{"shop_id":"8647084055408379024","type":37,'
    + '"tts_notification_id":"notification-001","timestamp":1798627200,'
    + '"data":{"product_id":1729384000000000001,'
    + '"audit":{"status":"FAILED"},"update_time":1798627200}}',
  );
  const validSignature = crypto
    .createHmac('sha256', 'test-app-secret-only')
    .update('test-app-key', 'utf8')
    .update(payload)
    .digest('hex');
  const invalid = await handler.handle({
    rawBody: payload,
    authorization: '0'.repeat(64),
  });
  assert.equal(invalid.statusCode, 401);
  assert.equal(calls.length, 0);
  const accepted = await handler.handle({
    rawBody: payload,
    authorization: validSignature,
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.body.byteLength, 0);
  assert.deepEqual(calls, [{
    notificationId: 'notification-001',
    eventType: 37,
    shopId: '8647084055408379024',
    productId: '1729384000000000001',
    auditStatus: 'FAILED',
    updateTime: 1798627200,
  }]);
});

test('product audit webhook HTTP server preserves raw bytes and returns empty responses', async () => {
  const received = [];
  const server = createProductAuditWebhookServer({
    handler: {
      async handle(input) {
        received.push(input);
        return {
          statusCode: input.authorization === 'signed' ? 200 : 401,
          body: Buffer.alloc(0),
        };
      },
    },
    host: '127.0.0.1',
    port: 0,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}/webhooks/tiktok/product-audit`;
    const raw = Buffer.from('{"type":37, "data":{}}');
    const accepted = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'signed' },
      body: raw,
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.arrayBuffer()).byteLength, 0);
    assert.deepEqual(received[0].rawBody, raw);
    const rejected = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'invalid' },
      body: raw,
    });
    assert.equal(rejected.status, 401);
    assert.equal((await rejected.arrayBuffer()).byteLength, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
