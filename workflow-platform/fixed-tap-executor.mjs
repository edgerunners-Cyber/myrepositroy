import crypto from 'node:crypto';

import {
  TAP_PROMOTION_LINK_TOOL,
  validateTapPromotionLinkPlan,
} from '../tool-factory/tap-affiliate-adapter.mjs';
import { sha256Json } from './catalog.mjs';

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function responseSha256(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return null;
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
}

function exactPlan(claim) {
  if (
    claim?.nodeCode !== 'tap.link.generate'
    || !plainObject(claim.plan)
    || typeof claim.planSha256 !== 'string'
    || sha256Json(claim.plan) !== claim.planSha256
  ) {
    return null;
  }
  try {
    return validateTapPromotionLinkPlan(claim.plan);
  } catch {
    return null;
  }
}

export class FixedTapLinkExecutor {
  constructor({
    sender,
    verifier,
    encryptedStore = null,
    pool = null,
    clock = () => new Date(),
  }) {
    if (!sender || typeof sender.send !== 'function') {
      throw new Error('TAP executor requires single-attempt sender');
    }
    if (!verifier || typeof verifier.read !== 'function') {
      throw new Error('TAP executor requires official response verifier');
    }
    this.sender = sender;
    this.verifier = verifier;
    this.encryptedStore = encryptedStore;
    this.pool = pool;
    this.clock = clock;
  }

  async execute(claim) {
    const plan = exactPlan(claim);
    if (!plan) {
      return {
        outcome: 'blocked',
        errorCode: 'TAP_LINK_PLAN_NOT_FROZEN',
        result: {
          workflow_outcome: 'blocked',
          tool_name: TAP_PROMOTION_LINK_TOOL,
        },
      };
    }
    if (
      !this.encryptedStore
      || !this.pool
      || typeof this.encryptedStore.save !== 'function'
    ) {
      return {
        outcome: 'blocked',
        errorCode: 'TAP_ENCRYPTED_OUTPUT_NOT_CONFIGURED',
        result: {
          workflow_outcome: 'blocked',
          tool_name: TAP_PROMOTION_LINK_TOOL,
        },
      };
    }
    const sent = await this.sender.send({
      toolName: TAP_PROMOTION_LINK_TOOL,
      plan,
    });
    if (!plainObject(sent) || typeof sent.kind !== 'string') {
      return {
        outcome: 'outcome_unknown',
        errorCode: 'TAP_SENDER_RESULT_INVALID',
        result: {
          workflow_outcome: 'outcome_unknown',
          tool_name: TAP_PROMOTION_LINK_TOOL,
        },
      };
    }
    const responseHash = responseSha256(sent.responseBytes);
    const safeResult = {
      workflow_outcome: sent.kind === 'accepted'
        ? 'succeeded'
        : sent.kind === 'rejected'
          ? 'blocked'
          : 'outcome_unknown',
      tool_name: TAP_PROMOTION_LINK_TOOL,
      send_kind: safeCode(sent.kind, 'unknown'),
      product_id: plan.productId,
      campaign_id: plan.campaignId,
      source_row_id: plan.sourceRowId,
      ...(responseHash ? { response_sha256: responseHash } : {}),
    };
    if (sent.kind === 'rejected') {
      return {
        outcome: 'blocked',
        errorCode: safeCode(sent.errorCode, 'TAP_LINK_WRITE_REJECTED'),
        result: safeResult,
      };
    }
    if (sent.kind !== 'accepted') {
      return {
        outcome: 'outcome_unknown',
        errorCode: safeCode(
          sent.errorCode,
          'TAP_LINK_OUTCOME_UNKNOWN',
        ),
        result: safeResult,
      };
    }
    return {
      outcome: 'succeeded',
      result: safeResult,
      sent,
      toolName: TAP_PROMOTION_LINK_TOOL,
      toolPlan: plan,
      delivery: {
        targetRecordId: claim.sourceKind === 'feishu_bitable'
          ? plan.sourceRowId
          : null,
        safeFields: {
          'Request State': 'succeeded',
          'Product ID': plan.productId,
          'Campaign ID': plan.campaignId,
          'TAP Link': '[encrypted]',
        },
      },
    };
  }

  async readback({ request, execution }) {
    if (
      request?.nodeCode !== 'tap.link.generate'
      || execution?.outcome !== 'succeeded'
      || execution?.toolName !== TAP_PROMOTION_LINK_TOOL
      || !plainObject(execution.toolPlan)
    ) {
      return { confirmed: false };
    }
    const checked = this.verifier.read({
      toolName: TAP_PROMOTION_LINK_TOOL,
      plan: execution.toolPlan,
      sent: execution.sent,
    });
    if (checked?.confirmed !== true || !checked.rawBytes) {
      return { confirmed: false };
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const saved = await this.encryptedStore.save(client, {
        sourceDomain: 'tool_response',
        sourceAccountRef: `tap:${execution.toolPlan.shopCode}`,
        dataset: 'tap.link.generate.official_response',
        operationId: 'affiliate.promotion_link.generate',
        sourceRef: request.requestId,
        fetchedAt: new Date(this.clock()).toISOString(),
        bytes: checked.rawBytes,
      });
      await client.query('COMMIT');
      execution.result.encrypted_result_ref = saved.payloadId;
      execution.result.link_result = 'encrypted';
      return {
        confirmed: true,
        payload: {
          tool_name: TAP_PROMOTION_LINK_TOOL,
          proof: 'official_write_response',
          encrypted_result_ref: saved.payloadId,
          link_sha256: checked.payload.link_sha256,
        },
        rawBytes: checked.rawBytes,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve encrypted result persistence failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

export function createFixedTapExecutors(options) {
  return Object.freeze({
    'tap.link.generate': new FixedTapLinkExecutor(options),
  });
}
