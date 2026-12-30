import crypto from 'node:crypto';

export const INTERNAL_TOOL_CATALOG_SCHEMA_VERSION =
  'internal-ecommerce-tool-catalog.v1';
export const INTERNAL_TOOL_CATALOG_VERSION = '2026-12-30.1';

const FORBIDDEN_KEYS =
  /^(?:token|access_token|refresh_token|password|secret|api_key|cookie|authorization|credential|credentials)$/i;

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Json(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value))
    .digest('hex');
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const TOOL_DEFINITIONS = [
  {
    toolId: 'internal.ecommerce.fulfillment-exceptions.read',
    version: '1.0.0',
    displayName: '履约异常诊断',
    domain: 'fulfillment',
    capabilityClass: 'internal_read',
    riskLevel: 'L0',
    executionMode: 'read_only',
    externalWriteAllowed: false,
    requiresApproval: false,
    inputContract: {
      schemaVersion: 'internal-fulfillment-input.v1',
      requiredFields: ['businessDate', 'orders'],
      optionalFields: ['packages', 'tracking', 'serviceLevels'],
    },
    outputContract: {
      schemaVersion: 'internal-fulfillment-output.v1',
      cardTypes: ['fulfillment_exception'],
      actionDraftTypes: ['internal_todo'],
    },
    evidenceRequirements: {
      dataAsOfRequired: true,
      inputSha256Required: true,
      sourceRefsAllowed: true,
      buyerPiiAllowed: false,
    },
    safety: {
      createsExternalPlan: false,
      createsExternalApproval: false,
      externalActions: 0,
      internalActionDraftsOnly: true,
    },
  },
  {
    toolId: 'internal.ecommerce.inventory-risk.read',
    version: '1.0.0',
    displayName: '库存与补货风险诊断',
    domain: 'inventory',
    capabilityClass: 'internal_read',
    riskLevel: 'L0',
    executionMode: 'read_only',
    externalWriteAllowed: false,
    requiresApproval: false,
    inputContract: {
      schemaVersion: 'internal-inventory-risk-input.v1',
      requiredFields: ['businessDate', 'inventory'],
      optionalFields: ['mappings', 'reconciliation', 'authorities', 'replenishmentRules'],
    },
    outputContract: {
      schemaVersion: 'internal-inventory-risk-output.v1',
      cardTypes: ['inventory_risk'],
      actionDraftTypes: ['internal_todo', 'mapping_review_draft', 'replenishment_review_draft'],
    },
    evidenceRequirements: {
      dataAsOfRequired: true,
      inputSha256Required: true,
      sourceRefsAllowed: true,
      buyerPiiAllowed: false,
    },
    safety: {
      createsExternalPlan: false,
      createsExternalApproval: false,
      externalActions: 0,
      internalActionDraftsOnly: true,
      automaticReplenishmentAllowed: false,
    },
  },
  {
    toolId: 'internal.ecommerce.wms-reconciliation.read',
    version: '1.0.0',
    displayName: 'WMS 对账与映射审核辅助',
    domain: 'wms',
    capabilityClass: 'internal_read',
    riskLevel: 'L0',
    executionMode: 'read_only',
    externalWriteAllowed: false,
    requiresApproval: false,
    inputContract: {
      schemaVersion: 'internal-wms-reconciliation-input.v1',
      requiredFields: ['businessDate', 'providers'],
      optionalFields: ['reconciliationRuns', 'mappingProposals', 'inventoryAuthorities'],
    },
    outputContract: {
      schemaVersion: 'internal-wms-reconciliation-output.v1',
      cardTypes: ['wms_reconciliation_issue'],
      actionDraftTypes: ['internal_todo', 'mapping_review_draft'],
    },
    evidenceRequirements: {
      dataAsOfRequired: true,
      inputSha256Required: true,
      sourceRefsAllowed: true,
      buyerPiiAllowed: false,
    },
    safety: {
      createsExternalPlan: false,
      createsExternalApproval: false,
      externalActions: 0,
      automaticMappingApprovalAllowed: false,
      automaticInventoryAdjustmentAllowed: false,
    },
  },
  {
    toolId: 'internal.ecommerce.refund-diagnosis.read',
    version: '1.0.0',
    displayName: '退款与高退款 SKU 诊断',
    domain: 'after_sales',
    capabilityClass: 'internal_read',
    riskLevel: 'L0',
    executionMode: 'read_only',
    externalWriteAllowed: false,
    requiresApproval: false,
    inputContract: {
      schemaVersion: 'internal-refund-diagnosis-input.v1',
      requiredFields: ['businessDate', 'skuSales', 'skuRefunds'],
      optionalFields: ['minimumSampleLines', 'orderReferences'],
    },
    outputContract: {
      schemaVersion: 'internal-refund-diagnosis-output.v1',
      cardTypes: ['refund_risk'],
      actionDraftTypes: ['internal_todo'],
    },
    evidenceRequirements: {
      dataAsOfRequired: true,
      inputSha256Required: true,
      sourceRefsAllowed: true,
      buyerPiiAllowed: false,
    },
    safety: {
      createsExternalPlan: false,
      createsExternalApproval: false,
      externalActions: 0,
      automaticRefundActionAllowed: false,
    },
  },
  {
    toolId: 'internal.ecommerce.management-monitor.read',
    version: '1.0.0',
    displayName: '经营管理监控',
    domain: 'management',
    capabilityClass: 'internal_read',
    riskLevel: 'L0',
    executionMode: 'read_only',
    externalWriteAllowed: false,
    requiresApproval: false,
    inputContract: {
      schemaVersion: 'internal-management-monitor-input.v1',
      requiredFields: ['businessDate', 'current7d', 'previous7d', 'watermarks'],
      optionalFields: ['currency', 'coverageNotes'],
    },
    outputContract: {
      schemaVersion: 'internal-management-monitor-output.v1',
      cardTypes: ['management_anomaly'],
      actionDraftTypes: ['internal_todo'],
    },
    evidenceRequirements: {
      dataAsOfRequired: true,
      inputSha256Required: true,
      sourceRefsAllowed: true,
      buyerPiiAllowed: false,
    },
    safety: {
      createsExternalPlan: false,
      createsExternalApproval: false,
      externalActions: 0,
      internalActionDraftsOnly: true,
    },
  },
];

