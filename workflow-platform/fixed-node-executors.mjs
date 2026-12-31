import crypto from 'node:crypto';

const RESERVATION_OWNER =
  /^sku-reservation:[A-Za-z0-9-]{8,80}:\d{1,6}$/;

const NODE_TOOL = Object.freeze({
  'listing.image.upload': 'tiktok.product.image.upload',
  'listing.product.draft.create': 'tiktok.product.create',
  'listing.product.attributes.set': 'tiktok.product.partial_edit',
  'listing.product.price.set': 'tiktok.product.price.update',
  'listing.product.inventory.set': 'tiktok.product.inventory.update',
  'listing.product.submit': 'tiktok.product.activate',
  'listing.product.activate': 'tiktok.product.activate',
  'listing.product.deactivate': 'tiktok.product.deactivate',
  'listing.product.delete': 'tiktok.product.delete',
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
  const allowedKeys = claim?.nodeCode === 'listing.product.draft.create'
    ? ['toolName', 'toolPlan', 'reservationOwner']
    : ['toolName', 'toolPlan'];
  if (
    !plainObject(plan)
    || Object.keys(plan).some(
      (key) => !allowedKeys.includes(key),
    )
    || plan.toolName !== expectedTool
    || !plainObject(plan.toolPlan)
    || plan.toolPlan.storeCode !== claim.shopCode
    || (
      claim.nodeCode === 'listing.product.draft.create'
      && (
        typeof plan.reservationOwner !== 'string'
        || !RESERVATION_OWNER.test(plan.reservationOwner)
      )
    )
  ) {
    return null;
  }
  return plan;
}

export class FixedWorkflowNodeExecutor {
  constructor({
    nodeCode,
    sender,
    readback,
    skuRegistry = null,
    presaleRegistry = null,
    encryptedStore = null,
    pool = null,
    clock = () => new Date(),
  }) {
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
    this.skuRegistry = skuRegistry;
    this.presaleRegistry = presaleRegistry;
    this.encryptedStore = encryptedStore;
    this.pool = pool;
    this.clock = clock;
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
    if (
      this.nodeCode === 'listing.product.draft.create'
      && (
        !this.skuRegistry
        || typeof this.skuRegistry.confirmBinding !== 'function'
      )
    ) {
      return {
        outcome: 'blocked',
        errorCode: 'SKU_IDENTITY_REGISTRY_NOT_CONFIGURED',
        result: {
          workflow_outcome: 'blocked',
          tool_name: this.toolName,
        },
      };
    }
    if (
      this.nodeCode === 'listing.product.draft.create'
      && frozen.toolPlan.body?.skus?.some((sku) => sku?.pre_sale)
      && (
        !this.presaleRegistry
        || typeof this.presaleRegistry.registerCreated !== 'function'
      )
    ) {
      return {
        outcome: 'blocked',
        errorCode: 'LISTING_PRESALE_REGISTRY_NOT_CONFIGURED',
        result: {
          workflow_outcome: 'blocked',
          tool_name: this.toolName,
        },
      };
    }
    if (
      this.nodeCode === 'listing.image.upload'
      && (
        !this.encryptedStore
        || !this.pool
        || typeof this.encryptedStore.save !== 'function'
      )
    ) {
      return {
        outcome: 'blocked',
        errorCode: 'WORKFLOW_ENCRYPTED_OUTPUT_NOT_CONFIGURED',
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
    const checked = await this.readbackAdapter.read({
      toolName: this.toolName,
      plan: execution.toolPlan,
      sent: execution.sent,
    });
    if (
      checked?.confirmed === true
      && this.nodeCode === 'listing.product.draft.create'
    ) {
      const productId = String(checked?.payload?.product_id ?? '');
      if (!/^\d{1,30}$/.test(productId)) {
        throw Object.assign(new Error('SKU binding product id missing'), {
          code: 'SKU_IDENTITY_PRODUCT_ID_INVALID',
        });
      }
      await this.skuRegistry.confirmBinding({
        reservationOwner: request.plan.reservationOwner,
        productId,
      });
      const presale = await this.presaleRegistry?.registerCreated({
        requestId: request.requestId,
        productId,
        storeCode: request.plan.toolPlan.storeCode,
        plan: request.plan.toolPlan,
      });
      if (presale?.registered === true) {
        execution.result.presale_renewal_id = presale.renewalId;
        execution.result.presale_next_due_at = presale.nextDueAt;
      }
    }
    if (
      checked?.confirmed === true
      && this.nodeCode === 'listing.image.upload'
    ) {
      if (!checked.rawBytes) {
        throw Object.assign(new Error('Image upload response missing'), {
          code: 'WORKFLOW_IMAGE_RESPONSE_MISSING',
        });
      }
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const saved = await this.encryptedStore.save(client, {
          sourceDomain: 'tool_response',
          sourceAccountRef: `shop:${request.plan.toolPlan.storeCode}`,
          dataset: 'listing.image.upload.official_response',
          operationId: 'image.upload.response',
          sourceRef: request.requestId,
          fetchedAt: new Date(this.clock()).toISOString(),
          bytes: checked.rawBytes,
        });
        await client.query('COMMIT');
        execution.result.encrypted_result_ref = saved.payloadId;
        execution.result.image_result = 'encrypted';
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve encrypted image response failure.
        }
        throw error;
      } finally {
        client.release();
      }
    }
    return checked;
  }
}

export function createFixedListingExecutors({
  sender,
  readback,
  skuRegistry = null,
  presaleRegistry = null,
  encryptedStore = null,
  pool = null,
  clock = () => new Date(),
}) {
  return Object.freeze(Object.fromEntries(
    Object.keys(NODE_TOOL).map((nodeCode) => [
      nodeCode,
      new FixedWorkflowNodeExecutor({
        nodeCode,
        sender,
        readback,
        skuRegistry,
        presaleRegistry,
        encryptedStore,
        pool,
        clock,
      }),
    ]),
  ));
}

export const FIXED_LISTING_NODE_TOOL_MAP = NODE_TOOL;
