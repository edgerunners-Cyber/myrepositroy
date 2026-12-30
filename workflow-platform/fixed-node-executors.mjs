import crypto from 'node:crypto';

const NODE_TOOL = Object.freeze({
  'listing.product.draft.create': 'tiktok.product.create',
  'listing.product.attributes.set': 'tiktok.product.partial_edit',
  'listing.product.price.set': 'tiktok.product.price.update',
  'listing.product.inventory.set': 'tiktok.product.inventory.update',
  'listing.product.submit': 'tiktok.product.activate',
  'listing.product.activate': 'tiktok.product.activate',
  'listing.product.deactivate': 'tiktok.product.deactivate',
});

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
}

function responseSha256(responseBytes) {
  if (!Buffer.isBuffer(responseBytes) && !(responseBytes instanceof Uint8Array)) {
    return null;
  }
  return crypto.createHash('sha256').update(responseBytes).digest('hex');
}

function exactPlan(claim, expectedTool) {
  const plan = claim?.plan;
  if (
    !plainObject(plan)
    || Object.keys(plan).some(
      (key) => !['toolName', 'toolPlan'].includes(key),
    )
    || plan.toolName !== expectedTool
    || !plainObject(plan.toolPlan)
    || plan.toolPlan.storeCode !== claim.shopCode
  ) {
    return null;
  }
  return plan;
}

export class FixedWorkflowNodeExecutor {
  constructor({ nodeCode, sender, readback }) {
    if (!NODE_TOOL[nodeCode]) {
      throw new Error(`Workflow node has no fixed executor: ${nodeCode}`);
    }
    if (!sender || typeof sender.send !== 'function') {
      throw new Error('Fixed workflow executor requires single-attempt sender');
    }
    if (!readback || typeof readback.read !== 'function') {
      throw new Error('Fixed workflow executor requires official readback');
    }
    this.nodeCode = nodeCode;
    this.toolName = NODE_TOOL[nodeCode];
    this.sender = sender;
    this.readbackAdapter = readback;
  }

  async execute(claim) {
    if (claim?.nodeCode !== this.nodeCode) {
      return {
        outcome: 'blocked',
        errorCode: 'WORKFLOW_FIXED_NODE_MISMATCH',
        result: {
          workflow_outcome: 'blocked',
          tool_name: this.toolName,
        },
      };
    }
    const frozen = exactPlan(claim, this.toolName);
    if (!frozen) {
      return {
        outcome: 'blocked',
        errorCode: 'WORKFLOW_FIXED_PLAN_NOT_FROZEN',
        result: {
          workflow_outcome: 'blocked',
          tool_name: this.toolName,
        },
      };
    }
    const sent = await this.sender.send({
      toolName: this.toolName,
      plan: frozen.toolPlan,
    });
    if (!plainObject(sent) || typeof sent.kind !== 'string') {
      return {
        outcome: 'outcome_unknown',
        errorCode: 'WORKFLOW_SENDER_RESULT_INVALID',
        result: {
          workflow_outcome: 'outcome_unknown',
          tool_name: this.toolName,
        },
      };
    }
    const responseHash = responseSha256(sent.responseBytes);
    const result = {
      workflow_outcome: sent.kind === 'accepted'
        ? 'succeeded'
        : sent.kind === 'rejected'
          ? 'blocked'
          : 'outcome_unknown',
      tool_name: this.toolName,
      send_kind: safeCode(sent.kind, 'unknown'),
      ...(responseHash ? { response_sha256: responseHash } : {}),
    };
    if (sent.kind === 'accepted') {
      return {
        outcome: 'succeeded',
        result,
        sent,
        toolName: this.toolName,
        toolPlan: frozen.toolPlan,
      };
    }
    if (sent.kind === 'rejected') {
      return {
        outcome: 'blocked',
        errorCode: safeCode(
          sent.errorCode,
          'WORKFLOW_SENDER_REJECTED',
        ),
        result,
      };
    }
    return {
      outcome: 'outcome_unknown',
      errorCode: safeCode(
        sent.errorCode,
        'WORKFLOW_SENDER_OUTCOME_UNKNOWN',
      ),
      result,
    };
  }

  async readback({ request, execution }) {
    if (
      request?.nodeCode !== this.nodeCode
      || execution?.outcome !== 'succeeded'
      || execution?.toolName !== this.toolName
    ) {
      return { confirmed: false };
    }
    return this.readbackAdapter.read({
      toolName: this.toolName,
      plan: execution.toolPlan,
      sent: execution.sent,
    });
  }
}

export function createFixedListingExecutors({ sender, readback }) {
  return Object.freeze(Object.fromEntries(
    Object.keys(NODE_TOOL).map((nodeCode) => [
      nodeCode,
      new FixedWorkflowNodeExecutor({ nodeCode, sender, readback }),
    ]),
  ));
}

export const FIXED_LISTING_NODE_TOOL_MAP = NODE_TOOL;
