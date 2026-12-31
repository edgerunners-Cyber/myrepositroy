import crypto from 'node:crypto';

import {
  PRODUCT_OPTIMIZATION_TOOL_NAME,
} from './product-link-optimization.mjs';

const SHA256 = /^[0-9a-f]{64}$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
}

function responseSha256(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return null;
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function responseFailureSummary(sent) {
  let payload;
  try {
    payload = Buffer.isBuffer(sent?.responseBytes)
      ? JSON.parse(sent.responseBytes.toString('utf8'))
      : null;
  } catch {
    payload = null;
  }
  const errors = Array.isArray(payload?.data?.errors)
    ? payload.data.errors
    : [];
  const codes = [...new Set(errors
    .map((item) => item?.code)
    .filter((code) => code !== null && code !== undefined)
    .map((code) => String(code).replace(/[^A-Za-z0-9_.:-]/g, '_'))
    .slice(0, 10))];
  const message = typeof payload?.message === 'string'
    ? payload.message
      .replace(/https?:\/\/\S+/giu, '[redacted-url]')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[redacted]')
      .replace(/token\s*=\s*\S+/giu, 'token=[redacted]')
      .replace(/signature\s*=\s*\S+/giu, 'signature=[redacted]')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 200)
    : null;
  return {
    send_api_code: Number.isInteger(sent?.apiCode) ? sent.apiCode : null,
    send_api_message: message || null,
    send_error_count: errors.length,
    send_error_codes: codes,
  };
}

function exactPlan(claim) {
  const plan = claim?.plan;
  if (
    claim?.nodeCode !== 'listing.optimization.publish'
    || !plainObject(plan)
    || Object.keys(plan).some(
      (key) => ![
        'toolName',
        'toolPlan',
        'proposalSha256',
        'referenceProfileSha256',
      ].includes(key),
    )
    || plan.toolName !== PRODUCT_OPTIMIZATION_TOOL_NAME
    || !plainObject(plan.toolPlan)
    || plan.toolPlan.storeCode !== claim.shopCode
    || typeof plan.proposalSha256 !== 'string'
    || !SHA256.test(plan.proposalSha256)
    || (
      plan.referenceProfileSha256 !== undefined
      && (
        typeof plan.referenceProfileSha256 !== 'string'
        || !SHA256.test(plan.referenceProfileSha256)
      )
    )
  ) {
    return null;
  }
  return plan;
}

export class FixedProductOptimizationExecutor {
  constructor({ sender, readback, reviewRegistrar = null }) {
    if (!sender || typeof sender.send !== 'function') {
      throw new Error('Product optimization executor requires sender');
    }
    if (!readback || typeof readback.read !== 'function') {
      throw new Error('Product optimization executor requires readback');
    }
    this.sender = sender;
    this.readbackAdapter = readback;
    this.reviewRegistrar = reviewRegistrar;
  }

  async execute(claim) {
    const plan = exactPlan(claim);
    if (!plan) {
      return {
        outcome: 'blocked',
        errorCode: 'PRODUCT_OPTIMIZATION_PLAN_NOT_FROZEN',
        result: {
          workflow_outcome: 'blocked',
          tool_name: PRODUCT_OPTIMIZATION_TOOL_NAME,
        },
      };
    }
    const sent = await this.sender.send({
      toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
      plan: plan.toolPlan,
    });
    if (!plainObject(sent) || typeof sent.kind !== 'string') {
      return {
        outcome: 'outcome_unknown',
        errorCode: 'PRODUCT_OPTIMIZATION_SENDER_RESULT_INVALID',
        result: {
          workflow_outcome: 'outcome_unknown',
          tool_name: PRODUCT_OPTIMIZATION_TOOL_NAME,
        },
      };
    }
    const hash = responseSha256(sent.responseBytes);
    const baseResult = {
      tool_name: PRODUCT_OPTIMIZATION_TOOL_NAME,
      proposal_sha256: plan.proposalSha256,
      ...responseFailureSummary(sent),
      ...(plan.referenceProfileSha256
        ? { reference_profile_sha256: plan.referenceProfileSha256 }
        : {}),
      send_kind: safeCode(sent.kind, 'unknown'),
      submission_state: sent.kind === 'accepted' ? 'accepted' : 'not_confirmed',
      publication_state: 'unverified',
      platform_review_pending: false,
      ...(hash ? { response_sha256: hash } : {}),
    };
    if (sent.kind === 'accepted') {
      return {
        outcome: 'succeeded',
        result: {
          ...baseResult,
          workflow_outcome: 'succeeded',
        },
        sent,
        toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
        toolPlan: plan.toolPlan,
      };
    }
    if (sent.kind === 'rejected') {
      return {
        outcome: 'blocked',
        errorCode: safeCode(
          sent.errorCode,
          'PRODUCT_OPTIMIZATION_REJECTED',
        ),
        result: {
          ...baseResult,
          workflow_outcome: 'blocked',
        },
      };
    }
    return {
      outcome: 'outcome_unknown',
      errorCode: safeCode(
        sent.errorCode,
        'PRODUCT_OPTIMIZATION_OUTCOME_UNKNOWN',
      ),
      result: {
        ...baseResult,
        workflow_outcome: 'outcome_unknown',
      },
    };
  }

  async readback({ request, execution }) {
    if (
      request?.nodeCode !== 'listing.optimization.publish'
      || execution?.outcome !== 'succeeded'
      || execution?.toolName !== PRODUCT_OPTIMIZATION_TOOL_NAME
    ) {
      return { confirmed: false };
    }
    const checked = await this.readbackAdapter.read({
      toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
      plan: execution.toolPlan,
      sent: execution.sent,
    });
    if (checked?.confirmed === true) {
      execution.result.publication_state =
        checked.payload?.publication_state ?? 'submitted';
      execution.result.platform_review_pending =
        checked.payload?.platform_review_pending === true;
      if (execution.result.platform_review_pending) {
        if (
          !this.reviewRegistrar
          || typeof this.reviewRegistrar.register !== 'function'
        ) {
          throw Object.assign(
            new Error('Optimization review registrar not configured'),
            { code: 'OPTIMIZATION_REVIEW_REGISTRAR_NOT_CONFIGURED' },
          );
        }
        try {
          await this.reviewRegistrar.register({
            requestId: request.requestId,
            storeCode: execution.toolPlan.storeCode,
            productId: execution.toolPlan.productId,
            expectedBody: execution.toolPlan.body,
            proposalSha256: request.plan.proposalSha256,
            referenceProfileSha256:
              request.plan.referenceProfileSha256 ?? null,
          });
          execution.result.review_tracking_registered = true;
        } catch {
          throw Object.assign(
            new Error('Optimization review registration failed'),
            { code: 'OPTIMIZATION_REVIEW_REGISTRATION_FAILED' },
          );
        }
      }
    }
    return checked;
  }
}

export function createProductOptimizationExecutors({
  sender,
  readback,
  reviewRegistrar = null,
}) {
  return Object.freeze({
    'listing.optimization.publish': new FixedProductOptimizationExecutor({
      sender,
      readback,
      reviewRegistrar,
    }),
  });
}
