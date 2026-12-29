import { sha256Json } from '../lib/domain-crypto.mjs';

const CATALOG_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/;
const IDENTIFIER = /^[a-z][a-z0-9_.-]{1,119}$/;
const SCOPE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,119}$/;
const FORBIDDEN_KEY =
  /^(?:token|accessToken|refreshToken|apiKey|secret|password|cookie|authorization|credential|credentials)$/i;
const ACCESS_MODES = new Set(['read_only', 'controlled_write', 'disabled']);
const STATES = new Set([
  'enabled',
  'permission_blocked',
  'planned',
  'disabled',
]);
const OWNERS = new Set(['data_platform', 'tool_factory', 'none']);
const AUTHORITIES = new Set(['official_api', 'provider_api']);
const LIFECYCLES = new Set(['enabled', 'limited', 'planned', 'disabled']);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function assertNoCredentialFields(value, path = 'catalog') {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      assertNoCredentialFields(child, `${path}[${index}]`);
    }
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`Connector catalog credential field forbidden: ${path}.${key}`);
    }
    assertNoCredentialFields(child, `${path}.${key}`);
  }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function assertIdentifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(`Connector catalog ${label} invalid`);
  }
}

function assertCapability(capability, connector) {
  if (!plainObject(capability)) {
    throw new Error(`Connector catalog ${connector.id} capability invalid`);
  }
  assertIdentifier(capability.id, 'capability id');
  assertIdentifier(capability.dataset, 'capability dataset');
  if (!ACCESS_MODES.has(capability.accessMode)) {
    throw new Error(`Connector catalog capability ${capability.id} accessMode invalid`);
  }
  if (!OWNERS.has(capability.executionOwner)) {
    throw new Error(`Connector catalog capability ${capability.id} owner invalid`);
  }
  if (!STATES.has(capability.state)) {
    throw new Error(`Connector catalog capability ${capability.id} state invalid`);
  }
  if (!Number.isSafeInteger(capability.maximumExternalAttempts)
      || capability.maximumExternalAttempts < 0) {
    throw new Error(
      `Connector catalog capability ${capability.id} external attempts invalid`,
    );
  }
  if (typeof capability.requiresExactPlan !== 'boolean'
      || typeof capability.requiresApproval !== 'boolean'
      || typeof capability.requiresOfficialReadback !== 'boolean') {
    throw new Error(`Connector catalog capability ${capability.id} gates invalid`);
  }

  if (capability.accessMode === 'read_only') {
    if (
      capability.executionOwner !== 'data_platform'
      || capability.state === 'disabled'
      || capability.maximumExternalAttempts !== 0
      || capability.requiresApproval
      || capability.requiresExactPlan
      || !plainObject(capability.schedule)
      || !positiveInteger(capability.schedule.intervalMinutes)
      || !positiveInteger(capability.schedule.maximumAgeMinutes)
      || capability.schedule.maximumAgeMinutes < capability.schedule.intervalMinutes
    ) {
      throw new Error(`Connector catalog read capability ${capability.id} invalid`);
    }
    if (
      capability.derivedFromCapability !== undefined
      && (
        typeof capability.derivedFromCapability !== 'string'
        || capability.derivedFromCapability.length === 0
        || capability.derivedFromCapability === capability.id
      )
    ) {
      throw new Error(
        `Connector catalog derived capability invalid: ${capability.id}`,
      );
    }
    if (!capability.schedule.intervalMinutes || capability.schedule.intervalMinutes < 5) {
      throw new Error(`Connector catalog capability ${capability.id} interval too short`);
    }
    return capability;
  }

  if (capability.accessMode === 'controlled_write') {
    if (
      capability.executionOwner !== 'tool_factory'
      || capability.state === 'permission_blocked'
      || capability.maximumExternalAttempts !== 1
      || capability.requiresApproval !== true
      || capability.requiresExactPlan !== true
      || capability.requiresOfficialReadback !== true
      || capability.schedule !== null
    ) {
      throw new Error(
        `Connector catalog controlled-write capability ${capability.id} unsafe`,
      );
    }
    return capability;
  }

  if (
    capability.executionOwner !== 'none'
    || capability.maximumExternalAttempts !== 0
    || capability.requiresApproval
    || capability.requiresExactPlan
    || capability.requiresOfficialReadback
    || capability.schedule !== null
  ) {
    throw new Error(`Connector catalog disabled capability ${capability.id} invalid`);
  }
  return capability;
}