export function validateInternalToolCatalog(catalog) {
  const errors = [];
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    return ['catalog must be an object'];
  }
  if (catalog.schemaVersion !== INTERNAL_TOOL_CATALOG_SCHEMA_VERSION) {
    errors.push('schemaVersion invalid');
  }
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(catalog.catalogVersion || '')) {
    errors.push('catalogVersion invalid');
  }
  if (!Array.isArray(catalog.tools) || catalog.tools.length === 0) {
    errors.push('tools must be a non-empty array');
    return errors;
  }
  const ids = new Set();
  for (const [index, tool] of catalog.tools.entries()) {
    const label = tool?.toolId || `tools[${index}]`;
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      errors.push(`${label}: tool must be an object`);
      continue;
    }
    if (!tool.toolId || ids.has(tool.toolId)) {
      errors.push(`${label}: missing or duplicate toolId`);
    }
    ids.add(tool.toolId);
    if (tool.capabilityClass !== 'internal_read') {
      errors.push(`${label}: capabilityClass must be internal_read`);
    }
    if (tool.executionMode !== 'read_only') {
      errors.push(`${label}: executionMode must be read_only`);
    }
    if (tool.externalWriteAllowed !== false) {
      errors.push(`${label}: external writes must be forbidden`);
    }
    if (tool.requiresApproval !== false) {
      errors.push(`${label}: read-only tools must not request external approval`);
    }
    if (!tool.inputContract?.schemaVersion || !Array.isArray(tool.inputContract?.requiredFields)) {
      errors.push(`${label}: inputContract invalid`);
    }
    if (!tool.outputContract?.schemaVersion || !Array.isArray(tool.outputContract?.cardTypes)) {
      errors.push(`${label}: outputContract invalid`);
    }
    if (
      tool.evidenceRequirements?.dataAsOfRequired !== true
      || tool.evidenceRequirements?.inputSha256Required !== true
      || tool.evidenceRequirements?.buyerPiiAllowed !== false
    ) {
      errors.push(`${label}: evidenceRequirements invalid`);
    }
    if (tool.safety?.externalActions !== 0) {
      errors.push(`${label}: externalActions must be zero`);
    }
  }
  return errors;
}

export function buildInternalToolCatalog() {
  const tools = TOOL_DEFINITIONS.map((tool) => ({
    ...tool,
    toolHash: sha256Json({
      toolId: tool.toolId,
      version: tool.version,
      inputContract: tool.inputContract,
      outputContract: tool.outputContract,
      evidenceRequirements: tool.evidenceRequirements,
      safety: tool.safety,
    }),
  })).sort((left, right) => left.toolId.localeCompare(right.toolId));
  const content = {
    schemaVersion: INTERNAL_TOOL_CATALOG_SCHEMA_VERSION,
    catalogVersion: INTERNAL_TOOL_CATALOG_VERSION,
    tools,
  };
  const catalog = {
    ...content,
    catalogSha256: sha256Json(content),
  };
  const errors = validateInternalToolCatalog(catalog);
  if (errors.length > 0) {
    throw new Error(`internal tool catalog invalid: ${errors.join('; ')}`);
  }
  for (const tool of catalog.tools) {
    if (FORBIDDEN_KEYS.test(JSON.stringify(tool))) {
      throw new Error(`internal tool contains forbidden credential field: ${tool.toolId}`);
    }
  }
  return deepFreeze(catalog);
}

export const INTERNAL_TOOL_CATALOG = buildInternalToolCatalog();
export const INTERNAL_TOOL_CATALOG_SHA256 =
  INTERNAL_TOOL_CATALOG.catalogSha256;

export function getInternalTool(toolId, catalog = INTERNAL_TOOL_CATALOG) {
  const tool = catalog.tools.find((candidate) => candidate.toolId === toolId);
  if (!tool) throw new Error(`internal tool not registered: ${toolId}`);
  return tool;
}

export function listInternalToolsByDomain(domain, catalog = INTERNAL_TOOL_CATALOG) {
  if (typeof domain !== 'string' || !domain.trim()) {
    throw new Error('internal tool domain invalid');
  }
  return catalog.tools.filter((tool) => tool.domain === domain);
}

export function internalToolCatalogSummary(catalog = INTERNAL_TOOL_CATALOG) {
  return {
    schemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    catalogSha256: catalog.catalogSha256,
    toolCount: catalog.tools.length,
    externalWriteTools: catalog.tools.filter(
      (tool) => tool.externalWriteAllowed !== false,
    ).length,
    domains: Object.fromEntries(
      [...new Set(catalog.tools.map((tool) => tool.domain))]
        .sort()
        .map((domain) => [
          domain,
          catalog.tools.filter((tool) => tool.domain === domain).length,
        ]),
    ),
  };
}

export function hashInternalToolInput(input) {
  return sha256Json(input);
}
