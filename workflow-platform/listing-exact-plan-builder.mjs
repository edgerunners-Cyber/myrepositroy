import {
  validateWorkflowToolPlan,
} from '../tool-factory/workflow-official-adapters.mjs';

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

export async function freezeListingDraftPlans({
  payloadResult,
  skuRegistry,
  ownerRunId,
}) {
  if (
    !plainObject(payloadResult)
    || payloadResult.command !== 'listing.payload'
    || payloadResult.workflow_code !== 'auto_listing'
    || payloadResult.stage !== 'listing_exact_payload_frozen'
    || payloadResult.external_writes !== 0
    || payloadResult.execution_authority !== 'none'
    || !Array.isArray(payloadResult.products)
    || !Array.isArray(payloadResult.blocked)
  ) {
    throw new Error('LISTING_EXACT_PLAN_RESULT_INVALID');
  }
  if (
    !skuRegistry
    || typeof skuRegistry.reserveExactPayload !== 'function'
  ) {
    throw new Error('LISTING_EXACT_PLAN_SKU_REGISTRY_REQUIRED');
  }
  const plans = [];
  const blocked = payloadResult.blocked.map((item, index) => ({
    index: Number.isSafeInteger(item?.index) ? item.index : index,
    reason: typeof item?.reason === 'string'
      ? item.reason
      : 'upstream_plan_blocked',
  }));
  for (const product of payloadResult.products) {
    if (
      !plainObject(product)
      || !Number.isSafeInteger(product.index)
      || product.index < 0
      || typeof product.shop_code !== 'string'
      || typeof product.product_name !== 'string'
      || !plainObject(product.payload)
    ) {
      throw new Error('LISTING_EXACT_PLAN_PRODUCT_INVALID');
    }
    const toolPlanInput = {
      storeCode: product.shop_code,
      body: product.payload,
    };
    validateWorkflowToolPlan('tiktok.product.create', toolPlanInput);
    const reservation = await skuRegistry.reserveExactPayload({
      ownerRunId,
      productIndex: product.index,
      shopCode: product.shop_code,
      productName: product.product_name,
      payload: product.payload,
    });
    if (!reservation?.ok) {
      blocked.push({
        index: product.index,
        reason: reservation?.reason ?? 'sku_identity_conflict',
      });
      continue;
    }
    plans.push({
      index: product.index,
      plan: {
        toolName: 'tiktok.product.create',
        toolPlan: toolPlanInput,
        reservationOwner: reservation.reservationOwner,
      },
      warnings: Array.isArray(product.warnings)
        ? [...product.warnings]
        : [],
    });
  }
  plans.sort((left, right) => left.index - right.index);
  blocked.sort((left, right) => left.index - right.index);
  return {
    ok: blocked.length === 0,
    plans,
    blocked,
    externalWrites: 0,
    executionAuthority: 'none',
  };
}
