import {
  getWorkflowNode,
  sha256Json,
  WORKFLOW_REQUEST_SCHEMA_VERSION,
} from './catalog.mjs';
import {
  FIELD_MAPPING_VERSION,
  isPendingRequestState,
  mapControlFields,
  mapListingPayload,
  mapTapPayload,
} from './field-mappings.mjs';
import { feishuRecordSnapshotSha256 } from './feishu-bitable-connector.mjs';

const SHOP_CODE = /^[A-Z0-9_-]{3,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const EXCEL_INTERNAL_METADATA = new Set([
  'Shop Code',
  '原始粘贴内容',
]);
const LISTING_NODE_TOOLS = Object.freeze({
  'listing.product.draft.create': 'tiktok.product.create',
  'listing.product.attributes.set': 'tiktok.product.partial_edit',
  'listing.product.price.set': 'tiktok.product.price.update',
  'listing.product.inventory.set': 'tiktok.product.inventory.update',
  'listing.product.submit': 'tiktok.product.activate',
  'listing.product.activate': 'tiktok.product.activate',
  'listing.product.deactivate': 'tiktok.product.deactivate',
  'listing.product.delete': 'tiktok.product.delete',
});
const DERIVABLE_LISTING_TOOLS = new Set([
  'listing.product.submit',
  'listing.product.activate',
  'listing.product.deactivate',
  'listing.product.delete',
]);

function safeRuleVersion(value) {
  if (
    typeof value !== 'string'
    || !value
    || value.length > 120
    || /[\r\n\0]/.test(value)
  ) {
    throw new Error('Workflow rule version invalid');
  }
  return value;
}

function listingNode(action) {
  const normalized = String(action ?? '').trim().toLowerCase();
  if (
    !normalized
    || ['draft', 'draft_create', 'create', '草稿', '创建草稿'].includes(normalized)
  ) {
    return 'listing.product.draft.create';
  }
  if (['edit', 'partial_edit', 'attributes', '编辑', '修改属性'].includes(normalized)) {
    return 'listing.product.attributes.set';
  }
  if (['price', 'price_update', 'update_price', '改价', '修改价格'].includes(normalized)) {
    return 'listing.product.price.set';
  }
  if (['inventory', 'inventory_update', 'update_inventory', '改库存', '修改库存'].includes(normalized)) {
    return 'listing.product.inventory.set';
  }
  if (['submit', 'listing', 'review', '提交上架', '提交审核'].includes(normalized)) {
    return 'listing.product.submit';
  }
  if (['activate', 'publish', '激活', '发布', '最终上架'].includes(normalized)) {
    return 'listing.product.activate';
  }
  if (['deactivate', 'unpublish', 'stop', '停用', '下架'].includes(normalized)) {
    return 'listing.product.deactivate';
  }
  if (['delete', 'remove', '删除'].includes(normalized)) {
    return 'listing.product.delete';
  }
  if (['retry_failed', 'exception', 'remediate', '失败补跑', '异常处理'].includes(normalized)) {
    return 'listing.exception.remediate';
  }
  return null;
}

function tapNode(action) {
  const normalized = String(action ?? '').trim().toLowerCase();
  if (!normalized || ['generate', 'generate_link', '生成', '生成链接'].includes(normalized)) {
    return 'tap.link.generate';
  }
  if (['retry_failed', 'exception', 'remediate', '失败补跑', '异常处理'].includes(normalized)) {
    return 'tap.exception.remediate';
  }
  if (['override_rate', 'rate_override', '修改佣金率', '佣金率覆盖'].includes(normalized)) {
    return 'tap.rate.override';
  }
  return null;
}

function requestEnvelope({
  workflowCode,
  nodeCode,
  source,
  ruleVersion,
  shopCode,
  payload,
}) {
  const canonical = {
    schema_version: WORKFLOW_REQUEST_SCHEMA_VERSION,
    workflow_code: workflowCode,
    node_code: nodeCode,
    source,
    rule_version: ruleVersion,
    shop_code: shopCode,
    payload,
  };
  return {
    ...canonical,
    idempotency_key: sha256Json({
      workflow_code: workflowCode,
      node_code: nodeCode,
      shop_code: shopCode,
      rule_version: ruleVersion,
      payload,
    }),
  };
}

function productImageRefs(product, artifacts) {
  const names = String(product?.['图片'] ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const byName = new Map();
  const images = [];
  const issues = [];
  artifacts.forEach((item, index) => {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.name !== 'string'
      || !item.name
      || typeof item.sha256 !== 'string'
      || !SHA256.test(item.sha256)
    ) {
      issues.push(`image_artifact_invalid:${index}`);
      return;
    }
    if (byName.has(item.name)) {
      issues.push(`image_artifact_duplicate:${index}`);
      return;
    }
    byName.set(item.name, item);
  });
  names.forEach((name, index) => {
    const artifact = byName.get(name);
    if (!artifact) {
      issues.push(`image_artifact_missing:${index}`);
      return;
    }
    images.push({
      sha256: artifact.sha256,
      object_key: `workflow-inputs/sha256/${artifact.sha256}`,
      use_case: 'MAIN_IMAGE',
      order: index,
    });
  });
  return { images, issues };
}

function safeMap(mapper, raw) {
  try {
    return {
      mapped: mapper(raw),
      blockedReason: null,
    };
  } catch {
    return {
      mapped: null,
      blockedReason: 'input_security_policy_blocked',
    };
  }
}

function listingActionIssues(nodeCode, payload) {
  if (nodeCode === 'listing.product.draft.create') return [];
  if (nodeCode === 'listing.product.price.set') {
    return [
      ...(payload.product_id ? [] : ['product_id_missing']),
      ...(payload.sku_price_lines ? [] : ['sku_price_missing']),
    ];
  }
  if (nodeCode === 'listing.product.inventory.set') {
    return [
      ...(payload.product_id ? [] : ['product_id_missing']),
      ...(payload.stock_lines ? [] : ['stock_lines_missing']),
    ];
  }
  if (nodeCode === 'listing.exception.remediate') {
    return payload.product_id || payload.product_name
      ? []
      : ['remediation_target_missing'];
  }
  return payload.product_id ? [] : ['product_id_missing'];
}

function exactTapPlan(plan, payload, recordId, shopCode) {
  if (
    !plan
    || typeof plan !== 'object'
    || Array.isArray(plan)
    || String(plan.productId ?? '') !== payload.product_id
    || String(plan.campaignId ?? '') !== String(payload.campaign_id ?? '')
    || plan.creatorCommissionRate !== payload.creator_commission_rate
    || String(plan.sourceRowId ?? recordId) !== recordId
    || plan.shopCode !== shopCode
    || typeof plan.region !== 'string'
    || !/^[A-Z]{2}$/u.test(plan.region)
    || typeof plan.categoryAssetCipher !== 'string'
    || !plan.categoryAssetCipher
    || plan.categoryAssetCipher.length > 500
  ) {
    return null;
  }
  return plan;
}

function exactListingToolPlan({
  nodeCode,
  shopCode,
  payload,
  suppliedPlans,
  recordId,
}) {
  const supplied = suppliedPlans instanceof Map
    ? suppliedPlans.get(recordId)
    : null;
  const toolName = supplied?.toolName
    ?? LISTING_NODE_TOOLS[nodeCode]
    ?? null;
  const toolPlan = supplied?.toolPlan
    ?? (DERIVABLE_LISTING_TOOLS.has(nodeCode)
      ? {
        storeCode: shopCode,
        productId: String(payload.product_id ?? ''),
      }
      : null);
  if (
    !toolName
    || !toolPlan
    || supplied
      && Object.keys(supplied).some(
        (key) => !['toolName', 'toolPlan'].includes(key),
      )
    || toolPlan.storeCode !== shopCode
    || (
      LISTING_NODE_TOOLS[nodeCode]
      && toolName !== LISTING_NODE_TOOLS[nodeCode]
    )
  ) {
    return null;
  }
  return {
    toolName,
    toolPlan,
  };
}

export function excelPlanningResultToRequests({
  workflowCode,
  runtimeResult,
  resultDocument,
  shopCodeDefault = null,
  ruleVersion = workflowCode === 'auto_listing'
    ? 'legacy-listing-20261217'
    : 'legacy-tap-links-20261218',
  mappingVersion = FIELD_MAPPING_VERSION,
}) {
  const checkedRule = safeRuleVersion(ruleVersion);
  if (
    !runtimeResult
    || typeof runtimeResult.runId !== 'string'
    || typeof runtimeResult.inputSha256 !== 'string'
    || !SHA256.test(runtimeResult.inputSha256)
    || resultDocument?.external_writes !== 0
    || resultDocument?.execution_authority !== 'none'
  ) {
    throw new Error('Excel planning result envelope invalid');
  }
  const requests = [];
  const blocked = [];
  if (workflowCode === 'auto_listing') {
    if (!Array.isArray(resultDocument.products)) {
      throw new Error('Excel planning products invalid');
    }
    const artifacts = Array.isArray(resultDocument.image_artifacts)
      ? resultDocument.image_artifacts
      : [];
    if (Array.isArray(resultDocument.blocked)) {
      resultDocument.blocked.forEach((item, index) => {
        blocked.push({
          index: Number.isSafeInteger(item?.row) ? item.row - 1 : index,
          reason: typeof item?.reason === 'string'
            ? item.reason
            : 'listing_plan_upstream_blocked',
        });
      });
    }
    for (const [index, product] of resultDocument.products.entries()) {
      const shopCode = String(product?.['Shop Code'] ?? shopCodeDefault ?? '');
      if (!SHOP_CODE.test(shopCode)) {
        blocked.push({ index, reason: 'shop_code_missing' });
        continue;
      }
      const imageResult = productImageRefs(product, artifacts);
      if (imageResult.issues.length > 0) {
        blocked.push({ index, reason: imageResult.issues[0] });
        continue;
      }
      const raw = { ...product, images: imageResult.images };
      for (const field of ['图片', ...EXCEL_INTERNAL_METADATA]) {
        delete raw[field];
      }
      const result = safeMap(mapListingPayload, raw);
      if (result.blockedReason) {
        blocked.push({ index, reason: result.blockedReason });
        continue;
      }
      if (result.mapped.issues.length > 0) {
        blocked.push({ index, reason: result.mapped.issues[0] });
        continue;
      }
      const rowSha256 = sha256Json({
        product: result.mapped.payload,
        shopCode,
      });
      requests.push({
        request: requestEnvelope({
          workflowCode,
          nodeCode: listingNode('draft_create'),
          source: {
            kind: 'excel',
            source_ref: `excel:${runtimeResult.inputSha256}:row:${index + 1}`,
            row_sha256: rowSha256,
            mapping_version: mappingVersion,
          },
          ruleVersion: checkedRule,
          shopCode,
          payload: result.mapped.payload,
        }),
        plan: null,
      });
    }
  } else if (workflowCode === 'tap_link_export') {
    if (!Array.isArray(resultDocument.candidates)) {
      throw new Error('Excel planning candidates invalid');
    }
    if (Array.isArray(resultDocument.blocked)) {
      resultDocument.blocked.forEach((item, index) => {
        blocked.push({
          index,
          product_id: typeof item?.product_id === 'string'
            ? item.product_id
            : null,
          record_id: typeof item?.record_id === 'string'
            ? item.record_id
            : null,
          shop_code: typeof item?.shop_code === 'string'
            ? item.shop_code
            : null,
          reason: typeof item?.reason === 'string'
            ? item.reason
            : 'tap_plan_upstream_blocked',
        });
      });
    }
    for (const [index, candidate] of resultDocument.candidates.entries()) {
      const plan = candidate?.plan;
      if (!plan || candidate?.state !== 'factory_plan_candidate') {
        blocked.push({ index, reason: 'tap_plan_candidate_invalid' });
        continue;
      }
      const shopCode = String(plan.shopCode ?? '');
      if (!SHOP_CODE.test(shopCode)) {
        blocked.push({ index, reason: 'shop_code_missing' });
        continue;
      }
      const payload = {
        product_id: String(plan.productId ?? ''),
        campaign_id: String(plan.campaignId ?? ''),
        creator_commission_rate: plan.creatorCommissionRate,
      };
      const result = safeMap(mapTapPayload, payload);
      if (result.blockedReason) {
        blocked.push({ index, reason: result.blockedReason });
        continue;
      }
      if (result.mapped.issues.length > 0) {
        blocked.push({ index, reason: result.mapped.issues[0] });
        continue;
      }
      if (!exactTapPlan(
        plan,
        result.mapped.payload,
        String(plan.sourceRowId ?? ''),
        shopCode,
      )) {
        blocked.push({ index, reason: 'tap_exact_plan_invalid' });
        continue;
      }
      const rowSha256 = sha256Json({ plan, workflowCode });
      requests.push({
        request: requestEnvelope({
          workflowCode,
          nodeCode: tapNode('generate'),
          source: {
            kind: 'excel',
            source_ref: `excel:${runtimeResult.inputSha256}:row:${index + 1}`,
            row_sha256: rowSha256,
            mapping_version: mappingVersion,
          },
          ruleVersion: checkedRule,
          shopCode,
          payload: result.mapped.payload,
        }),
        plan,
      });
    }
  } else {
    throw new Error(`Excel workflow intake unsupported: ${workflowCode}`);
  }
  return {
    requests,
    blocked,
    skipped: [],
    mappingVersion,
    ruleVersion: checkedRule,
    externalWrites: 0,
    executionAuthority: 'none',
  };
}

export function feishuRecordsToRequests({
  records,
  workflowCodeDefault = null,
  ruleVersion = 'legacy-workflow-rules',
  mappingVersion = FIELD_MAPPING_VERSION,
  exactTapPlans = new Map(),
  exactListingPlans = new Map(),
}) {
  if (!Array.isArray(records)) {
    throw new Error('Feishu intake records must be an array');
  }
  const checkedRule = safeRuleVersion(ruleVersion);
  const requests = [];
  const blocked = [];
  const skipped = [];
  for (const record of records) {
    if (
      !record
      || typeof record.recordId !== 'string'
      || !record.fields
      || typeof record.fields !== 'object'
    ) {
      blocked.push({ recordId: null, reason: 'feishu_record_invalid' });
      continue;
    }
    const control = mapControlFields(record.fields);
    if (!isPendingRequestState(control.requestState)) {
      skipped.push({
        recordId: record.recordId,
        reason: 'request_state_not_pending',
      });
      continue;
    }
    const workflowCode = control.workflowCode || workflowCodeDefault;
    if (!['auto_listing', 'tap_link_export'].includes(workflowCode)) {
      blocked.push({
        recordId: record.recordId,
        reason: 'workflow_code_invalid',
      });
      continue;
    }
    const shopCode = control.shopCode;
    if (
      !shopCode
      || !SHOP_CODE.test(shopCode)
    ) {
      blocked.push({
        recordId: record.recordId,
        reason: 'shop_code_invalid',
      });
      continue;
    }
    const nodeCode = workflowCode === 'auto_listing'
      ? listingNode(control.action)
      : tapNode(control.action);
    if (!nodeCode) {
      blocked.push({
        recordId: record.recordId,
        reason: 'workflow_action_invalid',
      });
      continue;
    }
    const result = safeMap(
      workflowCode === 'auto_listing'
        ? (raw) => mapListingPayload(raw, {
          requireListingDraftFields:
            nodeCode === 'listing.product.draft.create',
        })
        : mapTapPayload,
      record.fields,
    );
    if (result.blockedReason) {
      blocked.push({
        recordId: record.recordId,
        reason: result.blockedReason,
      });
      continue;
    }
    const mapped = result.mapped;
    const actionIssues = workflowCode === 'auto_listing'
      ? listingActionIssues(nodeCode, mapped.payload)
      : [];
    mapped.issues.push(...actionIssues);
    if (mapped.issues.length > 0) {
      blocked.push({
        recordId: record.recordId,
        reason: mapped.issues[0],
      });
      continue;
    }
    const rowSha256 = feishuRecordSnapshotSha256(record);
    const approvalRequired =
      getWorkflowNode(nodeCode).approvalPolicy === 'one_active_member';
    let plan = null;
    if (
      workflowCode === 'tap_link_export'
      && (
        approvalRequired
        || (
          exactTapPlans instanceof Map
          && exactTapPlans.has(record.recordId)
        )
      )
    ) {
      const supplied = exactTapPlans instanceof Map
        ? exactTapPlans.get(record.recordId)
        : null;
      plan = exactTapPlan(
        supplied,
        mapped.payload,
        record.recordId,
        shopCode,
      );
      if (!plan) {
        blocked.push({
          recordId: record.recordId,
          reason: 'tap_exact_plan_required',
        });
        continue;
      }
    } else if (workflowCode === 'auto_listing') {
      const needsFrozenPlan =
        approvalRequired
        || (
          exactListingPlans instanceof Map
          && exactListingPlans.has(record.recordId)
        );
      if (needsFrozenPlan) {
        plan = exactListingToolPlan({
          nodeCode,
          shopCode,
          payload: mapped.payload,
          suppliedPlans: exactListingPlans,
          recordId: record.recordId,
        });
        if (!plan) {
          blocked.push({
            recordId: record.recordId,
            reason: 'listing_exact_plan_invalid',
          });
          continue;
        }
      }
    }
    requests.push({
      request: requestEnvelope({
        workflowCode,
        nodeCode,
        source: {
          kind: 'feishu_bitable',
          source_ref: record.recordId,
          row_sha256: rowSha256,
          mapping_version: mappingVersion,
        },
        ruleVersion: checkedRule,
        shopCode,
        payload: mapped.payload,
      }),
      plan,
    });
  }
  return {
    requests,
    blocked,
    skipped,
    mappingVersion,
    ruleVersion: checkedRule,
    externalWrites: 0,
    executionAuthority: 'none',
  };
}
