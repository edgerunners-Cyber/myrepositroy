const SOURCE_PROFILE_CODES = new Set([
  'CNSGCBCPLLCV',
  'CNMYCBCPLLCT',
  'CNMYCBFDLLEY',
]);

const stores = [
  ['CNMYCB3RL468', 'MY'],
  ['CNMYCBADLLP8', 'MY'],
  ['CNMYCBCPLLCT', 'MY'],
  ['CNMYCBFDLLEY', 'MY'],
  ['CNMYCBJMLLTX', 'MY'],
  ['CNMYCBN2L4NG', 'MY'],
  ['CNMYCBR2L4CA', 'MY'],
  ['CNMYCBY8LLGG', 'MY'],
  ['CNPHCBADLLP7', 'PH'],
  ['CNPHCBCPLLC4', 'PH'],
  ['CNPHCBJMLLT7', 'PH'],
  ['CNPHCBY8LLGU', 'PH'],
  ['CNSGCB3RL46Q', 'SG'],
  ['CNSGCB48LLG2', 'SG'],
  ['CNSGCBADLLPX', 'SG'],
  ['CNSGCBBMLNHN', 'SG'],
  ['CNSGCBCPLLCV', 'SG'],
  ['CNSGCBFDLLEX', 'SG'],
  ['CNSGCBJMLLT8', 'SG'],
  ['CNSGCBPMLNYX', 'SG'],
  ['CNSGCBR2L4CM', 'SG'],
  ['CNSGCBV2L4NW', 'SG'],
  ['SGLCPTLLE7', 'SG'],
  ['SGSGLCCVLL3U', 'SG'],
  ['SGSGLCFVLL93', 'SG'],
  ['SGSGLCJVLL6X', 'SG'],
].map(([storeCode, region]) => ({
  store_code: storeCode,
  region,
  source_profile_configured: SOURCE_PROFILE_CODES.has(storeCode),
  execution_permission: 'approved',
}));

const content = {
  schema_version: 'legacy-listing-store-scope.v1',
  scope_id: 'legacy-listing-20261217',
  decision_id: 'DEC-0020',
  source_credential_ref: 'legacy-listing-auth-notes-20261217',
  execution_permission: 'approved',
  store_count: stores.length,
  region_counts: {
    MY: stores.filter((store) => store.region === 'MY').length,
    PH: stores.filter((store) => store.region === 'PH').length,
    SG: stores.filter((store) => store.region === 'SG').length,
  },
  source_profile_count: stores.filter(
    (store) => store.source_profile_configured,
  ).length,
  runtime_profile_pending_count: stores.filter(
    (store) => !store.source_profile_configured,
  ).length,
  stores,
  exact_plan_requirements: {
    store_code_required: true,
    shop_cipher_required: true,
    warehouse_profile_required_for_inventory: true,
    currency_required: true,
    source_table_row_sha256_required: true,
  },
};

export const LEGACY_LISTING_STORE_SCOPE = Object.freeze({
  ...content,
  stores: Object.freeze(content.stores.map((store) => Object.freeze(store))),
  region_counts: Object.freeze(content.region_counts),
  exact_plan_requirements: Object.freeze(content.exact_plan_requirements),
});

const tapStores = stores.map((store) => ({
  store_code: store.store_code,
  region: store.region,
  execution_permission: 'approved',
  planning_profile_configured: false,
  execution_profile_configured: false,
}));

export const LEGACY_TAP_STORE_SCOPE = Object.freeze({
  schema_version: 'legacy-workflow-store-scope.v1',
  scope_id: 'legacy-tap-20261218',
  decision_id: 'DEC-0022',
  planning_permission: 'approved',
  execution_permission: 'approved',
  store_count: tapStores.length,
  region_counts: Object.freeze({
    MY: tapStores.filter((store) => store.region === 'MY').length,
    PH: tapStores.filter((store) => store.region === 'PH').length,
    SG: tapStores.filter((store) => store.region === 'SG').length,
  }),
  stores: Object.freeze(tapStores.map((store) => Object.freeze(store))),
  exact_plan_requirements: Object.freeze({
    store_code_required: true,
    campaign_id_required: true,
    region_required: true,
    category_asset_cipher_required: true,
    source_row_sha256_required: true,
  }),
});

