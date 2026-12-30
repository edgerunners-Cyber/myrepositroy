const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function textOrNull(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function hoursBetween(earlier, later) {
  if (!earlier || !later) return null;
  return Math.max(
    0,
    Math.round(((later.getTime() - earlier.getTime()) / 3_600_000) * 10) / 10,
  );
}

function nonNegativeThreshold(value, fallback, label) {
  const normalized = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isFinite(normalized) || normalized < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return normalized;
}

function inventoryKey(item) {
  const provider = textOrNull(item.providerCode ?? item.provider_code);
  const warehouse = textOrNull(
    item.externalWarehouseId ?? item.external_warehouse_id ?? item.warehouseId,
  );
  const sku = textOrNull(
    item.skuId ?? item.sku_id ?? item.externalSku ?? item.external_sku ?? item.sellerSku,
  );
  if (!provider || !warehouse || !sku) return null;
  return `${provider}:${warehouse}:${sku}`;
}

function addRisk(risks, base, {
  type,
  severity,
  reasons,
  action,
  details = {},
}) {
  risks.push({
    risk_id: `${type}:${base.key}`,
    ...base,
    type,
    severity,
    reasons,
    details,
    requires_external_write: false,
    action_draft: {
      type: 'internal_task',
      title: action.title,
      owner_role: action.ownerRole,
      checklist: action.checklist,
      allow_external_write: false,
      proposed_quantity: null,
    },
  });
}

/**
 * Read-only inventory triage. Quantities here are WMS observations, not sales
 * units. The tool never derives units sold from order-line counts.
 */
export function analyzeInventoryRisks({
  inventories = [],
  mappings = [],
  reconciliations = [],
  now = new Date(),
} = {}, options = {}) {
  if (
    !Array.isArray(inventories)
    || !Array.isArray(mappings)
    || !Array.isArray(reconciliations)
  ) {
    throw new Error('inventory risk inputs must be arrays');
  }
  const current = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(current.getTime())) throw new Error('inventory risk now is invalid');
  const lowAvailable = nonNegativeThreshold(
    options.lowAvailableThreshold,
    10,
    'low available threshold',
  );
  const staleHours = nonNegativeThreshold(
    options.staleSnapshotHours,
    24,
    'stale snapshot threshold',
  );

  const mappingByKey = new Map();
  for (const item of mappings) {
    const provider = textOrNull(item.providerCode ?? item.provider_code);
    const sku = textOrNull(item.skuId ?? item.sku_id ?? item.externalSku ?? item.external_sku);
    if (!provider || !sku) continue;
    mappingByKey.set(`${provider}:${sku}`, item);
  }
  const reconciliationOpen = new Map();
  for (const item of reconciliations) {
    const provider = textOrNull(item.providerCode ?? item.provider_code);
    const open = Number(item.openCount ?? item.open_count ?? 0);
    if (provider && Number.isFinite(open) && open > 0) {
      reconciliationOpen.set(provider, (reconciliationOpen.get(provider) ?? 0) + open);
    }
  }

  const risks = [];
  let evaluated = 0;
  for (const item of inventories) {
    const key = inventoryKey(item);
    if (!key) continue;
    evaluated += 1;
    const provider = textOrNull(item.providerCode ?? item.provider_code);
    const warehouse = textOrNull(
      item.externalWarehouseId ?? item.external_warehouse_id ?? item.warehouseId,
    );
    const sku = textOrNull(
      item.skuId ?? item.sku_id ?? item.externalSku ?? item.external_sku ?? item.sellerSku,
    );
    const sellerSku = textOrNull(item.sellerSku ?? item.seller_sku);
    const onHand = numberOrNull(item.onHand ?? item.on_hand ?? item.on_hand_quantity);
    const available = numberOrNull(
      item.available ?? item.available_quantity,
    );
    const allocated = numberOrNull(
      item.allocated ?? item.allocated_quantity,
    ) ?? 0;
    const quarantined = numberOrNull(
      item.quarantined ?? item.quarantined_quantity,
    ) ?? 0;
    const fetchedAt = isoOrNull(
      item.fetchedAt ?? item.fetched_at ?? item.snapshotAt ?? item.snapshot_at,
    );
    const observedAt = isoOrNull(
      item.observedAt ?? item.observed_at ?? item.fetchedAt ?? item.fetched_at,
    );
    const base = {
      key,
      provider_code: provider,
      external_warehouse_id: warehouse,
      sku_id: sku,
      seller_sku: sellerSku,
      observed_at: observedAt,
      quantities: { on_hand: onHand, available, allocated, quarantined },
    };

    if (
      onHand !== null
      && (allocated + quarantined) > onHand
    ) {
      addRisk(risks, base, {
        type: 'inventory_quantity_inconsistent',
        severity: 'P1',
        reasons: ['分配与隔离数量之和大于在库数量'],
        action: {
          title: `核对库存数量 ${provider}/${warehouse}/${sellerSku ?? sku}`,
          ownerRole: 'inventory_ops',
          checklist: ['重新读取 WMS 库存', '核对最近出入库和锁定记录', '不自动调平库存'],
        },
      });
    }
    if (available !== null && available <= 0) {
      addRisk(risks, base, {
        type: 'zero_available',
        severity: onHand !== null && onHand > 0 ? 'P1' : 'P2',
        reasons: [
          onHand !== null && onHand > 0
            ? '在库有数量但可售为 0'
            : '可售库存为 0',
          ...(allocated > 0 ? [`已分配 ${allocated}`] : []),
          ...(quarantined > 0 ? [`已隔离 ${quarantined}`] : []),
        ],
        action: {
          title: `检查缺货风险 ${provider}/${warehouse}/${sellerSku ?? sku}`,
          ownerRole: 'inventory_ops',
          checklist: ['确认可售库存', '核实占用或隔离原因', '如有需要仅生成补货草案'],
        },
      });
    } else if (available !== null && available <= lowAvailable) {
      addRisk(risks, base, {
        type: 'low_available',
        severity: 'P2',
        reasons: [`可售 ${available} 不高于阈值 ${lowAvailable}`],
        action: {
          title: `复核低库存 ${provider}/${warehouse}/${sellerSku ?? sku}`,
          ownerRole: 'inventory_ops',
          checklist: ['确认近期 WMS 出库', '确认在途和采购计划', '不按订单行数伪造销量件数'],
        },
      });
    }
    if (quarantined > 0) {
      addRisk(risks, base, {
        type: 'quarantined_inventory',
        severity: 'P2',
        reasons: [`隔离库存 ${quarantined}`],
        action: {
          title: `复核隔离库存 ${provider}/${warehouse}/${sellerSku ?? sku}`,
          ownerRole: 'inventory_ops',
          checklist: ['确认隔离原因', '确认处理期限', '更新内部库存案件'],
        },
      });
    }

    const mapping = mappingByKey.get(`${provider}:${sku}`);
    const mappingStatus = String(
      mapping?.status ?? item.mappingStatus ?? item.mapping_status ?? '',
    ).toLowerCase();
    if (mappingStatus !== 'approved') {
      addRisk(risks, base, {
        type: mapping ? 'mapping_not_approved' : 'mapping_missing',
        severity: 'P1',
        reasons: [
          mapping
            ? `SKU 映射状态为 ${mappingStatus || 'unknown'}`
            : '未发现该 Provider SKU 的映射记录',
        ],
        action: {
          title: `审核商品对应关系 ${provider}/${sellerSku ?? sku}`,
          ownerRole: 'inventory_mapping_reviewer',
          checklist: ['核对平台 SKU 与 WMS SKU', '附上审核证据', '禁止自动批准'],
        },
      });
    }
    const authorityStatus = String(
      item.authorityStatus ?? item.authority_status ?? '',
    ).toLowerCase();
    if (authorityStatus !== 'approved') {
      addRisk(risks, base, {
        type: 'inventory_authority_missing',
        severity: 'P1',
        reasons: ['该仓库或库存段缺少已批准库存权威'],
        action: {
          title: `确认库存权威 ${provider}/${warehouse}`,
          ownerRole: 'inventory_authority_reviewer',
          checklist: ['核对仓库范围和账号', '补充人工审核证据', '未批准前不得自动扣减'],
        },
      });
    }
    if (fetchedAt) {
      const ageHours = hoursBetween(new Date(fetchedAt), current);
      if (ageHours !== null && ageHours > staleHours) {
        addRisk(risks, base, {
          type: 'inventory_snapshot_stale',
          severity: 'P2',
          reasons: [`库存快照已 ${ageHours} 小时未更新`],
          action: {
            title: `刷新库存快照 ${provider}/${warehouse}`,
            ownerRole: 'inventory_ops',
            checklist: ['触发只读库存刷新', '比较刷新前后差异', '保留证据'],
          },
        });
      }
    }
    if ((reconciliationOpen.get(provider) ?? 0) > 0) {
      addRisk(risks, base, {
        type: 'provider_reconciliation_open',
        severity: 'P2',
        reasons: [`Provider 仍有 ${reconciliationOpen.get(provider)} 条开放对账问题`],
        action: {
          title: `跟进 ${provider} 库存对账差异`,
          ownerRole: 'inventory_reconciliation_reviewer',
          checklist: ['定位差异类型', '生成映射或范围审核包', '不自动调平库存'],
        },
      });
    }
  }

  const deduplicated = [
    ...new Map(risks.map((item) => [item.risk_id, item])).values(),
  ].sort((left, right) =>
    SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]
    || left.provider_code.localeCompare(right.provider_code)
    || left.external_warehouse_id.localeCompare(right.external_warehouse_id)
    || left.sku_id.localeCompare(right.sku_id)
    || left.type.localeCompare(right.type),
  );
  const bySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 };
  const byType = {};
  for (const risk of deduplicated) {
    bySeverity[risk.severity] += 1;
    byType[risk.type] = (byType[risk.type] ?? 0) + 1;
  }
  return {
    tool_id: 'internal.inventory.risk_triage',
    tool_version: 'v1',
    read_only: true,
    external_writes: 0,
    generated_at: current.toISOString(),
    summary: {
      inventory_rows_evaluated: evaluated,
      risks: deduplicated.length,
      by_severity: bySeverity,
      by_type: byType,
      replenishment_quantity_mode: 'null_until_wms_outflow_moq_lead_time_are_approved',
    },
    risks: deduplicated,
    limits: [
      '库存数量来自 WMS 观测，不把平台订单行数换算为销量件数或库存周转天数。',
      '补货数量和采购动作只生成内部草案，proposed_quantity 始终为 null。',
      '映射、库存权威和库存数量不得自动批准或自动调平。',
      '输出不包含采购成本、利润或买家信息。',
    ],
  };
}
