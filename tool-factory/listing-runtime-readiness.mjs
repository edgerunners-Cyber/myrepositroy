const SHOP_CODE = /^[A-Z0-9_-]{3,64}$/;
const LISTING_TOOL_NAMES = Object.freeze([
  'tiktok.product.image.upload',
  'tiktok.product.create',
  'tiktok.product.partial_edit',
  'tiktok.product.price.update',
  'tiktok.product.inventory.update',
  'tiktok.product.activate',
  'tiktok.product.deactivate',
  'tiktok.product.delete',
  'tiktok.affiliate_partner.campaign_product_link.generate',
]);
const WAREHOUSE_DEPENDENT_TOOLS = new Set([
  'tiktok.product.create',
  'tiktok.product.inventory.update',
]);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedProfile(profile) {
  if (
    !plainObject(profile)
    || typeof profile.shopId !== 'string'
    || !/^\d{6,30}$/.test(profile.shopId)
    || typeof profile.shopCode !== 'string'
    || !SHOP_CODE.test(profile.shopCode)
    || typeof profile.region !== 'string'
    || !/^[A-Z]{2}$/.test(profile.region)
  ) {
    throw new Error('Listing readiness profile invalid');
  }
  return profile;
}

export function buildListingRuntimeReadiness({
  storeScope,
  profiles,
}) {
  if (
    !plainObject(storeScope)
    || !Array.isArray(storeScope.stores)
    || storeScope.stores.length === 0
  ) {
    throw new Error('Listing readiness store scope invalid');
  }
  if (!Array.isArray(profiles)) {
    throw new Error('Listing readiness profiles invalid');
  }
  const checkedProfiles = profiles.map(checkedProfile);
  const byCode = new Map();
  for (const profile of checkedProfiles) {
    if (byCode.has(profile.shopCode)) {
      throw new Error('Listing readiness duplicate shop code');
    }
    byCode.set(profile.shopCode, profile);
  }
  const scopeCodes = new Set(storeScope.stores.map((store) => store.store_code));
  const rows = storeScope.stores.map((store) => {
    const profile = byCode.get(store.store_code) ?? null;
    if (!profile) {
      return {
        storeCode: store.store_code,
        region: store.region,
        shopId: null,
        shopName: null,
        status: 'outside_required_scope',
        currency: null,
        warehouseId: null,
        candidateWarehouseCount: 0,
        defaultCandidateWarehouseId: null,
        nextAction: 'not_required',
      };
    }
    const candidateIds = Array.isArray(profile.warehouseCandidates)
      ? profile.warehouseCandidates
        .map((candidate) => candidate?.id)
        .filter((id) => typeof id === 'string')
      : [];
    const defaultCandidateWarehouseId = Array.isArray(
      profile.warehouseCandidates,
    )
      ? profile.warehouseCandidates.find(
        (candidate) => candidate?.isDefault === true,
      )?.id ?? null
      : null;
    if (profile.credentialStatus !== 'authorized') {
      return {
        storeCode: store.store_code,
        region: profile.region,
        shopId: profile.shopId,
        shopName: profile.shopName ?? null,
        status: 'credential_unavailable',
        currency: profile.currency ?? null,
        warehouseId: profile.warehouseId ?? null,
        candidateWarehouseCount: candidateIds.length,
        defaultCandidateWarehouseId,
        nextAction: 'reauthorize_shop',
      };
    }
    if (
      profile.runtimeProfileStatus === 'ready'
      && typeof profile.currency === 'string'
      && /^[A-Z]{3}$/.test(profile.currency)
      && typeof profile.warehouseId === 'string'
      && /^\d{1,30}$/.test(profile.warehouseId)
    ) {
      return {
        storeCode: store.store_code,
        region: profile.region,
        shopId: profile.shopId,
        shopName: profile.shopName ?? null,
        status: 'ready',
        currency: profile.currency,
        warehouseId: profile.warehouseId,
        candidateWarehouseCount: candidateIds.length,
        defaultCandidateWarehouseId,
        nextAction: 'none',
      };
    }
    if (candidateIds.length > 0) {
      return {
        storeCode: store.store_code,
        region: profile.region,
        shopId: profile.shopId,
        shopName: profile.shopName ?? null,
        status: 'warehouse_decision_required',
        currency: profile.currency ?? null,
        warehouseId: null,
        candidateWarehouseCount: candidateIds.length,
        defaultCandidateWarehouseId,
        nextAction: 'select_approved_warehouse',
      };
    }
    return {
      storeCode: store.store_code,
      region: profile.region,
      shopId: profile.shopId,
      shopName: profile.shopName ?? null,
      status: typeof profile.currency === 'string'
        ? 'warehouse_discovery_required'
        : 'currency_and_warehouse_required',
      currency: profile.currency ?? null,
      warehouseId: null,
      candidateWarehouseCount: 0,
      defaultCandidateWarehouseId: null,
      nextAction: typeof profile.currency === 'string'
        ? 'discover_warehouse'
        : 'confirm_currency_and_warehouse',
    };
  });
  const counts = Object.fromEntries(
    [...new Set(rows.map((row) => row.status))]
      .sort()
      .map((status) => [
        status,
        rows.filter((row) => row.status === status).length,
      ]),
  );
  const requiredRows = rows.filter(
    (row) => row.status !== 'outside_required_scope',
  );
  const authorizedRequiredStores = requiredRows.filter(
    (row) => row.shopId !== null
      && row.status !== 'credential_unavailable',
  ).length;
  const readyStores = counts.ready ?? 0;
  const authorizationComplete =
    authorizedRequiredStores === requiredRows.length;
  const tools = LISTING_TOOL_NAMES.map((toolName) => {
    const warehouseDependent = WAREHOUSE_DEPENDENT_TOOLS.has(toolName);
    const usableStores = warehouseDependent
      ? readyStores
      : authorizedRequiredStores;
    return {
      toolName,
      requiredStores: requiredRows.length,
      authorizedRequiredStores,
      readyStores: usableStores,
      blockedStores: requiredRows.length - usableStores,
      authorizationComplete,
      operationalReady: usableStores === requiredRows.length,
      warehouseDependent,
    };
  });
  const outOfScope = checkedProfiles
    .filter((profile) => !scopeCodes.has(profile.shopCode))
    .map((profile) => ({
      storeCode: profile.shopCode,
      shopId: profile.shopId,
      region: profile.region,
      credentialStatus: profile.credentialStatus,
      runtimeProfileStatus: profile.runtimeProfileStatus,
    }));
  return {
    schemaVersion: 'listing-runtime-readiness.v2',
    scopeId: storeScope.scope_id,
    decisionId: storeScope.decision_id,
    totalStores: rows.length,
    authorizedInScope: checkedProfiles.filter((profile) => (
      scopeCodes.has(profile.shopCode)
      && profile.credentialStatus === 'authorized'
    )).length,
    requiredStores: requiredRows.length,
    requiredAuthorizedStores: authorizedRequiredStores,
    authorizationComplete,
    operationalReady: readyStores === requiredRows.length,
    optionalUnconfiguredStores:
      counts.outside_required_scope ?? 0,
    readyStores,
    pendingStores: requiredRows.length - readyStores,
    counts,
    tools,
    outOfScopeAuthorizedCount: outOfScope.length,
    outOfScope,
    rows,
    externalWrites: 0,
  };
}