function assertConnector(connector) {
  if (!plainObject(connector)) {
    throw new Error('Connector catalog connector invalid');
  }
  assertIdentifier(connector.id, 'connector id');
  assertIdentifier(connector.provider, 'connector provider');
  if (!LIFECYCLES.has(connector.lifecycle)) {
    throw new Error(`Connector catalog ${connector.id} lifecycle invalid`);
  }
  if (!AUTHORITIES.has(connector.authority)) {
    throw new Error(`Connector catalog ${connector.id} authority invalid`);
  }
  if (
    !plainObject(connector.scope)
    || typeof connector.scope.region !== 'string'
    || !/^[A-Z]{2}$/.test(connector.scope.region)
    || !Array.isArray(connector.scope.accountRefs)
    || connector.scope.accountRefs.length === 0
    || connector.scope.multiStore !== false
  ) {
    throw new Error(`Connector catalog ${connector.id} scope invalid`);
  }
  for (const accountRef of connector.scope.accountRefs) {
    if (
      typeof accountRef !== 'string'
      || !SCOPE_REF.test(accountRef)
    ) {
      throw new Error(`Connector catalog ${connector.id} account reference invalid`);
    }
  }
  if (
    !plainObject(connector.auth)
    || connector.auth.secretMaterial !== false
    || connector.auth.custody !== 'hidden_vault'
  ) {
    throw new Error(`Connector catalog ${connector.id} credential boundary invalid`);
  }
  if (
    !plainObject(connector.guardrails)
    || connector.guardrails.directExternalWrite !== false
    || connector.guardrails.schedulerMayWrite !== false
    || connector.guardrails.rawPayloadStorage !== 'restricted_vault_or_object_store'
  ) {
    throw new Error(`Connector catalog ${connector.id} guardrails invalid`);
  }
  if (!Array.isArray(connector.capabilities) || connector.capabilities.length === 0) {
    throw new Error(`Connector catalog ${connector.id} capabilities invalid`);
  }
  for (const capability of connector.capabilities) {
    assertCapability(capability, connector);
  }
  const capabilitiesById = new Map(
    connector.capabilities.map((capability) => [capability.id, capability]),
  );
  for (const capability of connector.capabilities) {
    if (capability.derivedFromCapability === undefined) continue;
    const parent = capabilitiesById.get(capability.derivedFromCapability);
    if (
      capability.accessMode !== 'read_only'
      || capability.state !== 'enabled'
      || !parent
      || parent.accessMode !== 'read_only'
      || parent.state !== 'enabled'
      || parent.derivedFromCapability !== undefined
    ) {
      throw new Error(
        `Connector catalog derived capability parent invalid: ${capability.id}`,
      );
    }
  }
}

