import {
  excelPlanningResultToRequests,
} from './intake-adapters.mjs';

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

export function prepareTapIntakeRequests({
  workflowRun,
  resultDocument,
  authorizedShopCodes,
  actorId = null,
}) {
  if (!plainObject(workflowRun) || workflowRun.workflowCode !== 'tap_link_export') {
    throw new Error('TAP intake runtime result invalid');
  }
  if (!(authorizedShopCodes instanceof Set)) {
    throw new Error('TAP intake authorized stores invalid');
  }
  const converted = excelPlanningResultToRequests({
    workflowCode: 'tap_link_export',
    runtimeResult: {
      runId: workflowRun.runId,
      inputSha256: workflowRun.inputSha256,
    },
    resultDocument,
    ruleVersion: workflowRun.ruleVersion,
  });
  const requests = [];
  const blocked = [...converted.blocked];
  for (const item of converted.requests) {
    const shopCode = item.request.shop_code;
    if (!authorizedShopCodes.has(shopCode)) {
      blocked.push({
        shop_code: shopCode,
        product_id: item.request.payload?.product_id ?? null,
        reason: 'shop_not_authorized',
      });
      continue;
    }
    requests.push({
      ...item,
      actorId,
    });
  }
  return {
    schemaVersion: 'tap-intake-requests.v1',
    workflowCode: 'tap_link_export',
    runId: workflowRun.runId,
    inputSha256: workflowRun.inputSha256,
    resultSha256: workflowRun.resultSha256,
    ruleVersion: converted.ruleVersion,
    mappingVersion: converted.mappingVersion,
    requestCount: requests.length,
    blockedCount: blocked.length,
    requests,
    blocked,
    externalWrites: 0,
    executionAuthority: 'none',
  };
}
