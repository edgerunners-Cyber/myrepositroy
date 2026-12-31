import crypto from 'node:crypto';

import { canonicalJson, sha256Json } from './catalog.mjs';
import {
  validateOptimizationDescription,
  validateOptimizationTitle,
} from './product-link-optimization.mjs';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WORKER_ID = /^[A-Za-z0-9_.:-]{3,120}$/;
const STORE_CODE = /^[A-Z0-9_-]{3,64}$/;
const PRODUCT_ID = /^\d{1,30}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error(`${label} invalid`);
  }
  return value;
}

function checkedBody(body) {
  if (
    !plainObject(body)
    || body.save_mode !== 'LISTING'
    || Object.keys(body).some(
      (key) => !['save_mode', 'title', 'description', 'search_terms'].includes(key),
    )
  ) {
    throw new Error('OPTIMIZATION_REVIEW_BODY_INVALID');
  }
  const fields = ['title', 'description', 'search_terms']
    .filter((field) => body[field] !== undefined);
  if (fields.length === 0) {
    throw new Error('OPTIMIZATION_REVIEW_BODY_EMPTY');
  }
  if (body.title !== undefined && !validateOptimizationTitle(body.title, 'SG').ok) {
    throw new Error('OPTIMIZATION_REVIEW_TITLE_INVALID');
  }
  if (
    body.description !== undefined
    && !validateOptimizationDescription(body.description).ok
  ) {
    throw new Error('OPTIMIZATION_REVIEW_DESCRIPTION_INVALID');
  }
  if (
    body.search_terms !== undefined
    && (
      !Array.isArray(body.search_terms)
      || body.search_terms.length < 1
      || body.search_terms.length > 15
      || body.search_terms.some((term) => (
        typeof term !== 'string' || !term || term.length > 100
      ))
      || body.search_terms.reduce((sum, term) => sum + term.length, 0) > 250
    )
  ) {
    throw new Error('OPTIMIZATION_REVIEW_SEARCH_TERMS_INVALID');
  }
  return body;
}

function matchesExpected(expected, actual) {
  if (!plainObject(actual)) return false;
  if (
    expected.title !== undefined
    && String(actual.title ?? '').trim() !== expected.title.trim()
  ) {
    return false;
  }
  if (
    expected.description !== undefined
    && String(actual.description ?? '').trim() !== expected.description.trim()
  ) {
    return false;
  }
  if (expected.search_terms !== undefined) {
    const terms = Array.isArray(actual.searchTerms)
      ? actual.searchTerms.map((term) => (
        typeof term === 'string' ? term : term?.text ?? ''
      ))
      : [];
    return canonicalJson(terms) === canonicalJson(expected.search_terms);
  }
  return true;
}