const connectors = [
  {
    id: 'tiktok-shop-sg',
    provider: 'tiktok_shop',
    displayName: 'TikTok Shop Official API',
    lifecycle: 'enabled',
    authority: 'official_api',
    scope: {
      region: 'SG',
      accountRefs: ['8647084055408379024'],
      multiStore: false,
    },
    auth: {
      custody: 'hidden_vault',
      grantModel: 'oauth_shop_scope',
      requiredState: 'authorized',
      secretMaterial: false,
    },
    adapter: {
      runtime: 'connectors/tiktok/read-only-client.mjs',
      collectionContract: 'connectors/contracts/collection-envelope.mjs',
    },
    guardrails: {
      directExternalWrite: false,
      schedulerMayWrite: false,
      rawPayloadStorage: 'restricted_vault_or_object_store',
    },
    capabilities: [
      {
        id: 'shop.products.read',
        dataset: 'tiktok.shop.products',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.commerce_intelligence.read',
        dataset: 'tiktok.shop.commerce_intelligence',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.product_performance.read',
        dataset: 'tiktok.shop.product_performance',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.sku_performance.read',
        dataset: 'tiktok.shop.sku_performance',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.content_performance.read',
        dataset: 'tiktok.shop.content_performance',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.product_diagnosis.read',
        dataset: 'tiktok.shop.product_diagnosis',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.product_opportunities.read',
        dataset: 'tiktok.shop.product_opportunities',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.promotion_coupon.read',
        dataset: 'tiktok.shop.promotion_coupon',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.listing_prerequisites.read',
        dataset: 'tiktok.shop.listing_prerequisites',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_intelligence.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.commerce_catalog_policy.read',
        dataset: 'tiktok.shop.commerce_catalog_policy',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 2880 },
      },
      {
        id: 'shop.category_attributes.read',
        dataset: 'tiktok.shop.category_attributes',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_catalog_policy.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 2880 },
      },
      {
        id: 'shop.category_rules.read',
        dataset: 'tiktok.shop.category_rules',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_catalog_policy.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 2880 },
      },
      {
        id: 'shop.commerce_operations.read',
        dataset: 'tiktok.shop.commerce_operations',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.order_price_details.read',
        dataset: 'tiktok.shop.order_price_details',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_operations.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.warehouse_delivery_options.read',
        dataset: 'tiktok.shop.warehouse_delivery_options',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_operations.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.shipping_templates.read',
        dataset: 'tiktok.shop.shipping_templates',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_operations.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.combinable_packages.read',
        dataset: 'tiktok.shop.combinable_packages',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.commerce_operations.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.orders.read',
        dataset: 'tiktok.shop.orders',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.returns.read',
        dataset: 'tiktok.shop.returns',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'shop.after_sales.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.packages.read',
        dataset: 'tiktok.shop.packages',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.tracking.read',
        dataset: 'tiktok.shop.tracking',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.after_sales.read',
        dataset: 'tiktok.shop.after_sales',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.compliance.read',
        dataset: 'tiktok.shop.compliance',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'planned',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'shop.customer_service.conversations.read',
        dataset: 'tiktok.customer_service.conversations',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'permission_blocked',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.customer_service.messages.read',
        dataset: 'tiktok.customer_service.messages',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'permission_blocked',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'shop.finance.read',
        dataset: 'tiktok.shop.finance',
        accessMode: 'disabled',
        executionOwner: 'none',
        state: 'disabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: null,
      },
    ],
  },
  {
    id: 'tiktok-ads-sg',
    provider: 'tiktok_ads',
    displayName: 'TikTok Ads Official API and controlled tools',
    lifecycle: 'limited',
    authority: 'official_api',
    scope: {
      region: 'SG',
      accountRefs: ['7528350747533623314'],
      multiStore: false,
    },
    auth: {
      custody: 'hidden_vault',
      grantModel: 'oauth_advertiser_scope',
      requiredState: 'authorized',
      secretMaterial: false,
    },
    adapter: {
      runtime: 'scripts/collect-tiktok-ads-official.mjs',
      writeOwner: 'tool-factory/official-adapters.mjs',
    },
    guardrails: {
      directExternalWrite: false,
      schedulerMayWrite: false,
      rawPayloadStorage: 'restricted_vault_or_object_store',
    },
    capabilities: [
      {
        id: 'ads.account.read',
        dataset: 'tiktok.ads.account',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'ads.report.read',
        dataset: 'tiktok.ads.report',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 30, maximumAgeMinutes: 120 },
      },
      {
        id: 'ads.entities.read',
        dataset: 'tiktok.ads.entities',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'ads.identity.read',
        dataset: 'tiktok.ads.identity',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 10080, maximumAgeMinutes: 20160 },
      },
      {
        id: 'ads.marketing_api.read',
        dataset: 'tiktok.ads.marketing_api',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'planned',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'ads.campaign.create',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.campaign.disable',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.campaign.budget.update',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.campaign.roas.update',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.creative_boost.create',
        dataset: 'tiktok.ads.creative_boost',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.creative_boost.budget.update',
        dataset: 'tiktok.ads.creative_boost',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.creative_boost.delete',
        dataset: 'tiktok.ads.creative_boost',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.campaign.enable',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.campaign.delete',
        dataset: 'tiktok.ads.campaign',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.max_delivery.create',
        dataset: 'tiktok.ads.max_delivery',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.max_delivery.budget.update',
        dataset: 'tiktok.ads.max_delivery',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
      {
        id: 'ads.max_delivery.delete',
        dataset: 'tiktok.ads.max_delivery',
        accessMode: 'controlled_write',
        executionOwner: 'tool_factory',
        state: 'enabled',
        maximumExternalAttempts: 1,
        requiresExactPlan: true,
        requiresApproval: true,
        requiresOfficialReadback: true,
        schedule: null,
      },
    ],
  },
  {
    id: 'boostware-sg',
    provider: 'boostware',
    displayName: 'Boostware provider API',
    lifecycle: 'limited',
    authority: 'provider_api',
    scope: {
      region: 'SG',
      accountRefs: ['beauty-with-you'],
      multiStore: false,
    },
    auth: {
      custody: 'hidden_vault',
      grantModel: 'provider_api_key',
      requiredState: 'authorized',
      secretMaterial: false,
    },
    adapter: {
      runtime: 'lib/wms/',
      warehouseScope: 'Beauty with you',
    },
    guardrails: {
      directExternalWrite: false,
      schedulerMayWrite: false,
      rawPayloadStorage: 'restricted_vault_or_object_store',
    },
    capabilities: [
      {
        id: 'wms.maintenance.read',
        dataset: 'wms.maintenance',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 15, maximumAgeMinutes: 60 },
      },
      {
        id: 'wms.warehouses.read',
        dataset: 'wms.warehouses',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'wms.maintenance.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'wms.orders.read',
        dataset: 'wms.orders',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'wms.maintenance.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'wms.packages.read',
        dataset: 'wms.packages',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'wms.maintenance.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'wms.inventory.read',
        dataset: 'wms.inventory',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'wms.maintenance.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'wms.returns.read',
        dataset: 'wms.returns',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'wms.maintenance.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 1440, maximumAgeMinutes: 4320 },
      },
      {
        id: 'wms.write',
        dataset: 'wms.provider_write',
        accessMode: 'disabled',
        executionOwner: 'none',
        state: 'disabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: null,
      },
    ],
  },
  {
    id: 'miaoshou-erp-sg',
    provider: 'miaoshou_erp',
    displayName: '妙手ERP SG MCP',
    lifecycle: 'limited',
    authority: 'provider_api',
    scope: {
      region: 'SG',
      accountRefs: ['miaoshou_erp.sg.primary'],
      multiStore: false,
    },
    auth: {
      custody: 'hidden_vault',
      grantModel: 'mcp_api_key_header',
      requiredState: 'authorized',
      secretMaterial: false,
    },
    adapter: {
      runtime: 'lib/wms/providers/miaoshou_erp/',
      warehouseScope: 'SG Miaoshou ERP primary account',
    },
    guardrails: {
      directExternalWrite: false,
      schedulerMayWrite: false,
      rawPayloadStorage: 'restricted_vault_or_object_store',
    },
    capabilities: [
      {
        id: 'miaoshou.warehouse_core.read',
        dataset: 'miaoshou.warehouse_core',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'miaoshou.warehouses.read',
        dataset: 'miaoshou.warehouses',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'miaoshou.warehouse_core.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'miaoshou.items.read',
        dataset: 'miaoshou.items',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'miaoshou.warehouse_core.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'miaoshou.inventory.read',
        dataset: 'miaoshou.inventory',
        accessMode: 'read_only',
        executionOwner: 'data_platform',
        state: 'enabled',
        derivedFromCapability: 'miaoshou.warehouse_core.read',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: { intervalMinutes: 60, maximumAgeMinutes: 240 },
      },
      {
        id: 'miaoshou.write',
        dataset: 'miaoshou.provider_write',
        accessMode: 'disabled',
        executionOwner: 'none',
        state: 'disabled',
        maximumExternalAttempts: 0,
        requiresExactPlan: false,
        requiresApproval: false,
        requiresOfficialReadback: false,
        schedule: null,
      },
    ],
  },
];