export function validateLegacyTapStoreScope(scope) {
  const errors = [];
  if (
    !scope
    || scope.schema_version !== 'legacy-workflow-store-scope.v1'
    || scope.scope_id !== 'legacy-tap-20261218'
    || scope.decision_id !== 'DEC-0022'
    || scope.planning_permission !== 'approved'
    || scope.execution_permission !== 'approved'
    || !Array.isArray(scope.stores)
    || scope.store_count !== 26
    || scope.store_count !== scope.stores.length
  ) {
    return ['TAP store scope identity invalid'];
  }
  const codes = new Set();
  const regionCounts = { MY: 0, PH: 0, SG: 0 };
  for (const store of scope.stores) {
    if (
      !store
      || typeof store.store_code !== 'string'
      || !/^[A-Z0-9]{8,32}$/.test(store.store_code)
      || codes.has(store.store_code)
      || !['MY', 'PH', 'SG'].includes(store.region)
      || store.execution_permission !== 'approved'
      || store.planning_profile_configured !== false
      || store.execution_profile_configured !== false
    ) {
      errors.push(`TAP store scope entry invalid: ${store?.store_code ?? 'unknown'}`);
      continue;
    }
    codes.add(store.store_code);
    regionCounts[store.region] += 1;
  }
  if (
    regionCounts.MY !== 8
    || regionCounts.PH !== 4
    || regionCounts.SG !== 14
    || scope.region_counts?.MY !== 8
    || scope.region_counts?.PH !== 4
    || scope.region_counts?.SG !== 14
  ) {
    errors.push('TAP store scope counts invalid');
  }
  return errors;
}

export function validateLegacyListingStoreScope(scope) {
  const errors = [];
  if (
    !scope
    || typeof scope !== 'object'
    || scope.schema_version !== 'legacy-listing-store-scope.v1'
    || scope.scope_id !== 'legacy-listing-20261217'
    || scope.decision_id !== 'DEC-0020'
    || scope.source_credential_ref !== 'legacy-listing-auth-notes-20261217'
    || scope.execution_permission !== 'approved'
    || !Array.isArray(scope.stores)
    || scope.store_count !== scope.stores.length
    || scope.store_count !== 26
  ) {
    return ['store scope identity invalid'];
  }
  const codes = new Set();
  const regionCounts = { MY: 0, PH: 0, SG: 0 };
  let sourceProfileCount = 0;
  for (const store of scope.stores) {
    if (
      !store
      || typeof store.store_code !== 'string'
      || !/^[A-Z0-9]{8,32}$/.test(store.store_code)
      || codes.has(store.store_code)
      || !['MY', 'PH', 'SG'].includes(store.region)
      || store.execution_permission !== 'approved'
      || typeof store.source_profile_configured !== 'boolean'
    ) {
      errors.push(`store scope entry invalid: ${store?.store_code ?? 'unknown'}`);
      continue;
    }
    codes.add(store.store_code);
    regionCounts[store.region] += 1;
    if (store.source_profile_configured) sourceProfileCount += 1;
  }
  if (
    regionCounts.MY !== scope.region_counts?.MY
    || regionCounts.PH !== scope.region_counts?.PH
    || regionCounts.SG !== scope.region_counts?.SG
    || regionCounts.MY !== 8
    || regionCounts.PH !== 4
    || regionCounts.SG !== 14
    || sourceProfileCount !== scope.source_profile_count
    || sourceProfileCount !== 3
    || scope.runtime_profile_pending_count !== 23
    || scope.exact_plan_requirements?.store_code_required !== true
    || scope.exact_plan_requirements?.shop_cipher_required !== true
    || scope.exact_plan_requirements?.warehouse_profile_required_for_inventory !== true
    || scope.exact_plan_requirements?.currency_required !== true
    || scope.exact_plan_requirements?.source_table_row_sha256_required !== true
  ) {
    errors.push('store scope counts or plan requirements invalid');
  }
  return errors;
}