async function transact(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original review failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class OptimizationReviewService {
  constructor({
    pool,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
    checkIntervalMs = 5 * 60 * 1000,
    reviewWindowMs = 72 * 60 * 60 * 1000,
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Optimization review service requires PostgreSQL pool');
    }
    if (
      !Number.isSafeInteger(checkIntervalMs)
      || checkIntervalMs < 10_000
      || checkIntervalMs > 60 * 60 * 1000
      || !Number.isSafeInteger(reviewWindowMs)
      || reviewWindowMs < 60 * 60 * 1000
      || reviewWindowMs > 14 * 24 * 60 * 60 * 1000
    ) {
      throw new Error('Optimization review timing invalid');
    }
    this.pool = pool;
    this.id = id;
    this.clock = clock;
    this.checkIntervalMs = checkIntervalMs;
    this.reviewWindowMs = reviewWindowMs;
  }

  async register({
    requestId,
    storeCode,
    productId,
    expectedBody,
    proposalSha256,
    referenceProfileSha256 = null,
  }) {
    const request = checkedUuid(requestId, 'request_id');
    if (typeof storeCode !== 'string' || !STORE_CODE.test(storeCode)) {
      throw new Error('OPTIMIZATION_REVIEW_STORE_INVALID');
    }
    if (typeof productId !== 'string' || !PRODUCT_ID.test(productId)) {
      throw new Error('OPTIMIZATION_REVIEW_PRODUCT_INVALID');
    }
    const body = checkedBody(expectedBody);
    const bodySha = sha256Json(body);
    if (typeof proposalSha256 !== 'string' || !SHA256.test(proposalSha256)) {
      throw new Error('OPTIMIZATION_REVIEW_PROPOSAL_INVALID');
    }
    if (
      referenceProfileSha256 !== null
      && (
        typeof referenceProfileSha256 !== 'string'
        || !SHA256.test(referenceProfileSha256)
      )
    ) {
      throw new Error('OPTIMIZATION_REVIEW_REFERENCE_INVALID');
    }
    const now = new Date(this.clock());
    const reviewId = this.id();
    return transact(this.pool, async (client) => {
      const parent = (await client.query(
        `SELECT r.request_id, r.state, r.shop_code, r.plan, r.result,
                e.state AS review_state
           FROM workflow_platform.request r
           LEFT JOIN workflow_platform.optimization_review e
             ON e.request_id = r.request_id
          WHERE r.request_id = $1
          FOR UPDATE OF r`,
        [request],
      )).rows[0];
      if (!parent) throw new Error('OPTIMIZATION_REVIEW_REQUEST_NOT_FOUND');
      const acceptedSubmission = (
        (
          parent.state === 'running'
        )
        || (
          parent.state === 'outcome_unknown'
          && parent.result?.send_kind === 'accepted'
          && parent.result?.send_api_code === 0
          && parent.result?.submission_state === 'accepted'
        )
      );
      if (
        (
          parent.state !== 'succeeded'
          && !acceptedSubmission
        )
        || parent.shop_code !== storeCode
        || (
          parent.state === 'succeeded'
          && parent.result?.platform_review_pending !== true
        )
      ) {
        throw new Error('OPTIMIZATION_REVIEW_REQUEST_NOT_PENDING');
      }
      if (
        parent.plan?.proposalSha256 !== proposalSha256
        || (parent.plan?.referenceProfileSha256 ?? null)
          !== referenceProfileSha256
      ) {
        throw new Error('OPTIMIZATION_REVIEW_PLAN_MISMATCH');
      }
      if (parent.review_state) {
        const existing = (await client.query(
          `SELECT review_id, expected_body_sha256
             FROM workflow_platform.optimization_review
            WHERE request_id = $1`,
          [request],
        )).rows[0];
        if (existing.expected_body_sha256 !== bodySha) {
          throw new Error('OPTIMIZATION_REVIEW_CONFLICT');
        }
        return {
          reviewId: existing.review_id,
          duplicate: true,
          state: parent.review_state,
          externalWrites: 0,
        };
      }
      await client.query(
        `INSERT INTO workflow_platform.optimization_review (
             review_id, request_id, store_code, product_id,
             expected_body, expected_body_sha256, proposal_sha256,
             reference_profile_sha256, state, next_check_at,
             created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, 'pending', $9, $9, $9)`,
        [
          reviewId,
          request,
          storeCode,
          productId,
          JSON.stringify(body),
          bodySha,
          proposalSha256,
          referenceProfileSha256,
          now,
        ],
      );
      return {
        reviewId,
        duplicate: false,
        state: 'pending',
        externalWrites: 0,
      };
    });
  }

  async claimNext({ workerId, leaseSeconds = 120 } = {}) {
    if (typeof workerId !== 'string' || !WORKER_ID.test(workerId)) {
      throw new Error('OPTIMIZATION_REVIEW_WORKER_INVALID');
    }
    if (
      !Number.isSafeInteger(leaseSeconds)
      || leaseSeconds < 30
      || leaseSeconds > 900
    ) {
      throw new Error('OPTIMIZATION_REVIEW_LEASE_INVALID');
    }
    const now = new Date(this.clock());
    const leaseToken = this.id();
    const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);
    return transact(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT *
           FROM workflow_platform.optimization_review
          WHERE state = 'pending'
            AND next_check_at <= $1
            AND (lease_token IS NULL OR lease_expires_at <= $1)
          ORDER BY next_check_at, review_id
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
        [now],
      )).rows[0];
      if (!row) return null;
      await client.query(
        `UPDATE workflow_platform.optimization_review
            SET lease_token = $2,
                lease_owner = $3,
                lease_expires_at = $4,
                check_count = check_count + 1,
                updated_at = $1
          WHERE review_id = $5`,
        [now, leaseToken, workerId, leaseExpiresAt, row.review_id],
      );
      return {
        reviewId: row.review_id,
        requestId: row.request_id,
        storeCode: row.store_code,
        productId: row.product_id,
        expectedBody: row.expected_body,
        createdAt: row.created_at,
        leaseToken,
        checkCount: row.check_count + 1,
      };
    });
  }

  async finishPublished({ reviewId, leaseToken }) {
    const id = checkedUuid(reviewId, 'review_id');
    const token = checkedUuid(leaseToken, 'lease_token');
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.optimization_review
          SET state = 'published',
              lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
              last_checked_at = $3, last_error_code = NULL,
              published_at = $3, finished_at = $3, updated_at = $3
        WHERE review_id = $1 AND state = 'pending' AND lease_token = $2`,
      [id, token, now],
    );
    if (result.rowCount !== 1) {
      throw new Error('OPTIMIZATION_REVIEW_LEASE_INACTIVE');
    }
    return { reviewId: id, state: 'published', externalWrites: 0 };
  }

  async defer({
    reviewId,
    leaseToken,
    errorCode,
    nextCheckAt = null,
  }) {
    const id = checkedUuid(reviewId, 'review_id');
    const token = checkedUuid(leaseToken, 'lease_token');
    if (!ERROR_CODE.test(errorCode)) {
      throw new Error('OPTIMIZATION_REVIEW_ERROR_INVALID');
    }
    const now = new Date(this.clock());
    const due = nextCheckAt instanceof Date
      ? nextCheckAt
      : new Date(now.getTime() + this.checkIntervalMs);
    const result = await this.pool.query(
      `UPDATE workflow_platform.optimization_review
          SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
              next_check_at = $3, last_checked_at = $4,
              last_error_code = $5, updated_at = $4
        WHERE review_id = $1 AND state = 'pending' AND lease_token = $2`,
      [id, token, due, now, errorCode],
    );
    if (result.rowCount !== 1) {
      throw new Error('OPTIMIZATION_REVIEW_LEASE_INACTIVE');
    }
    return { reviewId: id, state: 'pending', nextCheckAt: due };
  }

  async expire({
    reviewId,
    leaseToken,
    errorCode = 'OPTIMIZATION_REVIEW_TIMEOUT',
  }) {
    const id = checkedUuid(reviewId, 'review_id');
    const token = checkedUuid(leaseToken, 'lease_token');
    if (!ERROR_CODE.test(errorCode)) {
      throw new Error('OPTIMIZATION_REVIEW_ERROR_INVALID');
    }
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.optimization_review
          SET state = 'expired',
              lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
              last_checked_at = $3, last_error_code = $4,
              finished_at = $3, updated_at = $3
        WHERE review_id = $1 AND state = 'pending' AND lease_token = $2`,
      [id, token, now, errorCode],
    );
    if (result.rowCount !== 1) {
      throw new Error('OPTIMIZATION_REVIEW_LEASE_INACTIVE');
    }
    return { reviewId: id, state: 'expired', externalWrites: 0 };
  }

  async reconcileNext({
    workerId,
    readProduct,
    leaseSeconds = 120,
  } = {}) {
    if (typeof readProduct !== 'function') {
      throw new Error('Optimization review reader required');
    }
    const claim = await this.claimNext({ workerId, leaseSeconds });
    if (!claim) return null;
    const now = new Date(this.clock());
    const deadline = new Date(
      new Date(claim.createdAt).getTime() + this.reviewWindowMs,
    );
    let product;
    try {
      product = await readProduct({
        storeCode: claim.storeCode,
        productId: claim.productId,
      });
    } catch {
      if (now >= deadline) {
        return this.expire({
          reviewId: claim.reviewId,
          leaseToken: claim.leaseToken,
          errorCode: 'OPTIMIZATION_REVIEW_READ_FAILED_EXPIRED',
        });
      }
      return this.defer({
        reviewId: claim.reviewId,
        leaseToken: claim.leaseToken,
        errorCode: 'OPTIMIZATION_REVIEW_READ_FAILED',
        nextCheckAt: new Date(Math.min(
          deadline.getTime(),
          now.getTime() + this.checkIntervalMs,
        )),
      });
    }
    if (matchesExpected(claim.expectedBody, product)) {
      return this.finishPublished({
        reviewId: claim.reviewId,
        leaseToken: claim.leaseToken,
      });
    }
    if (now >= deadline) {
      return this.expire({
        reviewId: claim.reviewId,
        leaseToken: claim.leaseToken,
      });
    }
    return this.defer({
      reviewId: claim.reviewId,
      leaseToken: claim.leaseToken,
      errorCode: 'OPTIMIZATION_REVIEW_NOT_VISIBLE_YET',
      nextCheckAt: new Date(Math.min(
        deadline.getTime(),
        now.getTime() + this.checkIntervalMs,
      )),
    });
  }

  async recoverExpiredLeases() {
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.optimization_review
          SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
              next_check_at = $1, updated_at = $1
        WHERE state = 'pending'
          AND lease_token IS NOT NULL
          AND lease_expires_at <= $1`,
      [now],
    );
    return { recovered: result.rowCount, externalWrites: 0 };
  }

  async markRejected({ reviewId, errorCode = 'PLATFORM_REVIEW_REJECTED' }) {
    const id = checkedUuid(reviewId, 'review_id');
    if (!ERROR_CODE.test(errorCode)) {
      throw new Error('OPTIMIZATION_REVIEW_ERROR_INVALID');
    }
    const now = new Date(this.clock());
    const result = await this.pool.query(
      `UPDATE workflow_platform.optimization_review
          SET state = 'rejected', last_error_code = $2,
              finished_at = $3, updated_at = $3
        WHERE review_id = $1
          AND state = 'pending'
          AND lease_token IS NULL`,
      [id, errorCode, now],
    );
    if (result.rowCount !== 1) {
      throw new Error('OPTIMIZATION_REVIEW_NOT_PENDING');
    }
    return { reviewId: id, state: 'rejected', externalWrites: 0 };
  }

  async recordProductAuditWebhook({
    notificationId,
    eventType,
    shopId,
    productId,
    auditStatus,
    updateTime = null,
  }) {
    if (
      typeof notificationId !== 'string'
      || !/^[A-Za-z0-9_.:-]{3,200}$/.test(notificationId)
      || eventType !== 37
      || typeof shopId !== 'string'
      || !/^\d{1,30}$/.test(shopId)
      || typeof productId !== 'string'
      || !PRODUCT_ID.test(productId)
      || !['NONE', 'AUDITING', 'FAILED', 'PRE_APPROVED', 'APPROVED']
        .includes(auditStatus)
      || (
        updateTime !== null
        && (!Number.isSafeInteger(updateTime) || updateTime < 0)
      )
    ) {
      throw new Error('OPTIMIZATION_AUDIT_WEBHOOK_EVENT_INVALID');
    }
    const now = new Date(this.clock());
    return transact(this.pool, async (client) => {
      const inserted = (await client.query(
        `INSERT INTO workflow_platform.product_audit_webhook (
             notification_id, event_type, shop_id, product_id,
             audit_status, update_time, received_at, processed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (notification_id) DO NOTHING`,
        [
          notificationId,
          eventType,
          shopId,
          productId,
          auditStatus,
          updateTime,
          now,
        ],
      )).rowCount;
      if (inserted !== 1) {
        return {
          duplicate: true,
          state: 'ignored',
          automaticRetry: false,
          externalWrites: 0,
        };
      }
      const shop = (await client.query(
        `SELECT shop_code
           FROM meta.authorized_shop
          WHERE shop_id = $1`,
        [shopId],
      )).rows[0];
      if (!shop) {
        return {
          duplicate: false,
          state: 'ignored',
          automaticRetry: false,
          externalWrites: 0,
        };
      }
      const review = (await client.query(
        `SELECT review_id, state
           FROM workflow_platform.optimization_review
          WHERE store_code = $1
            AND product_id = $2
            AND state = 'pending'
          FOR UPDATE`,
        [shop.shop_code, productId],
      )).rows[0];
      if (!review) {
        return {
          duplicate: false,
          state: 'ignored',
          automaticRetry: false,
          externalWrites: 0,
        };
      }
      if (auditStatus === 'FAILED') {
        await client.query(
          `UPDATE workflow_platform.optimization_review
              SET state = 'rejected',
                  lease_token = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  last_error_code = 'PLATFORM_AUDIT_FAILED',
                  finished_at = $2,
                  updated_at = $2
            WHERE review_id = $1
              AND state = 'pending'`,
          [review.review_id, now],
        );
        return {
          reviewId: review.review_id,
          duplicate: false,
          state: 'rejected',
          automaticRetry: false,
          externalWrites: 0,
        };
      }
      if (auditStatus === 'APPROVED' || auditStatus === 'PRE_APPROVED') {
        await client.query(
          `UPDATE workflow_platform.optimization_review
              SET next_check_at = $2,
                  last_error_code = $3,
                  updated_at = $2
            WHERE review_id = $1
              AND state = 'pending'`,
          [
            review.review_id,
            now,
            auditStatus === 'APPROVED'
              ? 'PLATFORM_AUDIT_APPROVED_READBACK_REQUIRED'
              : 'PLATFORM_AUDIT_PRE_APPROVED_READBACK_REQUIRED',
          ],
        );
      }
      return {
        reviewId: review.review_id,
        duplicate: false,
        state: 'pending',
        auditStatus,
        automaticRetry: false,
        externalWrites: 0,
      };
    });
  }

  async status() {
    const rows = (await this.pool.query(
      `SELECT state, count(*)::int AS reviews
         FROM workflow_platform.optimization_review
        GROUP BY state
        ORDER BY state`,
    )).rows;
    return {
      states: Object.fromEntries(
        rows.map((row) => [row.state, Number(row.reviews)]),
      ),
      externalWrites: 0,
    };
  }
}

export class OptimizationReviewWorker {
  constructor({ service, productClient, maximumPerRun = 20 }) {
    if (!service || typeof service.reconcileNext !== 'function') {
      throw new Error('Optimization review worker requires service');
    }
    if (
      !productClient
      || typeof productClient.getProductDetail !== 'function'
    ) {
      throw new Error('Optimization review worker requires product client');
    }
    if (
      !Number.isSafeInteger(maximumPerRun)
      || maximumPerRun < 1
      || maximumPerRun > 100
    ) {
      throw new Error('Optimization review worker batch invalid');
    }
    this.service = service;
    this.productClient = productClient;
    this.maximumPerRun = maximumPerRun;
  }

  async runOnce({ workerId = `optimization-review-${process.pid}` } = {}) {
    const recovered = await this.service.recoverExpiredLeases();
    const results = [];
    for (let index = 0; index < this.maximumPerRun; index += 1) {
      const result = await this.service.reconcileNext({
        workerId,
        readProduct: ({ storeCode, productId }) => (
          this.productClient.getProductDetail({ storeCode, productId })
        ),
      });
      if (!result) break;
      results.push(result);
    }
    return {
      recoveredLeases: recovered.recovered,
      inspected: results.length,
      published: results.filter((item) => item.state === 'published').length,
      pending: results.filter((item) => item.state === 'pending').length,
      expired: results.filter((item) => item.state === 'expired').length,
      externalWrites: 0,
    };
  }
}