export const SOURCE_CONNECTOR_CATALOG = deepFreeze({
  schemaVersion: 'source-connector-catalog.v1',
  catalogVersion: '2026-12-29.4',
  connectors,
});

export const SOURCE_CONNECTOR_CATALOG_SHA256 = sha256Json(
  SOURCE_CONNECTOR_CATALOG,
);

export function validateConnectorCatalog(catalog = SOURCE_CONNECTOR_CATALOG) {
  if (
    !plainObject(catalog)
    || catalog.schemaVersion !== 'source-connector-catalog.v1'
    || typeof catalog.catalogVersion !== 'string'
    || !CATALOG_VERSION.test(catalog.catalogVersion)
    || !Array.isArray(catalog.connectors)
    || catalog.connectors.length === 0
  ) {
    throw new Error('Connector catalog invalid');
  }
  assertNoCredentialFields(catalog);
  const connectorIds = new Set();
  const capabilityIds = new Set();
  for (const connector of catalog.connectors) {
    assertConnector(connector);
    if (connectorIds.has(connector.id)) {
      throw new Error(`Connector catalog duplicate connector: ${connector.id}`);
    }
    connectorIds.add(connector.id);
    for (const capability of connector.capabilities) {
      if (capabilityIds.has(capability.id)) {
        throw new Error(`Connector catalog duplicate capability: ${capability.id}`);
      }
      capabilityIds.add(capability.id);
    }
  }
  return catalog;
}

