const ISSUE_DEFINITIONS = Object.freeze({
  quantity_mismatch: {
    priority: 'P1',
    title: '库存数量差异',
    action: '核对平台库存、WMS 当前库存和最近库存流水，人工确认后再生成调整草案。',
  },
  warehouse_scope_mismatch: {
    priority: 'P1',
    title: '仓库范围差异',
    action: '核对 SKU 的可售仓库权威范围，禁止在范围不一致时自动调拨或调平。',
  },
  unmapped_tiktok_sku: {
    priority: 'P2',
    title: '平台 SKU 未对应',
    action: '审查候选映射及证据；提议和批准必须分离。',
  },
  unmapped_wms_sku: {
    priority: 'P2',
    title: 'WMS SKU 未对应',
    action: '确认 WMS 商品身份和平台 SKU，缺失身份时不得猜测匹配。',
  },
  source_stale: {
    priority: 'P2',
    title: '来源数据过期',
    action: '先恢复最新来源，再继续对账和映射判断。',
  },
});

const PRIORITY_ORDER = Object.freeze({ P1: 1, P2: 2, P3: 3 });

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function nonNegativeInteger(value, label) {
  const normalized = Number(value ?? 0);
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return normalized;
}

function normalizeIssue(providerCode, issue, index) {
  if (!issue || typeof issue !== 'object' || Array.isArray(issue)) {
    throw new Error(`${providerCode} issue[${index}] invalid`);
  }
  const code = text(issue.result_code ?? issue.code, `${providerCode} issue code`);
  const count = nonNegativeInteger(
    issue.open_count ?? issue.count,
    `${providerCode} issue count`,
  );
  if (count === 0) return null;
  const definition = ISSUE_DEFINITIONS[code] ?? {
    priority: issue.severity === 'error' ? 'P1' : 'P2',
    title: code,
    action: '人工核对问题证据，禁止自动修复。',
  };
  const severity = issue.severity === 'error' ? 'error' : 'warning';
  return {
    work_item_id: `wms:${providerCode}:${code}`,
    provider_code: providerCode,
    kind: code,
    title: definition.title,
    priority: ['P1', 'P2', 'P3'].includes(issue.priority)
      ? issue.priority
      : definition.priority,
    severity,
    count,
    recommended_action: definition.action,
    requires_human_review: true,
    external_write_authorized: false,
  };
}