export function catalogSummary(catalog = SOURCE_CONNECTOR_CATALOG) {
  validateConnectorCatalog(catalog);
  const capabilities = catalog.connectors.flatMap(
    (connector) => connector.capabilities,
  );
  return {
    connectorCount: catalog.connectors.length,
    capabilityCount: capabilities.length,
    enabledReadCapabilities: capabilities.filter(
      (capability) =>
        capability.accessMode === 'read_only'
        && capability.state === 'enabled',
    ).length,
    blockedReadCapabilities: capabilities.filter(
      (capability) =>
        capability.accessMode === 'read_only'
        && capability.state === 'permission_blocked',
    ).length,
    controlledWriteCapabilities: capabilities.filter(
      (capability) => capability.accessMode === 'controlled_write',
    ).length,
    disabledCapabilities: capabilities.filter(
      (capability) => capability.accessMode === 'disabled',
    ).length,
  };
}

export function resolveCapability(capabilityId, catalog = SOURCE_CONNECTOR_CATALOG) {
  validateConnectorCatalog(catalog);
  for (const connector of catalog.connectors) {
    const capability = connector.capabilities.find(
      (candidate) => candidate.id === capabilityId,
    );
    if (capability) return { connector, capability };
  }
  throw new Error(`Connector capability not found: ${capabilityId}`);
}

export function requireReadCapability(
  capabilityId,
  catalog = SOURCE_CONNECTOR_CATALOG,
) {
  const resolved = resolveCapability(capabilityId, catalog);
  if (
    resolved.capability.accessMode !== 'read_only'
    || resolved.capability.executionOwner !== 'data_platform'
    || resolved.capability.state !== 'enabled'
  ) {
    throw new Error(`Connector read capability unavailable: ${capabilityId}`);
  }
  return resolved;
}