function normalizeProvider(provider, index) {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
    throw new Error(`provider[${index}] invalid`);
  }
  const providerCode = text(
    provider.provider_code ?? provider.providerCode,
    `provider[${index}].provider_code`,
  );
  const issues = (Array.isArray(provider.open_issues)
    ? provider.open_issues
    : Array.isArray(provider.issues)
      ? provider.issues
      : [])
    .map((issue, issueIndex) => normalizeIssue(providerCode, issue, issueIndex))
    .filter(Boolean);
  const mappings = provider.catalog_mappings ?? provider.mappings ?? {};
  const approvedMappings = nonNegativeInteger(
    mappings.approved ?? 0,
    `${providerCode} approved mappings`,
  );
  const proposedMappings = nonNegativeInteger(
    mappings.proposed ?? 0,
    `${providerCode} proposed mappings`,
  );
  if (proposedMappings > 0) {
    issues.push({
      work_item_id: `wms:${providerCode}:mapping_review`,
      provider_code: providerCode,
      kind: 'mapping_review',
      title: 'SKU 映射待审核',
      priority: 'P2',
      severity: 'warning',
      count: proposedMappings,
      recommended_action:
        '按候选证据逐项人工审核，禁止批量批准、猜配或自动生效。',
      requires_human_review: true,
      external_write_authorized: false,
    });
  }
  const approvedAuthorities = nonNegativeInteger(
    provider.approved_inventory_authorities ?? provider.inventory_authorities ?? 0,
    `${providerCode} approved inventory authorities`,
  );
  if (approvedAuthorities === 0) {
    issues.push({
      work_item_id: `wms:${providerCode}:inventory_authority`,
      provider_code: providerCode,
      kind: 'inventory_authority_missing',
      title: '缺少已批准库存权威',
      priority: 'P1',
      severity: 'error',
      count: 1,
      recommended_action:
        '先确认 Provider、账号、仓库和库存片段权威，再允许库存动作计划。',
      requires_human_review: true,
      external_write_authorized: false,
    });
  }
  const seen = new Set();
  const workItems = issues
    .filter((item) => {
      if (seen.has(item.work_item_id)) {
        throw new Error(`duplicate WMS work item: ${item.work_item_id}`);
      }
      seen.add(item.work_item_id);
      return true;
    })
    .sort(
      (left, right) =>
        PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
        || left.kind.localeCompare(right.kind)
        || left.work_item_id.localeCompare(right.work_item_id),
    );
  const differenceCount = nonNegativeInteger(
    provider.difference_count ?? 0,
    `${providerCode} difference count`,
  );
  const unmatchedCount = nonNegativeInteger(
    provider.unmatched_count ?? 0,
    `${providerCode} unmatched count`,
  );
  const actionCards = workItems.map((item) => ({
    card_id: `card:${item.work_item_id}`,
    provider_code: providerCode,
    priority: item.priority,
    title: item.title,
    count: item.count,
    action: item.recommended_action,
    status: 'open',
    decision: 'pending_human_review',
    external_execution_allowed: false,
  }));
  const blocked = workItems.some(
    (item) => item.severity === 'error' || item.kind === 'inventory_authority_missing',
  );
  return {
    provider_code: providerCode,
    status: blocked
      ? 'blocked_for_inventory_actions'
      : workItems.length > 0
        ? 'needs_review'
        : 'clear',
    summary: {
      difference_count: differenceCount,
      unmatched_count: unmatchedCount,
      approved_mappings: approvedMappings,
      proposed_mappings: proposedMappings,
      approved_inventory_authorities: approvedAuthorities,
      work_item_count: workItems.length,
    },
    work_items: workItems,
    action_cards: actionCards,
    mapping_review_packet: {
      approved: approvedMappings,
      proposed: proposedMappings,
      requires_human_review: proposedMappings > 0,
      automatic_approval_allowed: false,
      evidence_required_per_item: true,
    },
    guardrails: {
      provider_isolated: true,
      automatic_inventory_adjustment_allowed: false,
      automatic_mapping_approval_allowed: false,
      automatic_requeue_allowed: false,
      external_write_authorized: false,
    },
  };
}

export function buildWmsReconciliationPlan({ providers = [] } = {}) {
  if (!Array.isArray(providers)) {
    throw new Error('providers must be an array');
  }
  const normalized = providers.map(normalizeProvider).sort(
    (left, right) => left.provider_code.localeCompare(right.provider_code),
  );
  const providerCodes = new Set();
  for (const provider of normalized) {
    if (providerCodes.has(provider.provider_code)) {
      throw new Error(`duplicate WMS provider: ${provider.provider_code}`);
    }
    providerCodes.add(provider.provider_code);
  }
  const allItems = normalized.flatMap((provider) => provider.work_items);
  return {
    scope: 'wms_reconciliation_and_mapping_review',
    providers: normalized,
    totals: {
      provider_count: normalized.length,
      blocked_provider_count: normalized.filter(
        (provider) => provider.status === 'blocked_for_inventory_actions',
      ).length,
      p1_work_items: allItems.filter((item) => item.priority === 'P1').length,
      p2_work_items: allItems.filter((item) => item.priority === 'P2').length,
      action_card_count: normalized.reduce(
        (sum, provider) => sum + provider.action_cards.length,
        0,
      ),
    },
    guardrails: {
      provider_balances_not_combined: true,
      automatic_inventory_adjustment_allowed: false,
      automatic_mapping_approval_allowed: false,
      external_write_authorized: false,
    },
  };
}
