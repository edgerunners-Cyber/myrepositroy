import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getPool } from './postgres.mjs';
import { platformRoot } from './runtime.mjs';
import { classifyOfficialToolFailure } from './tiktok-ads-official-run.mjs';
import {
  SG_ADS_ADVERTISER_ID,
  SG_SHOP_ID as SG_SHOP_TARGET_ID,
} from './tiktok-ads-target.mjs';
import {
  COMMERCE_MODULE_NAMES,
  selectContentAuthorizationMetrics,
  selectFinanceCoverage,
} from './commerce-module-projection.mjs';
import { recordHash } from './transform.mjs';
import {
  markFullSnapshotRunFailed,
  reconcileAuthoritativeFullSnapshot,
} from './full-snapshot-reconciliation.mjs';
import { CoreDpapiCredentialVault } from './core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from './core/encrypted-payload-store.mjs';
import { validateCollectionPayload } from './collection-payload-policy.mjs';
import { resolveOrderCollectionCoverage } from './order-collection.mjs';

export { validateCollectionPayload };

export const SG_SHOP_ID = SG_SHOP_TARGET_ID;
export const ADS_ADVERTISER_ID = SG_ADS_ADVERTISER_ID;

const SHOP_PROVIDER = 'tiktok_shop_api';
const ADS_PROVIDER = 'tiktok_ads_official_mcp';
const INTEGRITY_FULL_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INTEGRITY_BATCH_SIZE = 500;
const RUN_HEARTBEAT_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_HEARTBEAT_LEGACY_TIMEOUT_MS = 60 * 60 * 1000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COLLECTION_SOURCE_SYSTEM = 'tiktok_shop';
const COLLECTION_EXPECTED_DATASETS = Object.freeze({
  'shop.sg.customer_conversations': 'tiktok.customer_service.conversations',
  'shop.sg.customer_messages': 'tiktok.customer_service.messages',
});
const EXTERNAL_PERMISSION_BLOCKAGE_RULES = Object.freeze({
  'customer_service.collect': Object.freeze({
    TIKTOK_API_105005: Object.freeze({
      blockageKind: 'external_permission_blockage',
      capability: 'customer_service_metadata',
      officialApiCode: 'TIKTOK_API_105005',
      requiredAction:
        'enable_endpoint_scope_verify_granted_scopes_and_reauthorize',
    }),
  }),
});
const MAINTENANCE_ADVISORY_LOCK_GLOBAL = 1330668337;
const MAINTENANCE_ADVISORY_LOCK_A1 = 1093750100;
const MAINTENANCE_LOCK_KEYS = Object.freeze([
  MAINTENANCE_ADVISORY_LOCK_GLOBAL,
  MAINTENANCE_ADVISORY_LOCK_A1,
]);

const INTEGRITY_SEVERITY = {
  source_object_missing: 'P0',
  source_object_unreadable: 'P0',
  source_object_hash_mismatch: 'P0',
  source_object_size_mismatch: 'P0',
  source_object_invalid_json: 'P0',
  source_object_path_escape: 'P0',
  record_hash_mismatch: 'P0',
  response_hash_mismatch: 'P0',
  tracking_event_hash_mismatch: 'P0',
  tracking_event_parent_mismatch: 'P0',
  same_run_manifest_missing: 'P0',
  source_object_ref_missing: 'P0',
  invalid_record_hash_format: 'P1',
  invalid_source_object_sha256: 'P1',
  invalid_tracking_event_hash_format: 'P1',
  ads_response_count_mismatch: 'P1',
  source_status_check_failed: 'P1',
  encrypted_payload_ref_missing: 'P0',
  encrypted_payload_read_failed: 'P0',
  encrypted_payload_hash_mismatch: 'P0',
  encrypted_payload_size_mismatch: 'P0',
  collection_metadata_field_forbidden: 'P0',
  collection_message_content_forbidden: 'P0',
  collection_source_scope_mismatch: 'P0',
  collection_run_not_successful: 'P1',
  sku_identity_missing_product_id: 'P1',
  sku_identity_missing_sku_id: 'P1',
  sku_identity_multiple_product_ids: 'P1',
};

function shopStream({
  streamKey,
  dataset,
  sourceRelation,
  keyColumns,
  sourceKind = 'snapshot_versions',
  hashColumn = 'record_hash',
  ingestWatermarkColumn = 'created_at',
  scheduleMinutes,
  slaMinutes,
  lookbackDays,
  collectorScript,
  collectorCommand,
  collectorArgs = [],
  notes,
}) {
  return {
    streamKey,
    domain: 'shop',
    provider: SHOP_PROVIDER,
    accountRef: SG_SHOP_ID,
    region: 'SG',
    dataset,
    sourceRelation,
    sourceKind,
    keyColumns,
    hashColumn,
    observedAtColumn: 'fetched_at',
    ingestWatermarkColumn,
    scheduleMinutes,
    slaMinutes,
    lookbackDays,
    collectorScript,
    collectorCommand,
    collectorArgs,
    notes,
  };
}

function adsStream({
  streamKey,
  toolName,
  scheduleMinutes,
  slaMinutes,
  lookbackDays,
  collectorScript,
  collectorCommand,
  collectorArgs = [],
  notes,
}) {
  return {
    streamKey,
    domain: 'ads',
    provider: ADS_PROVIDER,
    accountRef: ADS_ADVERTISER_ID,
    region: null,
    dataset: toolName,
    sourceRelation: 'ads.official_record_version',
    sourceKind: 'ads_index',
    keyColumns: ['record_type', 'record_key'],
    hashColumn: 'record_hash',
    observedAtColumn: 'fetched_at',
    ingestWatermarkColumn: 'indexed_at',
    scheduleMinutes,
    slaMinutes,
    lookbackDays,
    collectorScript,
    collectorCommand,
    collectorArgs,
    notes,
  };
}

// Initial operational defaults. These are local maintenance settings, not
// official TikTok data semantics. They may be tuned in ops.stream.
export const STREAM_DEFINITIONS = [
  shopStream({
    streamKey: 'shop.sg.products',
    dataset: 'products',
    sourceRelation: 'core.product_snapshot',
    keyColumns: ['shop_id', 'product_id'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-products.mjs',
    collectorCommand: 'collect/products',
    notes: 'Full official product response archive; hashes are official payload versions.',
  }),
  shopStream({
    streamKey: 'shop.sg.skus',
    dataset: 'product_skus',
    sourceRelation: 'core.product_sku_snapshot',
    keyColumns: ['shop_id', 'product_id', 'sku_id'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-products.mjs',
    collectorCommand: 'collect/products',
    notes: 'SKU versions normalized from the official product response.',
  }),
  shopStream({
    streamKey: 'shop.sg.inventory',
    dataset: 'product_inventory',
    sourceRelation: 'core.product_inventory_snapshot',
    keyColumns: ['shop_id', 'product_id', 'sku_id', 'warehouse_id'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-products.mjs',
    collectorCommand: 'collect/products',
    notes: 'Official product inventory versions.',
  }),
  shopStream({
    streamKey: 'shop.sg.commerce_entities',
    dataset: 'commerce_intelligence',
    sourceRelation: 'core.commerce_entity_observation_integrity_v1',
    keyColumns: [
      'shop_id',
      'domain',
      'entity_id',
      'related_id',
      'scope',
      'window_start',
      'window_end',
    ],
    scheduleMinutes: 60,
    slaMinutes: 240,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-commerce-intelligence.mjs',
    collectorCommand: 'collect/commerce-intelligence',
    notes:
      'Official product, SKU, video, opportunity, coupon and prerequisite observations; no media URLs or creator identity.',
  }),
  shopStream({
    streamKey: 'shop.sg.product_diagnoses',
    dataset: 'product_diagnoses',
    sourceRelation: 'core.product_diagnosis_observation_integrity_v1',
    keyColumns: ['shop_id', 'product_id', 'diagnosis_key'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-commerce-intelligence.mjs',
    collectorCommand: 'collect/commerce-intelligence',
    notes:
      'Official product content diagnosis codes and quality tiers only; suggested prose and media are excluded.',
  }),
  shopStream({
    streamKey: 'shop.sg.commerce_catalog_policy',
    dataset: 'commerce_catalog_policy',
    sourceRelation: 'core.commerce_auxiliary_snapshot',
    keyColumns: ['shop_id', 'dataset', 'entity_id', 'scope'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-commerce-catalog-policy.mjs',
    collectorCommand: 'collect/commerce-catalog-policy',
    notes:
      'SG leaf-category attributes and listing rules from the official v2 category tree.',
  }),
  shopStream({
    streamKey: 'shop.sg.commerce_operations',
    dataset: 'commerce_operations',
    sourceRelation: 'core.commerce_auxiliary_snapshot',
    keyColumns: ['shop_id', 'dataset', 'entity_id', 'scope'],
    scheduleMinutes: 60,
    slaMinutes: 240,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-commerce-operations.mjs',
    collectorCommand: 'collect/commerce-operations',
    notes:
      'Official recent-order price details, warehouse delivery options, shipping templates and combinable packages.',
  }),
  shopStream({
    streamKey: 'shop.sg.orders',
    dataset: 'orders',
    sourceRelation: 'core.order_snapshot',
    keyColumns: ['shop_id', 'order_id'],
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-orders.mjs',
    collectorCommand: 'collect/orders',
    collectorArgs: ['--incremental', '--lookback-minutes=1440'],
    notes: 'Official order payload versions; status changes are new hashes.',
  }),
  shopStream({
    streamKey: 'shop.sg.order_lines',
    dataset: 'order_line_items',
    sourceRelation: 'core.order_line_item_snapshot',
    keyColumns: ['shop_id', 'order_id', 'line_item_id'],
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-orders.mjs',
    collectorCommand: 'collect/orders',
    collectorArgs: ['--incremental', '--lookback-minutes=1440'],
    notes: 'Line items follow the parent order observation.',
  }),
  shopStream({
    streamKey: 'shop.sg.fulfillment_packages',
    dataset: 'packages',
    sourceRelation: 'core.fulfillment_package_snapshot',
    keyColumns: ['shop_id', 'package_id'],
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-packages.mjs',
    collectorCommand: 'collect/packages',
    notes: 'Auto mode uses update_time increments and runs a weekly full-time reconciliation.',
  }),
  shopStream({
    streamKey: 'shop.sg.tracking',
    dataset: 'order_tracking',
    sourceRelation: 'core.order_tracking_snapshot',
    keyColumns: ['shop_id', 'order_id'],
    hashColumn: 'response_hash',
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tracking.mjs',
    collectorCommand: 'collect/tracking',
    notes: 'Official tracking versions; fills gaps, retries failures, refreshes active 6h and terminal 7d.',
  }),
  shopStream({
    streamKey: 'shop.sg.returns',
    dataset: 'returns_and_refunds',
    sourceRelation: 'core.return_snapshot',
    keyColumns: ['shop_id', 'return_id'],
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 1,
    collectorScript: 'scripts/collect-after-sales.mjs',
    collectorCommand: 'collect/after-sales',
    notes: 'Official return/refund versions.',
  }),
  shopStream({
    streamKey: 'shop.sg.customer_conversations',
    dataset: 'customer_conversations',
    sourceRelation: 'core.customer_conversation_snapshot',
    sourceKind: 'collection_versions',
    keyColumns: ['shop_id', 'conversation_id'],
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-customer-service.mjs',
    collectorCommand: 'customer_service.collect',
    notes:
      'Customer-service conversation metadata versions only; buyer text never enters A1 tables.',
  }),
  shopStream({
    streamKey: 'shop.sg.customer_messages',
    dataset: 'customer_messages',
    sourceRelation: 'core.customer_message_snapshot',
    sourceKind: 'collection_versions',
    keyColumns: ['shop_id', 'conversation_id', 'platform_message_id'],
    scheduleMinutes: 60,
    slaMinutes: 180,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-customer-service.mjs',
    collectorCommand: 'customer_service.collect',
    notes:
      'Customer-service message metadata versions only; content is hash and length, never plaintext.',
  }),
  adsStream({
    streamKey: 'ads.account.advertiser',
    toolName: 'advertiser_info_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=metadata',
    collectorArgs: ['--profile=metadata'],
    notes: 'Official advertiser metadata; only selected non-sensitive fields are exposed in the ops console.',
  }),
  adsStream({
    streamKey: 'ads.account.stores',
    toolName: 'store_list_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=metadata',
    collectorArgs: ['--profile=metadata'],
    notes: 'Official advertiser store list. Store-to-Shop ownership is not inferred.',
  }),
  adsStream({
    streamKey: 'ads.account.gmv_max_stores',
    toolName: 'gmv_max_store_list_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=metadata',
    collectorArgs: ['--profile=metadata'],
    notes: 'Official GMV Max-eligible store discovery. Eligibility is refreshed on every real collection.',
  }),
  adsStream({
    streamKey: 'ads.account.campaigns',
    toolName: 'campaign_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=entities',
    collectorArgs: ['--profile=entities'],
    notes: 'Official Ads MCP campaign record versions, collected with complete read-only pagination.',
  }),
  adsStream({
    streamKey: 'ads.account.adgroups',
    toolName: 'adgroup_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=entities',
    collectorArgs: ['--profile=entities'],
    notes: 'Official Ads MCP ad-group record versions, collected with complete read-only pagination.',
  }),
  adsStream({
    streamKey: 'ads.account.ads',
    toolName: 'ad_get',
    scheduleMinutes: 1440,
    slaMinutes: 2880,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=entities',
    collectorArgs: ['--profile=entities'],
    notes: 'Official Ads MCP ad record versions, collected with complete read-only pagination.',
  }),
  adsStream({
    streamKey: 'ads.account.reports_integrated',
    toolName: 'report_integrated_get',
    scheduleMinutes: 30,
    slaMinutes: 120,
    lookbackDays: 7,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=reports',
    collectorArgs: ['--profile=reports'],
    notes: 'Official integrated report versions. Rolling 7-day reconciliation advances only after complete success.',
  }),
  adsStream({
    streamKey: 'ads.account.reports_gmv_max',
    toolName: 'gmv_max_report_get',
    scheduleMinutes: 30,
    slaMinutes: 120,
    lookbackDays: 7,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=reports',
    collectorArgs: ['--profile=reports'],
    notes: 'Official GMV Max report versions. PRODUCT and LIVE keep separate watermarks.',
  }),
  adsStream({
    streamKey: 'ads.account.reports_creative',
    toolName: 'creative_report_get',
    scheduleMinutes: 30,
    slaMinutes: 120,
    lookbackDays: 7,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=reports',
    collectorArgs: ['--profile=reports'],
    notes: 'Official creative report versions using the official accepted metric set.',
  }),
  adsStream({
    streamKey: 'ads.account.identity_videos',
    toolName: 'identity_video_get',
    scheduleMinutes: 10080,
    slaMinutes: 20160,
    lookbackDays: 0,
    collectorScript: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    collectorCommand:
      'node scripts/collect-tiktok-ads-official-incremental.mjs --profile=identity',
    collectorArgs: ['--profile=identity'],
    notes: 'Official identity-video inventory; weekly scan, with successful identities reused for 7 days.',
  }),
];

export const A1_QUALITY_TABLES = Object.freeze([
  'core.product_snapshot',
  'core.product_sku_snapshot',
  'core.product_inventory_snapshot',
  'core.order_snapshot',
  'core.order_line_item_snapshot',
  'core.order_package_snapshot',
  'core.fulfillment_package_snapshot',
  'core.return_snapshot',
  'core.return_line_item_snapshot',
  'core.order_tracking_snapshot',
  'core.order_tracking_event_snapshot',
]);

const A1_STREAM_KEYS = STREAM_DEFINITIONS.map((stream) => stream.streamKey);
const A1_STREAM_KEY_SET = new Set(A1_STREAM_KEYS);
const A1_COLLECTOR_COMMANDS = [
  ...new Set(
    STREAM_DEFINITIONS
      .map((stream) => stream.collectorCommand)
      .filter(Boolean),
  ),
];
const A1_ADS_SOURCE_NAMES = STREAM_DEFINITIONS
  .filter((stream) => stream.domain === 'ads')
  .map((stream) => `${ADS_PROVIDER}:${stream.dataset}`);

function quoteIdent(identifier) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(identifier)) {
    throw new Error(`Unsafe SQL identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function classifyCollectorRunBlockage({ command, errorMessage } = {}) {
  const rules = EXTERNAL_PERMISSION_BLOCKAGE_RULES[command];
  if (!rules) return null;
  const text = typeof errorMessage === 'string' ? errorMessage.trim() : '';
  if (!text || text.length > 500) return null;
  let safeCode = null;
  if (Object.hasOwn(rules, text)) {
    safeCode = text;
  } else if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (
        parsed
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && typeof parsed.code === 'string'
        && Object.hasOwn(rules, parsed.code)
      ) {
        safeCode = parsed.code;
      }
    } catch {
      return null;
    }
  }
  return safeCode ? rules[safeCode] : null;
}

export function shouldRunFullIntegrity(
  lastFullCheckedAt,
  now,
  intervalMs = INTEGRITY_FULL_INTERVAL_MS,
) {
  if (!lastFullCheckedAt) return true;
  const last = new Date(lastFullCheckedAt);
  if (Number.isNaN(last.getTime())) return true;
  return now.getTime() - last.getTime() >= intervalMs;
}

export function highestIntegritySeverity(codes) {
  let highest = null;
  for (const code of codes) {
    const severity = INTEGRITY_SEVERITY[code];
    if (!severity) continue;
    if (highest === null || severity < highest) {
      highest = severity;
    }
  }
  return highest;
}

export function isOfficialToolCallFailure(status) {
  return status === 'error';
}

function officialIdentifier(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.trim() === '' ? null : text;
}

export function classifySkuIdentityIntegrity({
  identityRows = [],
  orderRows = [],
} = {}) {
  const identities = [];
  const seenIdentityKeys = new Set();
  for (const row of identityRows) {
    const shopId = officialIdentifier(row.shop_id);
    const productId = officialIdentifier(row.product_id);
    const skuId = officialIdentifier(row.sku_id);
    if (!shopId || !productId || !skuId) continue;
    const key = [shopId, productId, skuId].join('\u0001');
    if (seenIdentityKeys.has(key)) continue;
    seenIdentityKeys.add(key);
    identities.push({
      shop_id: shopId,
      product_id: productId,
      sku_id: skuId,
      in_current_catalog:
        row.in_current_catalog === true ||
        row.in_current_catalog === 't',
      in_official_order_history:
        row.in_official_order_history === true ||
        row.in_official_order_history === 't',
    });
  }

  const incompleteProductId = new Map();
  const incompleteSkuId = new Map();
  const productsBySku = new Map();
  for (const row of [...identityRows, ...orderRows]) {
    const shopId = officialIdentifier(row.shop_id);
    const productId = officialIdentifier(row.product_id);
    const skuId = officialIdentifier(row.sku_id);
    if (!shopId) continue;
    if (!productId && skuId) {
      const key = [shopId, skuId].join('\u0001');
      incompleteProductId.set(key, {
        shop_id: shopId,
        product_id: null,
        sku_id: skuId,
      });
    }
    if (productId && !skuId) {
      const key = [shopId, productId].join('\u0001');
      incompleteSkuId.set(key, {
        shop_id: shopId,
        product_id: productId,
        sku_id: null,
      });
    }
    if (productId && skuId) {
      const key = [shopId, skuId].join('\u0001');
      const group = productsBySku.get(key) ?? {
        shop_id: shopId,
        sku_id: skuId,
        product_ids: new Set(),
      };
      group.product_ids.add(productId);
      productsBySku.set(key, group);
    }
  }

  const multipleProductIds = [...productsBySku.values()]
    .filter((group) => group.product_ids.size > 1)
    .map((group) => ({
      shop_id: group.shop_id,
      product_ids: [...group.product_ids].sort(),
      sku_id: group.sku_id,
    }))
    .sort((left, right) =>
      `${left.shop_id}\u0001${left.sku_id}`.localeCompare(
        `${right.shop_id}\u0001${right.sku_id}`,
      ),
    );

  const findings = {
    sku_identity_missing_product_id: incompleteProductId.size,
    sku_identity_missing_sku_id: incompleteSkuId.size,
    sku_identity_multiple_product_ids: multipleProductIds.length,
  };
  const missingProductIdSamples = [...incompleteProductId.values()].sort(
    (left, right) => left.sku_id.localeCompare(right.sku_id),
  );
  const missingSkuIdSamples = [...incompleteSkuId.values()].sort(
    (left, right) => left.product_id.localeCompare(right.product_id),
  );
  const samples = [
    ...missingProductIdSamples.slice(0, 20).map((row) => ({
      code: 'sku_identity_missing_product_id',
      ...row,
    })),
    ...missingSkuIdSamples.slice(0, 20).map((row) => ({
      code: 'sku_identity_missing_sku_id',
      ...row,
    })),
    ...multipleProductIds.slice(0, 20).map((row) => ({
      code: 'sku_identity_multiple_product_ids',
      ...row,
    })),
  ];
  const conflictCount = Object.values(findings).reduce(
    (sum, count) => sum + count,
    0,
  );

  return {
    ok: conflictCount === 0,
    findings,
    samples,
    metrics: {
      official_order_identity_sku_count: identities.filter(
        (row) => row.in_official_order_history,
      ).length,
      current_catalog_sku_count: identities.filter(
        (row) => row.in_current_catalog,
      ).length,
      historical_order_only_sku_count: identities.filter(
        (row) => !row.in_current_catalog && row.in_official_order_history,
      ).length,
      multiple_product_id_conflict_count: multipleProductIds.length,
      missing_product_id_count: incompleteProductId.size,
      missing_sku_id_count: incompleteSkuId.size,
      identity_conflict_count: conflictCount,
    },
  };
}

function expectedCollectionDataset(streamKeyOrDataset) {
  return COLLECTION_EXPECTED_DATASETS[streamKeyOrDataset] ??
    (Object.values(COLLECTION_EXPECTED_DATASETS).includes(streamKeyOrDataset)
      ? streamKeyOrDataset
      : null);
}

export function classifyCollectionEncryptedMetadata({
  object,
  page,
  payload,
  accountRef,
  dataset,
}) {
  const codes = new Set();
  if (!object) {
    codes.add('source_object_ref_missing');
    return { ok: false, codes: [...codes], payloadId: null };
  }
  if (
    !page ||
    !payload ||
    page.payload_id === null ||
    page.payload_id === undefined ||
    String(page.payload_id) !== String(payload.payload_id)
  ) {
    codes.add('encrypted_payload_ref_missing');
  }
  if (
    !page ||
    page.source_system !== COLLECTION_SOURCE_SYSTEM ||
    String(page.source_account_ref ?? '') !== String(accountRef ?? '') ||
    page.dataset !== dataset
  ) {
    codes.add('collection_source_scope_mismatch');
  }
  if (page && page.raw_sha256 !== object.sha256) {
    codes.add('encrypted_payload_hash_mismatch');
  }
  if (
    payload &&
    payload.raw_object_sha256 !== object.sha256
  ) {
    codes.add('encrypted_payload_hash_mismatch');
  }
  if (
    payload &&
    Number(payload.byte_size) !== Number(object.byte_size)
  ) {
    codes.add('encrypted_payload_size_mismatch');
  }
  if (
    page &&
    Number(page.raw_byte_length) !== Number(object.byte_size)
  ) {
    codes.add('encrypted_payload_size_mismatch');
  }
  return {
    ok: codes.size === 0,
    codes: [...codes].sort(),
    payloadId:
      page?.payload_id === null || page?.payload_id === undefined
        ? null
        : String(page.payload_id),
  };
}

export function classifyCollectionObjectPages({
  object,
  pages,
  accountRef,
  dataset,
}) {
  const codes = new Set();
  const pageResults = [];
  if (!object) {
    codes.add('source_object_ref_missing');
    return { ok: false, codes: [...codes], pages: pageResults };
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    codes.add('encrypted_payload_ref_missing');
    return { ok: false, codes: [...codes], pages: pageResults };
  }
  for (const page of pages) {
    const payload = page?.encrypted_payload_id
      ? {
          payload_id: page.encrypted_payload_id,
          raw_object_sha256: page.raw_object_sha256,
          byte_size: page.encrypted_byte_size,
        }
      : null;
    const metadata = classifyCollectionEncryptedMetadata({
      object,
      page,
      payload,
      accountRef,
      dataset,
    });
    for (const code of metadata.codes) {
      codes.add(code);
    }
    pageResults.push({ page, metadata });
  }
  return {
    ok: codes.size === 0,
    codes: [...codes].sort(),
    pages: pageResults,
  };
}

export async function verifyEncryptedCollectionObject({
  client,
  store,
  payloadId,
  expectedSha256,
  expectedByteSize,
}) {
  if (!store || typeof store.read !== 'function' || !payloadId) {
    return { ok: false, codes: ['encrypted_payload_read_failed'] };
  }
  try {
    const plaintext = await store.read(client, payloadId);
    if (!Buffer.isBuffer(plaintext) && !(plaintext instanceof Uint8Array)) {
      return { ok: false, codes: ['encrypted_payload_read_failed'] };
    }
    const bytes = Buffer.from(plaintext);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const codes = [];
    if (actualSha256 !== expectedSha256) {
      codes.push('encrypted_payload_hash_mismatch');
    }
    if (bytes.byteLength !== Number(expectedByteSize)) {
      codes.push('encrypted_payload_size_mismatch');
    }
    return { ok: codes.length === 0, codes };
  } catch {
    return { ok: false, codes: ['encrypted_payload_read_failed'] };
  }
}

export function classifyCollectionManifestIntegrity({
  rows,
  manifestRows,
  stream,
}) {
  const dataset = expectedCollectionDataset(stream.streamKey);
  const expectedAccount = String(stream.accountRef ?? '');
  const findings = [];
  for (const row of rows) {
    if (!row.run_id || !SHA256_PATTERN.test(row.source_object_sha256)) continue;
    const matches = manifestRows.filter(
      (manifest) =>
        manifest.run_id === row.run_id &&
        manifest.raw_sha256 === row.source_object_sha256,
    );
    if (matches.length === 0) {
      findings.push({
        code: 'same_run_manifest_missing',
        objectSha256: row.source_object_sha256,
      });
      continue;
    }
    for (const manifest of matches) {
      if (
        manifest.source_system !== COLLECTION_SOURCE_SYSTEM ||
        String(manifest.source_account_ref ?? '') !== expectedAccount ||
        manifest.dataset !== dataset
      ) {
        findings.push({
          code: 'collection_source_scope_mismatch',
          objectSha256: row.source_object_sha256,
        });
      }
    }
    const accepted = matches.filter(
      (manifest) =>
        manifest.status === 'accepted' &&
        manifest.source_system === COLLECTION_SOURCE_SYSTEM &&
        String(manifest.source_account_ref ?? '') === expectedAccount &&
        manifest.dataset === dataset,
    );
    if (accepted.length === 0) {
      findings.push({
        code: 'same_run_manifest_missing',
        objectSha256: row.source_object_sha256,
      });
      continue;
    }
    for (const manifest of accepted) {
      if (!['succeeded', 'partial'].includes(manifest.run_status)) {
        findings.push({
          code: 'collection_run_not_successful',
          objectSha256: row.source_object_sha256,
        });
      }
    }
  }
  return findings;
}

export function inspectSourceObjectBytes(
  bytes,
  expectedSha256,
  expectedByteSize,
) {
  const actualSha256 = sha256(bytes);
  const actualByteSize = bytes.length;
  const codes = [];
  if (actualSha256 !== expectedSha256) {
    codes.push('source_object_hash_mismatch');
  }
  if (actualByteSize !== Number(expectedByteSize)) {
    codes.push('source_object_size_mismatch');
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    JSON.parse(text);
  } catch {
    codes.push('source_object_invalid_json');
  }
  return {
    ok: codes.length === 0,
    codes,
    actualSha256,
    actualByteSize,
  };
}

export function selectObjectsToVerify(
  objects,
  checks,
  {
    forceFull = false,
    verifiedThisRun = new Set(),
  } = {},
) {
  const checkLookup = checks instanceof Map
    ? checks
    : new Map(
      (Array.isArray(checks) ? checks : Object.values(checks ?? {}))
        .map((check) => [check.sha256, check]),
    );
  return objects.filter((object) => {
    if (!SHA256_PATTERN.test(object.sha256)) return false;
    if (verifiedThisRun.has(object.sha256)) return false;
    const cached = checkLookup.get(object.sha256);
    if (forceFull) return true;
    if (!cached || cached.status !== 'ok') return true;
    return cached.actual_sha256 !== object.sha256 ||
      Number(cached.actual_byte_size) !== Number(object.byte_size);
  });
}

function createIntegrityReport() {
  const entries = new Map();
  return {
    add(code, objectSha256 = null, count = 1) {
      if (!INTEGRITY_SEVERITY[code]) {
        throw new Error(`Unknown integrity finding code: ${code}`);
      }
      const entry = entries.get(code) ?? {
        count: 0,
        objectSha256: new Set(),
      };
      entry.count += count;
      if (objectSha256 && SHA256_PATTERN.test(objectSha256)) {
        entry.objectSha256.add(objectSha256);
      }
      entries.set(code, entry);
    },
    finish(streamKey) {
      const byCode = {};
      const objectHashes = new Set();
      let findingCount = 0;
      for (const [code, entry] of [...entries.entries()].sort()) {
        byCode[code] = entry.count;
        findingCount += entry.count;
        for (const value of entry.objectSha256) {
          objectHashes.add(value);
        }
      }
      return {
        streamKey,
        ok: findingCount === 0,
        findingCount,
        severity: highestIntegritySeverity(Object.keys(byCode)) ?? 'P1',
        byCode,
        objectSha256: [...objectHashes].sort().slice(0, 50),
      };
    },
  };
}

async function ensureStreamRegistry(client) {
  for (const stream of STREAM_DEFINITIONS) {
    await client.query(
      `INSERT INTO ops.stream (
         stream_key, domain, provider, account_ref, region, dataset,
         source_relation, source_kind, key_columns, hash_column,
         observed_at_column, ingest_watermark_column, schedule_minutes,
         sla_minutes, lookback_days, collector_script, collector_command,
         collector_args, notes
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9::text[], $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18::jsonb, $19
       )
       ON CONFLICT (stream_key) DO UPDATE
          SET domain = EXCLUDED.domain,
              provider = EXCLUDED.provider,
              account_ref = EXCLUDED.account_ref,
              region = EXCLUDED.region,
              dataset = EXCLUDED.dataset,
              source_relation = EXCLUDED.source_relation,
              source_kind = EXCLUDED.source_kind,
              key_columns = EXCLUDED.key_columns,
              hash_column = EXCLUDED.hash_column,
              observed_at_column = EXCLUDED.observed_at_column,
              ingest_watermark_column = EXCLUDED.ingest_watermark_column,
              schedule_minutes = EXCLUDED.schedule_minutes,
              sla_minutes = EXCLUDED.sla_minutes,
              lookback_days = EXCLUDED.lookback_days,
              collector_script = EXCLUDED.collector_script,
              collector_command = EXCLUDED.collector_command,
              collector_args = EXCLUDED.collector_args,
              notes = EXCLUDED.notes,
              updated_at = now()`,
      [
        stream.streamKey,
        stream.domain,
        stream.provider,
        stream.accountRef,
        stream.region,
        stream.dataset,
        stream.sourceRelation,
        stream.sourceKind,
        stream.keyColumns,
        stream.hashColumn,
        stream.observedAtColumn,
        stream.ingestWatermarkColumn,
        stream.scheduleMinutes,
        stream.slaMinutes,
        stream.lookbackDays,
        stream.collectorScript,
        stream.collectorCommand,
        JSON.stringify(stream.collectorArgs),
        stream.notes,
      ],
    );
  }
}

function mapRegistryRow(row) {
  return {
    streamKey: row.stream_key,
    domain: row.domain,
    provider: row.provider,
    accountRef: row.account_ref,
    region: row.region,
    dataset: row.dataset,
    sourceRelation: row.source_relation,
    sourceKind: row.source_kind,
    keyColumns: row.key_columns,
    hashColumn: row.hash_column,
    observedAtColumn: row.observed_at_column,
    ingestWatermarkColumn: row.ingest_watermark_column,
    scheduleMinutes: row.schedule_minutes,
    slaMinutes: row.sla_minutes,
    lookbackDays: row.lookback_days,
    collectorScript: row.collector_script,
    collectorCommand: row.collector_command,
    collectorArgs: row.collector_args,
    enabled: row.enabled,
    notes: row.notes,
  };
}

async function loadStreamRegistry(client, { enabledOnly = false } = {}) {
  const result = await client.query(
    `SELECT stream_key, domain, provider, account_ref, region, dataset,
            source_relation, source_kind, key_columns, hash_column,
            observed_at_column, ingest_watermark_column, schedule_minutes,
            sla_minutes, lookback_days, collector_script, collector_command,
            collector_args, enabled, notes
       FROM ops.stream
      WHERE ($1::boolean = false OR enabled = true)
        AND stream_key = ANY($2::text[])
      ORDER BY domain, stream_key`,
    [enabledOnly, A1_STREAM_KEYS],
  );
  return result.rows.map(mapRegistryRow);
}

function freshnessQuery(stream) {
  if (stream.sourceKind === 'ads_index') {
    return {
      text: `SELECT
               (SELECT count(*)::bigint
                  FROM ads.official_record_version
                 WHERE tool_name = $1) AS row_count,
               (SELECT max(fetched_at)
                  FROM ads.official_record_version
                 WHERE tool_name = $1) AS last_record_observed_at,
               (SELECT max(t.latest_fetched_at)
                  FROM ads.official_tool_run t
                  JOIN meta.ingestion_run r ON r.run_id = t.run_id
                 WHERE t.tool_name = $1
                   AND r.metadata->>'verificationOnly' IS DISTINCT FROM 'true')
                 AS last_tool_observed_at,
               (SELECT run_id::text
                  FROM ads.official_record_version
                 WHERE tool_name = $1
                 ORDER BY fetched_at DESC
                 LIMIT 1) AS latest_run_id,
               latest_tool.run_id::text AS latest_tool_run_id,
               latest_tool.status AS latest_tool_status,
               latest_tool.request_count AS latest_tool_request_count,
               latest_tool.response_count AS latest_tool_response_count,
               latest_tool.row_count AS latest_tool_row_count,
               latest_tool.last_api_code AS latest_tool_last_api_code,
               latest_tool.last_api_message AS latest_tool_last_api_message,
               latest_tool.latest_fetched_at AS latest_tool_fetched_at
          FROM (SELECT 1) AS seed
          LEFT JOIN LATERAL (
            SELECT t.run_id, t.status, t.request_count, t.response_count,
                   t.row_count, t.last_api_code, t.last_api_message,
                   t.latest_fetched_at
              FROM ads.official_tool_run t
              JOIN meta.ingestion_run r ON r.run_id = t.run_id
             WHERE t.tool_name = $1
             ORDER BY r.started_at DESC,
                      r.completed_at DESC NULLS LAST,
                      t.latest_fetched_at DESC NULLS LAST,
                      r.run_id::text DESC
             LIMIT 1
          ) AS latest_tool ON true`,
      values: [stream.dataset],
    };
  }
  const relation = quoteIdent(stream.sourceRelation.split('.')[0]) + '.' +
    quoteIdent(stream.sourceRelation.split('.')[1]);
  const observed = quoteIdent(stream.observedAtColumn);
  return {
    text: `SELECT
             record_stats.row_count,
             record_stats.last_observed_at,
             record_stats.latest_run_id,
             collector.run_id::text AS latest_collector_run_id,
             collector.status AS latest_collector_status,
             collector.completed_at AS last_successful_collector_at,
             collector.metadata AS latest_collector_metadata
           FROM (
             SELECT
               count(*)::bigint AS row_count,
               max(${observed}) AS last_observed_at,
               (SELECT run_id::text
                  FROM ${relation}
                 WHERE shop_id = $1
                 ORDER BY ${observed} DESC, run_id::text DESC
                 LIMIT 1) AS latest_run_id
             FROM ${relation}
             WHERE shop_id = $1
           ) AS record_stats
           LEFT JOIN LATERAL (
             SELECT r.run_id, r.status, r.completed_at, r.metadata
               FROM meta.ingestion_run r
              WHERE r.command = $2
                AND r.metadata->>'shopId' = $1
                AND r.status = 'succeeded'
                AND r.completed_at IS NOT NULL
              ORDER BY r.completed_at DESC,
                       r.started_at DESC,
                       r.run_id::text DESC
              LIMIT 1
           ) AS collector ON true
           `,
    values: [stream.accountRef, stream.collectorCommand],
  };
}

export function classifyFreshness(lastObserved, now, slaMinutes) {
  const ageSeconds = lastObserved
    ? Math.max(0, Math.floor((now.getTime() - new Date(lastObserved).getTime()) / 1000))
    : null;
  const slaSeconds = slaMinutes * 60;
  if (ageSeconds === null) return { status: 'never', ageSeconds, slaSeconds };
  if (ageSeconds <= slaSeconds) return { status: 'fresh', ageSeconds, slaSeconds };
  if (ageSeconds <= slaSeconds * 2) return { status: 'late', ageSeconds, slaSeconds };
  return { status: 'stale', ageSeconds, slaSeconds };
}

function timestampValue(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveFreshnessObservation(sourceKind, row = {}) {
  const lastRecordObservedAt =
    sourceKind === 'ads_index'
      ? row.last_record_observed_at ?? null
      : row.last_observed_at ?? null;
  const lastToolObservedAt =
    sourceKind === 'ads_index' ? row.last_tool_observed_at ?? null : null;
  const lastSuccessfulCollectorAt =
    sourceKind === 'ads_index'
      ? null
      : row.last_successful_collector_at ?? null;
  const candidates = [
    lastRecordObservedAt,
    lastToolObservedAt,
    lastSuccessfulCollectorAt,
  ]
    .map((value) => ({ value, timestamp: timestampValue(value) }))
    .filter((entry) => entry.timestamp !== null)
    .sort((left, right) => right.timestamp - left.timestamp);
  const lastObserved = candidates[0]?.value ?? null;
  let latestRunId = row.latest_run_id ?? null;
  if (
    sourceKind !== 'ads_index' &&
    lastSuccessfulCollectorAt &&
    row.latest_collector_run_id &&
    timestampValue(lastSuccessfulCollectorAt) !== null &&
    (timestampValue(lastRecordObservedAt) === null ||
      timestampValue(lastSuccessfulCollectorAt) >=
        timestampValue(lastRecordObservedAt))
  ) {
    latestRunId = row.latest_collector_run_id;
  }
  return {
    lastObserved,
    latestRunId,
    lastRecordObservedAt,
    lastToolObservedAt,
    lastSuccessfulCollectorAt,
  };
}

async function refreshStreamStatuses(client, streams, now = new Date()) {
  const results = [];
  for (const stream of streams) {
    const definition = {
      ...stream,
      sourceKind: stream.sourceKind,
    };
    const query = freshnessQuery(definition);
    let row;
    let status;
    let details = {};
    try {
      const result = await client.query(query.text, query.values);
      row = result.rows[0] ?? {};
      const observation = resolveFreshnessObservation(stream.sourceKind, row);
      const lastObserved = observation.lastObserved;
      const freshness = classifyFreshness(lastObserved, now, stream.slaMinutes);
      const officialToolCall =
        stream.sourceKind === 'ads_index' && row.latest_tool_run_id
          ? {
            toolName: stream.dataset,
            runId: row.latest_tool_run_id,
            status: row.latest_tool_status ?? null,
            latestFetchedAt: toIso(row.latest_tool_fetched_at),
            requestCount: Number(row.latest_tool_request_count ?? 0),
            responseCount: Number(row.latest_tool_response_count ?? 0),
            rowCount: Number(row.latest_tool_row_count ?? 0),
            apiCode: row.latest_tool_last_api_code ?? null,
            apiMessage: row.latest_tool_last_api_message ?? null,
          }
          : null;
      const officialToolFailed =
        isOfficialToolCallFailure(officialToolCall?.status);
      const businessCoverage = stream.streamKey === 'shop.sg.orders'
        ? resolveOrderCollectionCoverage(row.latest_collector_metadata)
        : null;
      const invalidOrderBusinessCoverage =
        stream.streamKey === 'shop.sg.orders'
        && businessCoverage?.verified !== true;
      status = officialToolFailed || invalidOrderBusinessCoverage
        ? 'failed'
        : freshness.status;
      const { ageSeconds, slaSeconds } = freshness;
      details = {
        sourceKind: stream.sourceKind,
        latestToolStatus: row.latest_tool_status ?? null,
        officialToolCall,
        lastRecordObservedAt: toIso(observation.lastRecordObservedAt),
        lastToolObservedAt: toIso(observation.lastToolObservedAt),
        lastSuccessfulCollectorAt: toIso(observation.lastSuccessfulCollectorAt),
        latestCollectorRunId: row.latest_collector_run_id ?? null,
        latestCollectorStatus: row.latest_collector_status ?? null,
        businessCoverage,
      };
      await client.query(
        `INSERT INTO ops.stream_status (
           stream_key, checked_at, status, last_observed_at, age_seconds,
           sla_seconds, row_count, latest_run_id, details, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, now())
         ON CONFLICT (stream_key) DO UPDATE SET
           checked_at = EXCLUDED.checked_at,
           status = EXCLUDED.status,
           last_observed_at = EXCLUDED.last_observed_at,
           age_seconds = EXCLUDED.age_seconds,
           sla_seconds = EXCLUDED.sla_seconds,
           row_count = EXCLUDED.row_count,
           latest_run_id = EXCLUDED.latest_run_id,
           details = EXCLUDED.details,
           updated_at = now()`,
        [
          stream.streamKey,
          now,
          status,
          lastObserved,
          ageSeconds,
          slaSeconds,
          Number(row.row_count ?? 0),
          observation.latestRunId,
          JSON.stringify(details),
        ],
      );
      results.push({
        streamKey: stream.streamKey,
        status,
        lastObservedAt: toIso(lastObserved),
        ageSeconds,
        slaSeconds,
        rowCount: Number(row.row_count ?? 0),
        officialToolCall,
      });
    } catch (error) {
      status = 'failed';
      const errorEvidence = maintenanceErrorEvidence(
        error,
        'STREAM_STATUS_REFRESH_FAILED',
      );
      details = {
        error: formatMaintenanceError(errorEvidence),
        errorCode: errorEvidence.code,
        errorFingerprint: errorEvidence.fingerprint,
      };
      await client.query(
        `INSERT INTO ops.stream_status (
           stream_key, checked_at, status, last_observed_at, age_seconds,
           sla_seconds, row_count, latest_run_id, details, updated_at
         ) VALUES ($1, $2, 'failed', NULL, NULL, $3, 0, NULL, $4::jsonb, now())
         ON CONFLICT (stream_key) DO UPDATE SET
           checked_at = EXCLUDED.checked_at,
           status = 'failed',
           last_observed_at = NULL,
           age_seconds = NULL,
           sla_seconds = EXCLUDED.sla_seconds,
           row_count = 0,
           latest_run_id = NULL,
           details = EXCLUDED.details,
           updated_at = now()`,
        [
          stream.streamKey,
          now,
          stream.slaMinutes * 60,
          JSON.stringify(details),
        ],
      );
      results.push({
        streamKey: stream.streamKey,
        status,
        lastObservedAt: null,
        ageSeconds: null,
        slaSeconds: stream.slaMinutes * 60,
        rowCount: 0,
        officialToolCall: null,
        error: details.error,
      });
    }
  }
  return results;
}

function relationName(stream) {
  const [schema, relation] = stream.sourceRelation.split('.');
  return `${quoteIdent(schema)}.${quoteIdent(relation)}`;
}

function shopKeyExpressions(stream) {
  const keys = stream.keyColumns.map(quoteIdent);
  return {
    keys: keys.join(', '),
    recordKey: `concat_ws('|', ${keys.join(', ')})`,
    entity: `jsonb_build_object(${stream.keyColumns
      .map((column) => `'${column}', ${quoteIdent(column)}`)
      .join(', ')})`,
  };
}

async function initializeChangeBaseline(client, stream, upperBound) {
  let result;
  if (stream.sourceKind === 'ads_index') {
    result = await client.query(
      `WITH versions AS (
         SELECT
           record_type,
           record_key,
           record_hash,
           min(fetched_at) AS first_seen_at,
           min(indexed_at) AS first_indexed_at,
           (array_agg(run_id::text
              ORDER BY indexed_at ASC, fetched_at ASC, run_id::text ASC))[1]::uuid
             AS last_run_id,
           (array_agg(source_object_sha256
              ORDER BY indexed_at ASC, fetched_at ASC, run_id::text ASC))[1]
             AS source_object_sha256
         FROM ads.official_record_version
         WHERE tool_name = $1
           AND indexed_at <= $3
         GROUP BY record_type, record_key, record_hash
       ),
       latest AS (
         SELECT DISTINCT ON (record_type, record_key)
           record_type, record_key, record_hash, first_seen_at, first_indexed_at,
           last_run_id, source_object_sha256
         FROM versions
         ORDER BY record_type, record_key, first_indexed_at DESC,
                  first_seen_at DESC, last_run_id::text DESC, record_hash DESC
       )
       INSERT INTO ops.change_record_state (
         stream_key, record_key, entity, record_hash, first_seen_at,
         last_run_id, source_object_sha256, updated_at
       )
       SELECT
         $2,
         record_type || ':' || record_key,
         jsonb_build_object(
           'toolName', $1::text,
           'recordType', record_type,
           'recordKey', record_key
         ),
         record_hash,
         first_seen_at,
         last_run_id,
         source_object_sha256,
         now()
       FROM latest
       ON CONFLICT (stream_key, record_key) DO NOTHING`,
      [stream.dataset, stream.streamKey, upperBound],
    );
  } else {
    const relation = relationName(stream);
    const hash = quoteIdent(stream.hashColumn);
    const observed = quoteIdent(stream.observedAtColumn);
    const ingest = quoteIdent(stream.ingestWatermarkColumn);
    const { keys, recordKey, entity } = shopKeyExpressions(stream);
    result = await client.query(
      `WITH versions AS (
         SELECT
           ${keys},
           ${hash} AS record_hash,
           min(${observed}) AS first_seen_at,
           min(${ingest}) AS first_indexed_at,
           (array_agg(run_id::text
              ORDER BY ${ingest} ASC, ${observed} ASC, run_id::text ASC))[1]::uuid
             AS last_run_id,
           (array_agg(source_object_sha256
              ORDER BY ${ingest} ASC, ${observed} ASC, run_id::text ASC))[1]
             AS source_object_sha256
         FROM ${relation}
         WHERE shop_id = $1
           AND ${ingest} <= $3
         GROUP BY ${keys}, ${hash}
       ),
       latest AS (
         SELECT DISTINCT ON (${keys})
           ${keys}, record_hash, first_seen_at, first_indexed_at,
           last_run_id, source_object_sha256
         FROM versions
         ORDER BY ${keys}, first_indexed_at DESC, first_seen_at DESC,
                  last_run_id::text DESC, record_hash DESC
       )
       INSERT INTO ops.change_record_state (
         stream_key, record_key, entity, record_hash, first_seen_at,
         last_run_id, source_object_sha256, updated_at
       )
       SELECT
         $2,
         ${recordKey},
         ${entity},
         record_hash,
         first_seen_at,
         last_run_id,
         source_object_sha256,
         now()
       FROM latest
       ON CONFLICT (stream_key, record_key) DO NOTHING`,
      [stream.accountRef, stream.streamKey, upperBound],
    );
  }
  await client.query(
    `INSERT INTO ops.change_scan_state (
       stream_key, baseline_completed, scanned_through,
       last_scan_started_at, last_scan_completed_at, updated_at
     ) VALUES ($1, true, $2, $2, $2, now())
     ON CONFLICT (stream_key) DO UPDATE SET
       baseline_completed = true,
       scanned_through = EXCLUDED.scanned_through,
       last_scan_started_at = EXCLUDED.last_scan_started_at,
       last_scan_completed_at = EXCLUDED.last_scan_completed_at,
       last_error = NULL,
       updated_at = now()`,
    [stream.streamKey, upperBound],
  );
  return Number(result.rowCount ?? 0);
}

async function fetchIncrementalVersions(client, stream, lowerBound, upperBound) {
  if (stream.sourceKind === 'ads_index') {
    const result = await client.query(
      `WITH versions AS (
         SELECT
           record_type,
           record_key,
           record_hash,
           min(fetched_at) AS first_seen_at,
           min(indexed_at) AS first_indexed_at,
           (array_agg(run_id::text
              ORDER BY indexed_at ASC, fetched_at ASC, run_id::text ASC))[1]
             AS current_run_id,
           (array_agg(source_object_sha256
              ORDER BY indexed_at ASC, fetched_at ASC, run_id::text ASC))[1]
             AS source_object_sha256
         FROM ads.official_record_version
         WHERE tool_name = $1
           AND indexed_at > $2
           AND indexed_at <= $3
         GROUP BY record_type, record_key, record_hash
       )
       SELECT *
       FROM versions
       ORDER BY record_type, record_key, first_indexed_at ASC,
                first_seen_at ASC, current_run_id ASC, record_hash ASC`,
      [stream.dataset, lowerBound, upperBound],
    );
    return result.rows;
  }
  const relation = relationName(stream);
  const hash = quoteIdent(stream.hashColumn);
  const observed = quoteIdent(stream.observedAtColumn);
  const ingest = quoteIdent(stream.ingestWatermarkColumn);
  const { keys } = shopKeyExpressions(stream);
  const result = await client.query(
    `WITH versions AS (
       SELECT
         ${keys},
         ${hash} AS record_hash,
         min(${observed}) AS first_seen_at,
         min(${ingest}) AS first_indexed_at,
         (array_agg(run_id::text
            ORDER BY ${ingest} ASC, ${observed} ASC, run_id::text ASC))[1]
           AS current_run_id,
         (array_agg(source_object_sha256
            ORDER BY ${ingest} ASC, ${observed} ASC, run_id::text ASC))[1]
           AS source_object_sha256
       FROM ${relation}
       WHERE shop_id = $1
         AND ${ingest} > $2
         AND ${ingest} <= $3
       GROUP BY ${keys}, ${hash}
     )
     SELECT *
     FROM versions
     ORDER BY ${keys}, first_indexed_at ASC, first_seen_at ASC,
              current_run_id ASC, record_hash ASC`,
    [stream.accountRef, lowerBound, upperBound],
  );
  return result.rows;
}

function transitionEntity(stream, row) {
  if (stream.sourceKind === 'ads_index') {
    return {
      entity: {
        toolName: stream.dataset,
        recordType: row.record_type,
        recordKey: row.record_key,
      },
      recordKey: `${row.record_type}:${row.record_key}`,
    };
  }
  const entity = {};
  for (const column of stream.keyColumns) {
    entity[column] = row[column];
  }
  return {
    entity,
    recordKey: stream.keyColumns.map((column) => String(row[column])).join('|'),
  };
}

async function insertChangeEvents(client, stream, rows) {
  if (rows.length === 0) return 0;
  const batchSize = 400;
  let inserted = 0;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const values = [];
    const placeholders = [];
    let parameter = 1;
    for (const row of batch) {
      const { entity, recordKey } = transitionEntity(stream, row);
      const eventKey = buildChangeEventKey(stream, row);
      placeholders.push(
        `($${parameter}, $${parameter + 1}, $${parameter + 2}, $${parameter + 3}::jsonb, ` +
        `$${parameter + 4}, $${parameter + 5}, $${parameter + 6}, $${parameter + 7}, ` +
        `$${parameter + 8}, $${parameter + 9}, $${parameter + 10}, ` +
        `$${parameter + 11}, $${parameter + 12}::jsonb)`,
      );
      values.push(
        eventKey,
        stream.streamKey,
        recordKey,
        JSON.stringify(entity),
        row.previous_hash,
        row.current_hash,
        row.previous_first_seen_at,
        row.current_first_seen_at,
        row.previous_run_id,
        row.current_run_id,
        row.source_object_sha256,
        row.classification ?? 'hash_changed',
        JSON.stringify(row.details ?? {}),
      );
      parameter += 13;
    }
    const result = await client.query(
      `INSERT INTO ops.change_event (
         event_key, stream_key, record_key, entity, previous_hash, current_hash,
         previous_first_seen_at, current_first_seen_at, previous_run_id,
         current_run_id, source_object_sha256, classification, details
       ) VALUES ${placeholders.join(', ')}
       ON CONFLICT (event_key) DO NOTHING`,
      values,
    );
    inserted += result.rowCount;
  }
  return inserted;
}

export function buildChangeEventKey(stream, row) {
  const { recordKey } = transitionEntity(stream, row);
  return sha256(
    `${stream.streamKey}|${recordKey}|${row.previous_hash}|${row.current_hash}|` +
    `${toIso(row.current_first_seen_at)}|${row.current_run_id}`,
  );
}

export function applyIncrementalVersions(stream, rows, stateRows) {
  const states = new Map(
    stateRows.map((row) => [row.record_key, {
      recordKey: row.record_key,
      entity: row.entity,
      recordHash: row.record_hash,
      firstSeenAt: row.first_seen_at,
      runId: row.last_run_id,
      sourceObjectSha256: row.source_object_sha256,
      entityPresent: row.entity_present !== false,
    }]),
  );
  const changedStates = new Map();
  const events = [];
  for (const row of rows) {
    const { entity, recordKey } = transitionEntity(stream, row);
    const incoming = {
      recordKey,
      entity,
      recordHash: row.record_hash,
      firstSeenAt: row.first_seen_at,
      runId: row.current_run_id,
      sourceObjectSha256: row.source_object_sha256,
      entityPresent: true,
    };
    const previous = states.get(recordKey);
    if (!previous) {
      states.set(recordKey, incoming);
      changedStates.set(recordKey, incoming);
      continue;
    }
    const reappeared = previous.entityPresent === false;
    if (!reappeared && previous.recordHash === incoming.recordHash) continue;
    events.push({
      ...row,
      previous_hash: previous.recordHash,
      current_hash: incoming.recordHash,
      previous_first_seen_at: previous.firstSeenAt,
      current_first_seen_at: incoming.firstSeenAt,
      previous_run_id: previous.runId,
      current_run_id: incoming.runId,
      source_object_sha256: incoming.sourceObjectSha256,
      classification: reappeared ? 'entity_reappeared' : 'hash_changed',
      details: reappeared
        ? {
          recovered_via: 'incremental_collection_version',
          previous_hash_changed: previous.recordHash !== incoming.recordHash,
        }
        : {},
    });
    states.set(recordKey, incoming);
    changedStates.set(recordKey, incoming);
  }
  return {
    events,
    states: [...changedStates.values()],
  };
}

async function upsertChangeRecordStates(client, stream, states) {
  const batchSize = 400;
  for (let offset = 0; offset < states.length; offset += batchSize) {
    const batch = states.slice(offset, offset + batchSize);
    const values = [];
    const placeholders = [];
    let parameter = 1;
    for (const state of batch) {
      placeholders.push(
        `($${parameter}, $${parameter + 1}, $${parameter + 2}::jsonb, ` +
        `$${parameter + 3}, $${parameter + 4}, $${parameter + 5}, ` +
        `$${parameter + 6})`,
      );
      values.push(
        stream.streamKey,
        state.recordKey,
        JSON.stringify(state.entity),
        state.recordHash,
        state.firstSeenAt,
        state.runId,
        state.sourceObjectSha256,
      );
      parameter += 7;
    }
    await client.query(
      `INSERT INTO ops.change_record_state (
         stream_key, record_key, entity, record_hash, first_seen_at,
         last_run_id, source_object_sha256
       ) VALUES ${placeholders.join(', ')}
       ON CONFLICT (stream_key, record_key) DO UPDATE SET
         entity = EXCLUDED.entity,
         record_hash = EXCLUDED.record_hash,
         first_seen_at = EXCLUDED.first_seen_at,
         last_run_id = EXCLUDED.last_run_id,
         source_object_sha256 = EXCLUDED.source_object_sha256,
         entity_present = true,
         absent_since = NULL,
         absent_run_id = NULL,
         updated_at = now()`,
      values,
    );
  }
}

async function markChangeScanComplete(
  client,
  streamKey,
  startedAt,
  scannedThrough,
  inserted,
) {
  await client.query(
    `INSERT INTO ops.change_scan_state (
       stream_key, baseline_completed, scanned_through, last_scan_started_at,
       last_scan_completed_at, last_inserted_events, updated_at
     ) VALUES ($1, true, $2, $3, clock_timestamp(), $4, now())
     ON CONFLICT (stream_key) DO UPDATE SET
       baseline_completed = true,
       scanned_through = EXCLUDED.scanned_through,
       last_scan_started_at = EXCLUDED.last_scan_started_at,
       last_scan_completed_at = EXCLUDED.last_scan_completed_at,
       last_inserted_events = EXCLUDED.last_inserted_events,
       last_error = NULL,
       updated_at = now()`,
    [streamKey, scannedThrough, startedAt, inserted],
  );
}

export function maintenanceErrorEvidence(
  error,
  fallbackCode = 'CHANGE_SCAN_FAILED',
) {
  const candidate = typeof error?.code === 'string' ? error.code : '';
  const code = /^[A-Za-z0-9_.:-]{2,80}$/.test(candidate)
    ? candidate
    : fallbackCode;
  const fingerprint = crypto
    .createHash('sha256')
    .update(String(error?.message ?? error ?? ''))
    .digest('hex')
    .slice(0, 16);
  return { code, fingerprint };
}

export function formatMaintenanceError(errorEvidence) {
  return `${errorEvidence.code}; fingerprint=${errorEvidence.fingerprint}`;
}

async function markChangeScanFailed(
  client,
  streamKey,
  startedAt,
  errorEvidence,
) {
  await client.query(
    `INSERT INTO ops.change_scan_state (
       stream_key, baseline_completed, last_scan_started_at, last_error, updated_at
     ) VALUES ($1, false, $2, $3, now())
     ON CONFLICT (stream_key) DO UPDATE SET
       last_scan_started_at = EXCLUDED.last_scan_started_at,
       last_error = EXCLUDED.last_error,
       updated_at = now()`,
    [
      streamKey,
      startedAt,
      formatMaintenanceError(errorEvidence),
    ],
  );
}

async function detectChangeEvents(client, streams) {
  const summary = [];
  for (const stream of streams) {
    const upperResult = await client.query(
      `SELECT clock_timestamp() AS scan_upper,
              clock_timestamp() AS scan_started`,
    );
    const upperBound = upperResult.rows[0].scan_upper;
    const startedAt = upperResult.rows[0].scan_started;
    try {
      const stateResult = await client.query(
        `SELECT baseline_completed, scanned_through
           FROM ops.change_scan_state
          WHERE stream_key = $1`,
        [stream.streamKey],
      );
      const state = stateResult.rows[0];
      await client.query('BEGIN');
      if (!state?.baseline_completed) {
        const baselineRows = await initializeChangeBaseline(
          client,
          stream,
          upperBound,
        );
        await resolveWorkOrder(
          client,
          `change_scan_failure:${stream.streamKey}`,
          'Change scan baseline completed successfully.',
        );
        await client.query('COMMIT');
        summary.push({
          streamKey: stream.streamKey,
          baseline: true,
          baselineRows,
          transitionsObserved: 0,
          inserted: 0,
        });
        continue;
      }
      const rows = await fetchIncrementalVersions(
        client,
        stream,
        state.scanned_through,
        upperBound,
      );
      let eventCount = 0;
      if (rows.length > 0) {
        const keys = [...new Set(rows.map(
          (row) => transitionEntity(stream, row).recordKey,
        ))];
        const currentStates = await client.query(
          `SELECT record_key, entity, record_hash, first_seen_at,
                  last_run_id::text AS last_run_id, source_object_sha256,
                  entity_present
             FROM ops.change_record_state
            WHERE stream_key = $1
              AND record_key = ANY($2::text[])`,
          [stream.streamKey, keys],
        );
        const applied = applyIncrementalVersions(stream, rows, currentStates.rows);
        await upsertChangeRecordStates(client, stream, applied.states);
        await insertChangeEvents(client, stream, applied.events);
        eventCount = applied.events.length;
      }
      const snapshotResult = await reconcileAuthoritativeFullSnapshot(
        client,
        stream,
        upperBound,
      );
      const snapshotEvents = Number(snapshotResult.events ?? 0);
      eventCount += snapshotEvents;
      await markChangeScanComplete(
        client,
        stream.streamKey,
        startedAt,
        upperBound,
        eventCount,
      );
      await resolveWorkOrder(
        client,
        `change_scan_failure:${stream.streamKey}`,
        `Change scan succeeded at ${toIso(upperBound)}.`,
      );
      await client.query('COMMIT');
      summary.push({
        streamKey: stream.streamKey,
        baseline: false,
        baselineRows: 0,
        transitionsObserved: eventCount,
        inserted: eventCount,
        fullSnapshotEvents: snapshotEvents,
        fullSnapshotRunId: snapshotResult.runId ?? null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error?.fullSnapshotRunId) {
        await markFullSnapshotRunFailed(client, {
          streamKeys: [stream.streamKey],
          runId: error.fullSnapshotRunId,
          reason: error.code ?? 'FULL_SNAPSHOT_RECONCILIATION_FAILED',
        });
      }
      const errorEvidence = maintenanceErrorEvidence(error);
      await markChangeScanFailed(
        client,
        stream.streamKey,
        startedAt,
        errorEvidence,
      );
      await upsertWorkOrder(client, {
        dedupeKey: `change_scan_failure:${stream.streamKey}`,
        severity: 'P1',
        category: 'run_failure',
        streamKey: stream.streamKey,
        title: `A1 变化扫描失败: ${stream.streamKey}`,
        summary:
          `scan_started=${toIso(startedAt)}; ` +
          `error=${formatMaintenanceError(errorEvidence)}`,
        evidence: {
          streamKey: stream.streamKey,
          scanStartedAt: toIso(startedAt),
          errorCode: 'change_scan_failure',
          safeErrorCode: errorEvidence.code,
          errorFingerprint: errorEvidence.fingerprint,
        },
      });
      summary.push({
        streamKey: stream.streamKey,
        baseline: false,
        baselineRows: 0,
        transitionsObserved: 0,
        inserted: 0,
        errorCode: errorEvidence.code,
        errorFingerprint: errorEvidence.fingerprint,
      });
    }
  }
  return summary;
}

async function upsertWorkOrder(client, spec) {
  const existing = await client.query(
    `SELECT work_order_id, status
       FROM ops.work_order
      WHERE dedupe_key = $1`,
    [spec.dedupeKey],
  );
  const requestedStatus = spec.status ?? 'open';
  if (existing.rowCount === 0) {
    await client.query(
      `INSERT INTO ops.work_order (
         dedupe_key, severity, category, stream_key, title, summary,
         evidence, status, detected_at, last_seen_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, now(), now())`,
      [
        spec.dedupeKey,
        spec.severity,
        spec.category,
        spec.streamKey ?? null,
        spec.title,
        spec.summary,
        JSON.stringify(spec.evidence ?? {}),
        requestedStatus,
      ],
    );
    return 'inserted';
  }
  const current = existing.rows[0];
  const reopening = ['resolved', 'closed'].includes(current.status);
  const nextStatus = reopening
    ? requestedStatus
    : (spec.status ?? current.status);
  await client.query(
    `UPDATE ops.work_order
        SET severity = $2,
            category = $3,
            stream_key = $4,
            title = $5,
            summary = $6,
            evidence = $7::jsonb,
            status = $8,
            resolved_at = CASE WHEN $9 THEN NULL ELSE resolved_at END,
            resolution = CASE WHEN $9 THEN NULL ELSE resolution END,
            last_seen_at = now(),
            occurrence_count = occurrence_count + CASE WHEN $9 THEN 1 ELSE 0 END
      WHERE dedupe_key = $1`,
    [
      spec.dedupeKey,
      spec.severity,
      spec.category,
      spec.streamKey ?? null,
      spec.title,
      spec.summary,
      JSON.stringify(spec.evidence ?? {}),
      nextStatus,
      reopening,
    ],
  );
  return reopening ? 'reopened' : 'updated';
}

async function resolveWorkOrder(client, dedupeKey, resolution) {
  await client.query(
    `UPDATE ops.work_order
        SET status = 'resolved',
            resolved_at = COALESCE(resolved_at, now()),
            resolution = $2,
            last_seen_at = now()
      WHERE dedupe_key = $1
        AND status NOT IN ('resolved', 'closed')`,
    [dedupeKey, resolution],
  );
}

function formatAge(seconds) {
  if (seconds === null || seconds === undefined) return 'unknown';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export async function syncFreshnessOrders(
  client,
  statuses,
  streams,
  blockedStreamKeys = new Set(),
) {
  let opened = 0;
  const streamsByKey = new Map(streams.map((stream) => [stream.streamKey, stream]));
  for (const item of statuses) {
    const dedupeKey = `stream_freshness:${item.streamKey}`;
    const definition = streamsByKey.get(item.streamKey);
    if (blockedStreamKeys.has(item.streamKey)) {
      await resolveWorkOrder(
        client,
        dedupeKey,
        'External capability permission blockage is tracked separately; stream freshness was not advanced.',
      );
      continue;
    }
    if (item.status === 'fresh' || item.status === 'failed') {
      await resolveWorkOrder(
        client,
        dedupeKey,
        item.status === 'fresh'
          ? `Stream observed fresh at ${new Date().toISOString()}.`
          : 'Freshness order is closed while stream status is failed; see the separate failure order.',
      );
      continue;
    }
    const severity = item.status === 'late' ? 'P2' : 'P1';
    const title =
      item.status === 'never'
        ? `数据流从未观测: ${item.streamKey}`
        : `数据流超过时效: ${item.streamKey}`;
    const summary =
      `status=${item.status}; age=${formatAge(item.ageSeconds)}; ` +
      `sla=${formatAge(item.slaSeconds)}; last_observed=${item.lastObservedAt ?? 'null'}; ` +
      `rows=${item.rowCount}`;
    const action = await upsertWorkOrder(client, {
      dedupeKey,
      severity,
      category: 'freshness',
      streamKey: item.streamKey,
      title,
      summary,
      evidence: {
        status: item.status,
        ageSeconds: item.ageSeconds,
        slaSeconds: item.slaSeconds,
        lastObservedAt: item.lastObservedAt,
        rowCount: item.rowCount,
        scheduleMinutes: definition?.scheduleMinutes ?? null,
        collectorScript: definition?.collectorScript ?? null,
        notes: definition?.notes ?? null,
      },
    });
    if (action === 'inserted' || action === 'reopened') opened += 1;
  }
  return opened;
}

export async function syncRunFailureOrders(client, streams) {
  let opened = 0;
  const blockedStreamKeys = new Set();
  const streamsByCommand = new Map();
  for (const stream of streams) {
    if (!stream.collectorCommand) continue;
    const keys = streamsByCommand.get(stream.collectorCommand) ?? [];
    keys.push(stream.streamKey);
    streamsByCommand.set(stream.collectorCommand, keys);
  }
  const commands = [...streamsByCommand.keys()];
  const activeFailures = new Set();
  const activeBlockages = new Set();
  if (commands.length === 0) {
    await client.query(
      `UPDATE ops.work_order
          SET status = 'resolved',
              resolved_at = COALESCE(resolved_at, now()),
              resolution = 'No A1-maintained collector command is registered.',
              last_seen_at = now()
        WHERE category = 'run_failure'
          AND status NOT IN ('resolved', 'closed')
          AND evidence->>'command' = ANY($1::text[])`,
      [A1_COLLECTOR_COMMANDS],
    );
    return { opened, blockedStreamKeys };
  }
  const runs = await client.query(
    `SELECT DISTINCT ON (command)
            run_id::text AS run_id, command, status, started_at, completed_at,
            left(coalesce(error_message, ''), 500) AS error_message
       FROM meta.ingestion_run
      WHERE command = ANY($1::text[])
        AND status IN ('succeeded', 'failed', 'partial')
      ORDER BY command, started_at DESC, completed_at DESC NULLS LAST,
               run_id::text DESC`,
    [commands],
  );
  for (const run of runs.rows) {
    const dedupeKey = `run_failure:${run.command}`;
    const affectedStreams = streamsByCommand.get(run.command) ?? [];
    const blockage = run.status === 'succeeded'
      ? null
      : classifyCollectorRunBlockage({
        command: run.command,
        errorMessage: run.error_message,
      });
    if (blockage) {
      for (const streamKey of affectedStreams) {
        blockedStreamKeys.add(streamKey);
      }
      const blockageDedupeKey = `capability_blockage:${run.command}`;
      activeBlockages.add(blockageDedupeKey);
      await resolveWorkOrder(
        client,
        dedupeKey,
        `Latest terminal run is blocked by ${blockage.officialApiCode}; tracked by ${blockageDedupeKey}.`,
      );
      const action = await upsertWorkOrder(client, {
        dedupeKey: blockageDedupeKey,
        severity: 'P2',
        category: 'decision',
        status: 'waiting_decision',
        streamKey: null,
        title: `外部能力权限阻塞: ${run.command}`,
        summary:
          `run_id=${run.run_id}; official_api_code=${blockage.officialApiCode}; ` +
          `affected_streams=${affectedStreams.join(',')}; ` +
          `required_action=${blockage.requiredAction}`,
        evidence: {
          ...blockage,
          command: run.command,
          runId: run.run_id,
          runStatus: run.status,
          startedAt: toIso(run.started_at),
          completedAt: toIso(run.completed_at),
          affectedStreams,
        },
      });
      if (action === 'inserted' || action === 'reopened') opened += 1;
      continue;
    }
    if (run.status === 'succeeded') {
      await resolveWorkOrder(
        client,
        dedupeKey,
        `Latest terminal run succeeded for command ${run.command}.`,
      );
      continue;
    }
    activeFailures.add(dedupeKey);
    const severity = run.status === 'failed' ? 'P1' : 'P2';
    const action = await upsertWorkOrder(client, {
      dedupeKey,
      severity,
      category: 'run_failure',
      streamKey: affectedStreams.length === 1 ? affectedStreams[0] : null,
      title: `采集任务 ${run.status}: ${run.command}`,
      summary:
        `run_id=${run.run_id}; started=${toIso(run.started_at)}; ` +
        `completed=${toIso(run.completed_at)}; ` +
        `error=${run.error_message || 'null'}`,
      evidence: {
        runId: run.run_id,
        command: run.command,
        status: run.status,
        startedAt: toIso(run.started_at),
        completedAt: toIso(run.completed_at),
        errorMessage: run.error_message || null,
        affectedStreams,
      },
    });
    if (action === 'inserted' || action === 'reopened') opened += 1;
  }
  const existing = await client.query(
    `SELECT dedupe_key, evidence->>'command' AS command
       FROM ops.work_order
      WHERE category = 'run_failure'
        AND status NOT IN ('resolved', 'closed')
        AND evidence->>'command' = ANY($1::text[])`,
    [commands],
  );
  for (const order of existing.rows) {
    if (!activeFailures.has(order.dedupe_key)) {
      await resolveWorkOrder(
        client,
        order.dedupe_key,
        order.command
          ? `Command ${order.command} is no longer a registered active failure.`
          : 'Command is no longer registered for A1 maintenance.',
      );
    }
  }
  const existingBlockages = await client.query(
    `SELECT dedupe_key, evidence->>'command' AS command
       FROM ops.work_order
      WHERE category = 'decision'
        AND status NOT IN ('resolved', 'closed')
        AND evidence->>'blockageKind' = 'external_permission_blockage'
        AND evidence->>'command' = ANY($1::text[])`,
    [commands],
  );
  for (const order of existingBlockages.rows) {
    if (!activeBlockages.has(order.dedupe_key)) {
      await resolveWorkOrder(
        client,
        order.dedupe_key,
        order.command
          ? `Latest terminal run for ${order.command} no longer reports this external permission blockage.`
          : 'External permission blockage is no longer observed.',
      );
    }
  }
  return { opened, blockedStreamKeys };
}

function pidIsAlive(pid) {
  const normalized = Number(pid);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) {
    return null;
  }
  try {
    process.kill(normalized, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

export function shouldRecoverStaleRun({
  pid,
  pidAlive = null,
  lastHeartbeatAt,
  now = new Date(),
}) {
  const heartbeatMs = new Date(lastHeartbeatAt).getTime();
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(heartbeatMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const ageMs = nowMs - heartbeatMs;
  if (ageMs < RUN_HEARTBEAT_TIMEOUT_MS) {
    return false;
  }
  const hasPid =
    pid !== null &&
    pid !== undefined &&
    pid !== '' &&
    Number.isSafeInteger(Number(pid)) &&
    Number(pid) > 0;
  if (hasPid) {
    // A registered process is only recoverable when the OS confirms it is gone.
    return pidAlive === false;
  }
  // Legacy runs have no PID. Require a longer grace period and never recover
  // solely because the new 10-minute heartbeat window elapsed.
  return ageMs >= RUN_HEARTBEAT_LEGACY_TIMEOUT_MS;
}

export async function recoverStaleRunningRuns(client, now = new Date()) {
  const cutoff = new Date(now.getTime() - RUN_HEARTBEAT_TIMEOUT_MS);
  const candidates = await client.query(
    `SELECT run_id, command, started_at,
            metadata->>'pid' AS pid,
            coalesce(
              CASE
                WHEN metadata->>'heartbeat_at' ~
                     '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                  THEN (metadata->>'heartbeat_at')::timestamptz
                ELSE NULL
              END,
              started_at
            ) AS last_heartbeat_at
       FROM meta.ingestion_run
      WHERE status = 'running'
        AND command = ANY($2::text[])
        AND coalesce(
              CASE
                WHEN metadata->>'heartbeat_at' ~
                     '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                  THEN (metadata->>'heartbeat_at')::timestamptz
                ELSE NULL
              END,
              started_at
            ) < $1::timestamptz
      ORDER BY started_at`,
    [cutoff, A1_COLLECTOR_COMMANDS],
  );
  const recoverable = candidates.rows.filter((run) =>
    shouldRecoverStaleRun({
      pid: run.pid,
      pidAlive: run.pid ? pidIsAlive(run.pid) : null,
      lastHeartbeatAt: run.last_heartbeat_at,
      now,
    }),
  );
  if (recoverable.length === 0) {
    return { runs: [], failedFullSnapshotRuns: 0 };
  }
  const result = await client.query(
    `UPDATE meta.ingestion_run AS run
        SET status = 'failed',
            completed_at = $2::timestamptz,
            error_message = 'interrupted_heartbeat_timeout',
            metadata = run.metadata || jsonb_build_object(
              'heartbeat_timeout_recovered', true,
              'heartbeat_timeout_recovered_at', $2::text,
              'last_heartbeat_at',
                coalesce(
                  CASE
                    WHEN run.metadata->>'heartbeat_at' ~
                         '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                      THEN (run.metadata->>'heartbeat_at')::timestamptz
                    ELSE NULL
                  END,
                  run.started_at
                ),
              'interruption_reason', 'interrupted_heartbeat_timeout'
            )
      WHERE run.run_id = ANY($1::uuid[])
        AND run.status = 'running'
        AND coalesce(
              CASE
                WHEN run.metadata->>'heartbeat_at' ~
                     '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                  THEN (run.metadata->>'heartbeat_at')::timestamptz
                ELSE NULL
              END,
              run.started_at
            ) < $3::timestamptz
      RETURNING run.run_id::text AS run_id, run.command,
                run.started_at, run.completed_at,
                run.metadata->>'last_heartbeat_at' AS last_heartbeat_at`,
    [
      recoverable.map((run) => run.run_id),
      now,
      cutoff,
    ],
  );
  if (result.rowCount === 0) {
    return { runs: [], failedFullSnapshotRuns: 0 };
  }
  const recoveredRunIds = result.rows.map((run) => run.run_id);
  const fullSnapshotResult = await client.query(
    `UPDATE ops.full_snapshot_run AS snapshot
        SET status = 'failed',
            completed_at = coalesce(snapshot.completed_at, $2::timestamptz),
            metadata = snapshot.metadata || jsonb_build_object(
              'failure_reason', 'interrupted_heartbeat_timeout',
              'invalidated_by_ingestion_recovery', true,
              'recovered_at', $2::text
            ),
            updated_at = now()
      WHERE snapshot.run_id = ANY($1::uuid[])
        AND snapshot.status = 'in_progress'
      RETURNING snapshot.stream_key, snapshot.run_id::text AS run_id`,
    [recoveredRunIds, now],
  );
  return {
    runs: result.rows,
    failedFullSnapshotRuns: fullSnapshotResult.rowCount,
  };
}

async function syncOfficialToolFailureOrders(client, statuses, streams) {
  const toolNames = streams
    .filter((stream) => stream.sourceKind === 'ads_index')
    .map((stream) => stream.dataset);
  if (toolNames.length === 0) return 0;

  let opened = 0;
  const activeFailures = new Set();
  for (const item of statuses) {
    const call = item.officialToolCall;
    if (!call || !isOfficialToolCallFailure(call.status)) continue;
    const failure = classifyOfficialToolFailure(call);
    activeFailures.add(call.toolName);
    const action = await upsertWorkOrder(client, {
      dedupeKey: `ads_tool_failure:${call.toolName}`,
      severity: 'P1',
      category: 'run_failure',
      streamKey: item.streamKey,
      title: `Ads 官方接口异常: ${failure.label} (${call.toolName})`,
      summary:
        `kind=${failure.kind}; tool=${call.toolName}; run_id=${call.runId}; ` +
        `status=${call.status}; api_code=${call.apiCode ?? 'null'}; ` +
        `api_message=${String(call.apiMessage ?? 'null').slice(0, 500)}; ` +
        `requests=${call.requestCount}; responses=${call.responseCount}; ` +
        `rows=${call.rowCount}; fetched=${call.latestFetchedAt ?? 'null'}`,
      evidence: {
        toolName: call.toolName,
        runId: call.runId,
        status: call.status,
        failureKind: failure.kind,
        failureLabel: failure.label,
        apiCode: call.apiCode,
        apiMessage: call.apiMessage,
        latestFetchedAt: call.latestFetchedAt,
        requestCount: call.requestCount,
        responseCount: call.responseCount,
        rowCount: call.rowCount,
      },
    });
    if (action === 'inserted' || action === 'reopened') opened += 1;
  }

  const existing = await client.query(
    `SELECT dedupe_key, evidence->>'toolName' AS tool_name
       FROM ops.work_order
      WHERE category = 'run_failure'
        AND status NOT IN ('resolved', 'closed')
        AND evidence ? 'toolName'
        AND evidence->>'toolName' = ANY($1::text[])`,
    [toolNames],
  );
  for (const order of existing.rows) {
    if (!activeFailures.has(order.tool_name)) {
      await resolveWorkOrder(
        client,
        order.dedupe_key,
        `Latest official Ads tool call is no longer an error: ${order.tool_name}.`,
      );
    }
  }
  return opened;
}

function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
}

async function loadSourceObjectRows(client, objectShas) {
  const valid = [...new Set(objectShas)]
    .filter((value) => SHA256_PATTERN.test(value));
  if (valid.length === 0) return new Map();
  const result = await client.query(
    `SELECT sha256, object_rel_path, byte_size
       FROM meta.source_object
      WHERE sha256 = ANY($1::text[])`,
    [valid],
  );
  return new Map(result.rows.map((row) => [row.sha256, row]));
}

async function ensureObjectCheckCache(client, context, objectShas) {
  const missing = [...new Set(objectShas)]
    .filter((value) =>
      SHA256_PATTERN.test(value) && !context.loadedObjectChecks.has(value));
  if (missing.length === 0) return;
  const result = await client.query(
    `SELECT sha256, status, reason, actual_sha256, actual_byte_size, checked_at
       FROM ops.source_object_check
      WHERE sha256 = ANY($1::text[])`,
    [missing],
  );
  for (const row of result.rows) {
    context.objectChecks.set(row.sha256, row);
  }
  for (const value of missing) {
    context.loadedObjectChecks.add(value);
  }
}

function collectionReferencePairs(rows) {
  const pairs = new Map();
  for (const row of rows ?? []) {
    if (!row.run_id || !SHA256_PATTERN.test(row.source_object_sha256)) continue;
    pairs.set(
      manifestPairKey(row.run_id, row.source_object_sha256),
      {
        runId: row.run_id,
        objectSha256: row.source_object_sha256,
      },
    );
  }
  return [...pairs.values()];
}

async function loadCollectionEncryptedReferences(client, pairs) {
  const references = new Map();
  for (let offset = 0; offset < pairs.length; offset += INTEGRITY_BATCH_SIZE) {
    const batch = pairs.slice(offset, offset + INTEGRITY_BATCH_SIZE);
    const runIds = [...new Set(batch.map((pair) => pair.runId))];
    const objectShas = [...new Set(batch.map((pair) => pair.objectSha256))];
    const result = await client.query(
      `SELECT cp.envelope_id::text AS envelope_id,
              cp.run_id::text AS run_id,
              cp.source_system,
              cp.source_account_ref,
              cp.dataset,
              cp.status,
              cp.raw_sha256,
              cp.raw_byte_length,
              cp.payload_id::text AS payload_id,
              ep.payload_id::text AS encrypted_payload_id,
              ep.raw_object_sha256,
              ep.byte_size AS encrypted_byte_size
         FROM meta.collection_page cp
         LEFT JOIN meta.encrypted_payload ep
           ON ep.payload_id = cp.payload_id
        WHERE cp.run_id = ANY($1::uuid[])
          AND cp.raw_sha256 = ANY($2::text[])`,
      [runIds, objectShas],
    );
    for (const row of result.rows) {
      const key = manifestPairKey(row.run_id, row.raw_sha256);
      const group = references.get(key) ?? [];
      group.push(row);
      references.set(key, group);
    }
  }
  return references;
}

async function checkCollectionObjectReferences(
  client,
  context,
  report,
  objectShas,
  stream,
  rows,
) {
  const unique = [...new Set(objectShas)];
  let invalidCount = 0;
  for (const value of unique) {
    if (!SHA256_PATTERN.test(String(value ?? ''))) invalidCount += 1;
  }
  if (invalidCount > 0) {
    for (let index = 0; index < invalidCount; index += 1) {
      report.add('invalid_source_object_sha256');
    }
  }
  const valid = unique.filter((value) => SHA256_PATTERN.test(value));
  const objects = await loadSourceObjectRows(client, valid);
  for (const value of valid) {
    if (!objects.has(value)) {
      report.add('source_object_ref_missing', value);
    }
  }
  const pairs = collectionReferencePairs(rows).filter((pair) =>
    valid.includes(pair.objectSha256),
  );
  const references = await loadCollectionEncryptedReferences(client, pairs);
  const dataset = expectedCollectionDataset(stream.streamKey);
  if (!dataset) {
    report.add('collection_source_scope_mismatch');
    return {
      referencedObjects: valid.length,
      readObjects: 0,
      cacheSkippedObjects: 0,
    };
  }

  let store;
  try {
    store = await context.getEncryptedPayloadStore();
  } catch {
    store = null;
  }
  const encryptedVerifications = context.encryptedVerifications ??
    new Map();
  context.encryptedVerifications = encryptedVerifications;
  let readObjects = 0;
  let cacheSkippedObjects = 0;

  for (const pair of pairs) {
    const object = objects.get(pair.objectSha256);
    if (!object) continue;
    const matchingPages =
      references.get(manifestPairKey(pair.runId, pair.objectSha256)) ?? [];
    if (matchingPages.length === 0) {
      report.add('encrypted_payload_ref_missing', pair.objectSha256);
      continue;
    }
    const pageClassification = classifyCollectionObjectPages({
      object,
      pages: matchingPages,
      accountRef: stream.accountRef,
      dataset,
    });
    for (const code of pageClassification.codes) {
      report.add(code, pair.objectSha256);
    }
    for (const { page, metadata } of pageClassification.pages) {
      const payloadId = metadata.payloadId ?? storagePayloadId(page);
      if (!payloadId) continue;
      const verificationKey = [
        payloadId,
        pair.objectSha256,
        String(object.byte_size),
      ].join('|');
      let verification = encryptedVerifications.get(verificationKey);
      if (!verification) {
        readObjects += 1;
        verification = await verifyEncryptedCollectionObject({
          client,
          store,
          payloadId,
          expectedSha256: pair.objectSha256,
          expectedByteSize: object.byte_size,
        });
        encryptedVerifications.set(verificationKey, verification);
      } else {
        cacheSkippedObjects += 1;
      }
      for (const code of verification.codes) {
        report.add(code, pair.objectSha256);
      }
    }
  }
  return {
    referencedObjects: valid.length,
    readObjects,
    cacheSkippedObjects,
  };
}

function storagePayloadId(page) {
  if (page?.encrypted_payload_id !== null &&
      page?.encrypted_payload_id !== undefined) {
    return String(page.encrypted_payload_id);
  }
  if (page?.payload_id !== null && page?.payload_id !== undefined) {
    return String(page.payload_id);
  }
  return null;
}

async function verifySourceObjectOnDisk(context, object) {
  const relativePath = String(object.object_rel_path ?? '');
  const configuredRoot = path.resolve(platformRoot);
  let codes = [];
  let actualSha256 = null;
  let actualByteSize = null;
  if (relativePath.length === 0 || path.isAbsolute(relativePath)) {
    codes = ['source_object_path_escape'];
  } else {
    const candidate = path.resolve(configuredRoot, relativePath);
    if (!isPathInside(configuredRoot, candidate)) {
      codes = ['source_object_path_escape'];
    } else {
      let realRoot;
      try {
        context.realRootPromise ??= fs.realpath(configuredRoot);
        realRoot = await context.realRootPromise;
      } catch {
        codes = ['source_object_unreadable'];
      }
      if (codes.length === 0) {
        let realCandidate;
        try {
          realCandidate = await fs.realpath(candidate);
        } catch (error) {
          codes = [
            error?.code === 'ENOENT'
              ? 'source_object_missing'
              : 'source_object_unreadable',
          ];
        }
        if (codes.length === 0 && !isPathInside(realRoot, realCandidate)) {
          codes = ['source_object_path_escape'];
        }
        if (codes.length === 0) {
          let bytes;
          try {
            bytes = await fs.readFile(realCandidate);
          } catch (error) {
            codes = [
              error?.code === 'ENOENT'
                ? 'source_object_missing'
                : 'source_object_unreadable',
            ];
          }
          if (bytes) {
            const inspection = inspectSourceObjectBytes(
              bytes,
              object.sha256,
              object.byte_size,
            );
            codes = inspection.codes;
            actualSha256 = inspection.actualSha256;
            actualByteSize = inspection.actualByteSize;
          }
        }
      }
    }
  }
  return {
    sha256: object.sha256,
    checked_at: context.now,
    status: codes.length === 0 ? 'ok' : 'error',
    reason: codes.length === 0 ? null : codes.join(','),
    actual_sha256: actualSha256,
    actual_byte_size: actualByteSize,
    codes,
  };
}

async function persistObjectChecks(client, context, checks) {
  if (checks.length === 0) return;
  const payload = checks.map((check) => ({
    sha256: check.sha256,
    checked_at: toIso(check.checked_at),
    status: check.status,
    reason: check.reason,
    actual_sha256: check.actual_sha256,
    actual_byte_size: check.actual_byte_size,
  }));
  await client.query(
    `INSERT INTO ops.source_object_check (
       sha256, checked_at, status, reason, actual_sha256, actual_byte_size,
       updated_at
     )
     SELECT sha256, checked_at, status, reason, actual_sha256,
            actual_byte_size, now()
       FROM jsonb_to_recordset($1::jsonb) AS item(
         sha256 text,
         checked_at timestamptz,
         status text,
         reason text,
         actual_sha256 text,
         actual_byte_size bigint
       )
     ON CONFLICT (sha256) DO UPDATE SET
       checked_at = EXCLUDED.checked_at,
       status = EXCLUDED.status,
       reason = EXCLUDED.reason,
       actual_sha256 = EXCLUDED.actual_sha256,
       actual_byte_size = EXCLUDED.actual_byte_size,
       updated_at = now()`,
    [JSON.stringify(payload)],
  );
  for (const check of checks) {
    context.objectChecks.set(check.sha256, check);
    context.verificationResults.set(check.sha256, {
      codes: check.codes,
      mode: 'read',
    });
    context.verifiedThisRun.add(check.sha256);
  }
}

async function checkObjectReferences(
  client,
  context,
  report,
  objectShas,
  stream,
  rows = [],
) {
  if (stream?.sourceKind === 'collection_versions') {
    return checkCollectionObjectReferences(
      client,
      context,
      report,
      objectShas,
      stream,
      rows,
    );
  }
  const unique = [...new Set(objectShas)];
  let invalidCount = 0;
  for (const value of unique) {
    if (!SHA256_PATTERN.test(String(value ?? ''))) {
      invalidCount += 1;
    }
  }
  if (invalidCount > 0) {
    for (let index = 0; index < invalidCount; index += 1) {
      report.add('invalid_source_object_sha256');
    }
  }
  const valid = unique.filter((value) => SHA256_PATTERN.test(value));
  const objects = await loadSourceObjectRows(client, valid);
  for (const value of valid) {
    if (!objects.has(value)) {
      report.add('source_object_ref_missing', value);
    }
  }
  await ensureObjectCheckCache(client, context, valid);
  const candidates = [...objects.values()];
  const planned = selectObjectsToVerify(
    candidates,
    context.objectChecks,
    {
      forceFull: context.forceFull,
      verifiedThisRun: context.verifiedThisRun,
    },
  );
  let readObjects = 0;
  for (
    let offset = 0;
    offset < planned.length;
    offset += INTEGRITY_BATCH_SIZE
  ) {
    const batch = planned.slice(offset, offset + INTEGRITY_BATCH_SIZE);
    const checks = [];
    for (let batchOffset = 0; batchOffset < batch.length; batchOffset += 32) {
      const chunk = batch.slice(batchOffset, batchOffset + 32);
      const chunkChecks = await Promise.all(
        chunk.map((object) => verifySourceObjectOnDisk(context, object)),
      );
      checks.push(...chunkChecks);
    }
    await persistObjectChecks(client, context, checks);
    for (const check of checks) {
      readObjects += 1;
      for (const code of check.codes) {
        report.add(code, check.sha256);
      }
    }
  }
  return {
    referencedObjects: valid.length,
    readObjects,
    cacheSkippedObjects: Math.max(0, candidates.length - readObjects),
  };
}

function manifestPairKey(runId, objectSha256) {
  return `${runId}|${objectSha256}`;
}

async function checkSameRunManifests(
  client,
  stream,
  report,
  rows,
) {
  const pairs = new Map();
  for (const row of rows) {
    if (!row.run_id || !SHA256_PATTERN.test(row.source_object_sha256)) continue;
    pairs.set(
      manifestPairKey(row.run_id, row.source_object_sha256),
      {
        runId: row.run_id,
        objectSha256: row.source_object_sha256,
      },
    );
  }
  const pairList = [...pairs.values()];
  if (stream.sourceKind === 'collection_versions') {
    const manifestRows = [];
    for (let offset = 0; offset < pairList.length; offset += INTEGRITY_BATCH_SIZE) {
      const batch = pairList.slice(offset, offset + INTEGRITY_BATCH_SIZE);
      const runIds = [...new Set(batch.map((pair) => pair.runId))];
      const objectShas = [...new Set(batch.map((pair) => pair.objectSha256))];
      const result = await client.query(
        `SELECT cp.run_id::text AS run_id,
                cp.raw_sha256,
                cp.status,
                cp.source_system,
                cp.source_account_ref,
                cp.dataset,
                ir.status AS run_status
           FROM meta.collection_page cp
           JOIN meta.ingestion_run ir ON ir.run_id = cp.run_id
          WHERE cp.run_id = ANY($1::uuid[])
            AND cp.raw_sha256 = ANY($2::text[])`,
        [runIds, objectShas],
      );
      manifestRows.push(...result.rows);
    }
    const findings = classifyCollectionManifestIntegrity({
      rows,
      manifestRows,
      stream,
    });
    for (const finding of findings) {
      report.add(finding.code, finding.objectSha256);
    }
    return;
  }
  const existing = new Set();
  for (let offset = 0; offset < pairList.length; offset += INTEGRITY_BATCH_SIZE) {
    const batch = pairList.slice(offset, offset + INTEGRITY_BATCH_SIZE);
    const runIds = [...new Set(batch.map((pair) => pair.runId))];
    const objectShas = [...new Set(batch.map((pair) => pair.objectSha256))];
    let result;
    if (stream.sourceKind === 'ads_index') {
      result = await client.query(
        `SELECT DISTINCT run_id::text AS run_id, object_sha256
           FROM meta.api_response
          WHERE source_name = $1
            AND run_id = ANY($2::uuid[])
            AND object_sha256 = ANY($3::text[])`,
        [
          `${ADS_PROVIDER}:${stream.dataset}`,
          runIds,
          objectShas,
        ],
      );
    } else {
      result = await client.query(
        `SELECT DISTINCT run_id::text AS run_id, object_sha256
           FROM meta.api_response
          WHERE run_id = ANY($1::uuid[])
            AND object_sha256 = ANY($2::text[])`,
        [runIds, objectShas],
      );
    }
    const wanted = new Set(batch.map(
      (pair) => manifestPairKey(pair.runId, pair.objectSha256),
    ));
    for (const row of result.rows) {
      const key = manifestPairKey(row.run_id, row.object_sha256);
      if (wanted.has(key)) existing.add(key);
    }
  }
  for (const row of rows) {
    if (!row.run_id || !SHA256_PATTERN.test(row.source_object_sha256)) continue;
    const key = manifestPairKey(row.run_id, row.source_object_sha256);
    if (!existing.has(key)) {
      report.add('same_run_manifest_missing', row.source_object_sha256);
    }
  }
}

async function checkAdsResponseCounts(client, stream, report) {
  const result = await client.query(
    `SELECT t.run_id::text AS run_id,
            t.response_count,
            count(a.event_id)::int AS actual_response_count
       FROM ads.official_tool_run t
       LEFT JOIN meta.api_response a
         ON a.run_id = t.run_id
        AND a.source_name = $2
      WHERE t.tool_name = $1
      GROUP BY t.run_id, t.response_count`,
    [stream.dataset, `${ADS_PROVIDER}:${stream.dataset}`],
  );
  for (const row of result.rows) {
    if (Number(row.response_count) !== Number(row.actual_response_count)) {
      report.add('ads_response_count_mismatch');
    }
  }
}

async function fetchIntegrityRows(
  client,
  stream,
  {
    full,
    lowerBound,
    upperBound,
  },
) {
  if (stream.sourceKind === 'ads_index') {
    if (full) {
      return client.query(
        `SELECT run_id::text AS run_id, source_object_sha256,
                record_hash AS stored_hash, payload
           FROM ads.official_record_version
          WHERE tool_name = $1
            AND indexed_at <= $2`,
        [stream.dataset, upperBound],
      );
    }
    return client.query(
      `SELECT run_id::text AS run_id, source_object_sha256,
              record_hash AS stored_hash, payload
         FROM ads.official_record_version
        WHERE tool_name = $1
          AND indexed_at > $2
          AND indexed_at <= $3`,
      [stream.dataset, lowerBound, upperBound],
    );
  }

  const relation = relationName(stream);
  const storedHash = quoteIdent(stream.hashColumn);
  const ingest = quoteIdent(stream.ingestWatermarkColumn);
  if (full) {
    return client.query(
      `SELECT run_id::text AS run_id, source_object_sha256,
              ${storedHash} AS stored_hash, payload
         FROM ${relation}
        WHERE shop_id = $1
          AND ${ingest} <= $2`,
      [stream.accountRef, upperBound],
    );
  }
  return client.query(
    `SELECT run_id::text AS run_id, source_object_sha256,
            ${storedHash} AS stored_hash, payload
       FROM ${relation}
      WHERE shop_id = $1
        AND ${ingest} > $2
        AND ${ingest} <= $3`,
    [stream.accountRef, lowerBound, upperBound],
  );
}

async function fetchTrackingChildRows(
  client,
  stream,
  {
    full,
    lowerBound,
    upperBound,
  },
) {
  const bounds = full
    ? 'AND c.created_at <= $2'
    : 'AND c.created_at > $2 AND c.created_at <= $3';
  const values = full
    ? [stream.accountRef, upperBound]
    : [stream.accountRef, lowerBound, upperBound];
  const result = await client.query(
    `SELECT c.run_id::text AS run_id,
            c.source_object_sha256,
            c.event_record_hash AS stored_hash,
            c.payload,
            c.tracking_response_hash,
            p.response_hash AS parent_response_hash,
            p.run_id::text AS parent_run_id,
            p.source_object_sha256 AS parent_source_object_sha256,
            p.fetched_at AS parent_fetched_at,
            c.fetched_at
       FROM core.order_tracking_event_snapshot c
       LEFT JOIN core.order_tracking_snapshot p
         ON p.shop_id = c.shop_id
        AND p.order_id = c.order_id
        AND p.response_hash = c.tracking_response_hash
      WHERE c.shop_id = $1
        ${bounds}`,
    values,
  );
  return result.rows;
}

function sameInstant(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return new Date(left).getTime() === new Date(right).getTime();
}

function checkStoredHashes(report, rows, {
  trackingEvent = false,
  stream = null,
} = {}) {
  for (const row of rows) {
    if (stream?.sourceKind === 'collection_versions') {
      const payloadIntegrity = validateCollectionPayload(stream.streamKey, row.payload);
      for (const code of payloadIntegrity.codes) {
        report.add(code, row.source_object_sha256);
      }
    }
    if (!SHA256_PATTERN.test(row.stored_hash ?? '')) {
      report.add(
        trackingEvent
          ? 'invalid_tracking_event_hash_format'
          : 'invalid_record_hash_format',
        row.source_object_sha256,
      );
      continue;
    }
    if (recordHash(row.payload) !== row.stored_hash) {
      report.add(
        trackingEvent
          ? 'tracking_event_hash_mismatch'
          : 'record_hash_mismatch',
        row.source_object_sha256,
      );
    }
  }
}

async function persistIntegrityState(client, {
  streamKey,
  scannedThrough,
  checkedAt,
  lastFullCheckedAt,
  result,
  previousState,
  errorMessage = null,
}) {
  await client.query(
    `INSERT INTO ops.integrity_scan_state (
       stream_key, scanned_through, last_checked_at, last_full_checked_at,
       last_ok, finding_count, details, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, now())
     ON CONFLICT (stream_key) DO UPDATE SET
       scanned_through = EXCLUDED.scanned_through,
       last_checked_at = EXCLUDED.last_checked_at,
       last_full_checked_at = EXCLUDED.last_full_checked_at,
       last_ok = EXCLUDED.last_ok,
       finding_count = EXCLUDED.finding_count,
       details = EXCLUDED.details,
       updated_at = now()`,
    [
      streamKey,
      scannedThrough ?? previousState?.scanned_through ?? null,
      checkedAt,
      lastFullCheckedAt ?? previousState?.last_full_checked_at ?? null,
      result.ok,
      result.findingCount,
      JSON.stringify({
        scanMode: result.scanMode,
        scannedRows: result.scannedRows,
        sourceObjects: result.sourceObjects,
        readObjects: result.readObjects,
        cacheSkippedObjects: result.cacheSkippedObjects,
        byCode: result.byCode,
        objectSha256: result.objectSha256,
        identity: result.identity ?? null,
        identitySamples: result.identitySamples ?? [],
        error: errorMessage,
      }),
    ],
  );
}

async function inspectSkuIdentity(client, shopId) {
  const result = await client.query(
    `WITH current_product AS (
       SELECT DISTINCT ON (shop_id, product_id)
              shop_id, product_id, payload
         FROM core.product_snapshot
        WHERE shop_id = $1
        ORDER BY shop_id, product_id, fetched_at DESC,
                 created_at DESC, record_hash DESC
     ), raw_catalog AS (
       SELECT p.shop_id,
              p.product_id,
              e.sku->>'id' AS sku_id
         FROM current_product AS p
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE
             WHEN jsonb_typeof(p.payload->'skus') = 'array'
               THEN p.payload->'skus'
             ELSE '[]'::jsonb
           END
         ) AS e(sku)
     ), order_line_latest AS (
       SELECT DISTINCT ON (shop_id, order_id, line_item_id)
              shop_id, product_id, sku_id
         FROM core.order_line_item_snapshot
        WHERE shop_id = $1
        ORDER BY shop_id, order_id, line_item_id,
                 fetched_at DESC, created_at DESC, record_hash DESC
     )
     SELECT 'identity'::text AS row_kind,
            shop_id, product_id, sku_id,
            in_current_catalog, in_official_order_history
       FROM mart.shop_sku_identity
      WHERE shop_id = $1
     UNION ALL
     SELECT 'raw'::text AS row_kind,
            shop_id, product_id, sku_id,
            NULL::boolean AS in_current_catalog,
            NULL::boolean AS in_official_order_history
       FROM raw_catalog
     UNION ALL
     SELECT 'raw'::text AS row_kind,
            shop_id, product_id, sku_id,
            NULL::boolean AS in_current_catalog,
            NULL::boolean AS in_official_order_history
       FROM order_line_latest`,
    [shopId],
  );
  const identityRows = [];
  const orderRows = [];
  for (const row of result.rows) {
    if (row.row_kind === 'identity') {
      identityRows.push(row);
    } else {
      orderRows.push(row);
    }
  }
  return classifySkuIdentityIntegrity({ identityRows, orderRows });
}

async function scanIntegrityStream(client, stream, now, runContext) {
  const report = createIntegrityReport();
  const stateResult = await client.query(
    `SELECT scanned_through, last_checked_at, last_full_checked_at, last_ok
       FROM ops.integrity_scan_state
      WHERE stream_key = $1`,
    [stream.streamKey],
  );
  const previousState = stateResult.rows[0] ?? null;
  const upperResult = await client.query(
    'SELECT clock_timestamp() AS scan_upper',
  );
  const upperBound = upperResult.rows[0].scan_upper;
  const full = !previousState?.scanned_through ||
    previousState?.last_ok === false ||
    shouldRunFullIntegrity(previousState.last_full_checked_at, now);
  const context = {
    ...runContext,
    now,
    forceFull: full,
  };
  try {
    const rowResult = await fetchIntegrityRows(client, stream, {
      full,
      lowerBound: previousState?.scanned_through ?? null,
      upperBound,
    });
    const rows = rowResult.rows;
    let childRows = [];
    if (stream.streamKey === 'shop.sg.tracking') {
      childRows = await fetchTrackingChildRows(client, stream, {
        full,
        lowerBound: previousState?.scanned_through ?? null,
        upperBound,
      });
    }
    const objectShas = [
      ...rows.map((row) => row.source_object_sha256),
      ...childRows.map((row) => row.source_object_sha256),
    ];
    const objectStats = await checkObjectReferences(
      client,
      context,
      report,
      objectShas,
      stream,
      rows,
    );
    checkStoredHashes(report, rows, { stream });
    checkStoredHashes(report, childRows, { trackingEvent: true });
    for (const child of childRows) {
      if (
        !child.parent_response_hash ||
        child.tracking_response_hash !== child.parent_response_hash ||
        child.run_id !== child.parent_run_id ||
        child.source_object_sha256 !== child.parent_source_object_sha256 ||
        !sameInstant(child.fetched_at, child.parent_fetched_at)
      ) {
        report.add(
          'tracking_event_parent_mismatch',
          child.source_object_sha256,
        );
      }
    }
    await checkSameRunManifests(client, stream, report, rows);
    if (stream.sourceKind === 'ads_index') {
      await checkAdsResponseCounts(client, stream, report);
    }
    let identityIntegrity = null;
    if (stream.streamKey === 'shop.sg.skus') {
      identityIntegrity = await inspectSkuIdentity(
        client,
        stream.accountRef,
      );
      for (const [code, count] of Object.entries(
        identityIntegrity.findings,
      )) {
        if (count > 0) {
          report.add(code, null, count);
        }
      }
    }
    const result = {
      ...report.finish(stream.streamKey),
      scanMode: full ? 'full' : 'incremental',
      scannedRows: rows.length + childRows.length,
      sourceObjects: objectStats.referencedObjects,
      readObjects: objectStats.readObjects,
      cacheSkippedObjects: objectStats.cacheSkippedObjects,
      identity: identityIntegrity?.metrics ?? null,
      identityFindings: identityIntegrity?.findings ?? null,
      identitySamples: identityIntegrity?.samples ?? [],
    };
    const successfulThrough = result.ok
      ? upperBound
      : previousState?.scanned_through ?? null;
    const successfulFullThrough = full && result.ok
      ? upperBound
      : previousState?.last_full_checked_at ?? null;
    await persistIntegrityState(client, {
      streamKey: stream.streamKey,
      scannedThrough: successfulThrough,
      checkedAt: upperBound,
      lastFullCheckedAt: successfulFullThrough,
      result,
      previousState,
    });
    return result;
  } catch (error) {
    report.add('source_status_check_failed');
    const errorEvidence = maintenanceErrorEvidence(
      error,
      'SOURCE_INTEGRITY_CHECK_FAILED',
    );
    const safeError = formatMaintenanceError(errorEvidence);
    const result = {
      ...report.finish(stream.streamKey),
      scanMode: full ? 'full' : 'incremental',
      scannedRows: 0,
      sourceObjects: 0,
      readObjects: 0,
      cacheSkippedObjects: 0,
    };
    await persistIntegrityState(client, {
      streamKey: stream.streamKey,
      scannedThrough: previousState?.scanned_through ?? null,
      checkedAt: upperBound,
      lastFullCheckedAt: previousState?.last_full_checked_at ?? null,
      result,
      previousState,
      errorMessage: safeError,
    });
    return {
      ...result,
      error: safeError,
      errorCode: errorEvidence.code,
      errorFingerprint: errorEvidence.fingerprint,
    };
  }
}

async function checkIntegrity(
  client,
  streams,
  now = new Date(),
  { encryptedPayloadStore = null } = {},
) {
  let activeEncryptedStore = encryptedPayloadStore;
  const getEncryptedPayloadStore = async () => {
    if (activeEncryptedStore) return activeEncryptedStore;
    const vault = new CoreDpapiCredentialVault();
    activeEncryptedStore = new CoreEncryptedPayloadStore({
      vault,
      table: 'meta.encrypted_payload',
    });
    return activeEncryptedStore;
  };
  const context = {
    objectChecks: new Map(),
    loadedObjectChecks: new Set(),
    verificationResults: new Map(),
    verifiedThisRun: new Set(),
    getEncryptedPayloadStore,
  };
  const results = [];
  for (const stream of streams) {
    results.push(await scanIntegrityStream(client, stream, now, context));
  }
  return results;
}

async function syncIntegrityOrders(client, results) {
  let opened = 0;
  const activeFailures = new Set();
  for (const item of results) {
    const dedupeKey = `source_integrity:${item.streamKey}`;
    if (item.ok) {
      await resolveWorkOrder(
        client,
        dedupeKey,
        `Source integrity check succeeded at ${new Date().toISOString()}.`,
      );
      continue;
    }
    activeFailures.add(dedupeKey);
    const action = await upsertWorkOrder(client, {
      dedupeKey,
      severity: item.severity,
      category: 'integrity',
      streamKey: item.streamKey,
      title: `官方来源检查失败: ${item.streamKey}`,
      summary:
        `findings=${item.findingCount}; ` +
        `codes=${Object.entries(item.byCode ?? {})
          .map(([code, count]) => `${code}:${count}`)
          .join(',') || 'source_status_check_failed:1'}`,
      evidence: {
        streamKey: item.streamKey,
        findingCount: item.findingCount,
        findingsByCode: item.byCode ?? {},
        objectSha256: item.objectSha256 ?? [],
        identity: item.identity ?? null,
        identityFindings: item.identityFindings ?? null,
        identitySamples: item.identitySamples ?? [],
      },
    });
    if (action === 'inserted' || action === 'reopened') opened += 1;
  }
  const existing = await client.query(
    `SELECT dedupe_key
       FROM ops.work_order
      WHERE category = 'integrity'
        AND status NOT IN ('resolved', 'closed')
        AND dedupe_key LIKE 'source_integrity:%'
        AND stream_key = ANY($1::text[])`,
    [A1_STREAM_KEYS],
  );
  for (const order of existing.rows) {
    if (!activeFailures.has(order.dedupe_key)) {
      await resolveWorkOrder(
        client,
        order.dedupe_key,
        'Source integrity failure is no longer present in the enabled registry.',
      );
    }
  }
  return opened;
}

async function syncQualityOrders(client) {
  let opened = 0;
  const unresolved = await client.query(
    `SELECT issue_id, run_id::text AS run_id, domain, table_name, record_key,
            rule_code, severity, details, created_at
       FROM quality.issue
      WHERE resolved_at IS NULL
        AND table_name = ANY($1::text[])
      ORDER BY created_at DESC
      LIMIT 500`,
    [A1_QUALITY_TABLES],
  );
  const unresolvedIds = new Set(
    unresolved.rows.map((row) => String(row.issue_id)),
  );
  for (const issue of unresolved.rows) {
    const severity =
      issue.severity === 'fatal' || issue.severity === 'error'
        ? 'P1'
        : issue.severity === 'warning'
          ? 'P2'
          : 'P3';
    const action = await upsertWorkOrder(client, {
      dedupeKey: `quality_issue:${issue.issue_id}`,
      severity,
      category: 'quality_issue',
      streamKey: null,
      title: `质量规则未关闭: ${issue.rule_code}`,
      summary:
        `issue_id=${issue.issue_id}; domain=${issue.domain}; ` +
        `table=${issue.table_name}; severity=${issue.severity}`,
      evidence: {
        issueId: String(issue.issue_id),
        runId: issue.run_id,
        domain: issue.domain,
        tableName: issue.table_name,
        recordKey: issue.record_key,
        ruleCode: issue.rule_code,
        severity: issue.severity,
        details: issue.details,
        createdAt: toIso(issue.created_at),
      },
    });
    if (action === 'inserted' || action === 'reopened') opened += 1;
  }
  const existing = await client.query(
    `SELECT dedupe_key, evidence->>'issueId' AS issue_id
       FROM ops.work_order
      WHERE category = 'quality_issue'
        AND status NOT IN ('resolved', 'closed')
        AND evidence->>'tableName' = ANY($1::text[])`,
    [A1_QUALITY_TABLES],
  );
  for (const order of existing.rows) {
    if (!unresolvedIds.has(String(order.issue_id))) {
      await resolveWorkOrder(
        client,
        order.dedupe_key,
        'Quality issue is resolved in quality.issue.',
      );
    }
  }
  return opened;
}

async function workOrderCounts(client) {
  const result = await client.query(
    `SELECT
       count(*) FILTER (WHERE status NOT IN ('resolved', 'closed'))::int AS open,
       count(*) FILTER (WHERE status NOT IN ('resolved', 'closed') AND severity = 'P0')::int AS p0,
       count(*) FILTER (WHERE status NOT IN ('resolved', 'closed') AND severity = 'P1')::int AS p1,
       count(*) FILTER (WHERE status NOT IN ('resolved', 'closed') AND severity = 'P2')::int AS p2,
       count(*) FILTER (WHERE status NOT IN ('resolved', 'closed') AND severity = 'P3')::int AS p3
     FROM ops.work_order
     WHERE stream_key = ANY($1::text[])
        OR (category = 'run_failure' AND evidence->>'command' = ANY($2::text[]))
        OR (
          category = 'decision'
          AND evidence->>'blockageKind' = 'external_permission_blockage'
          AND evidence->>'command' = ANY($2::text[])
        )
        OR (category = 'quality_issue' AND evidence->>'tableName' = ANY($3::text[]))`,
    [A1_STREAM_KEYS, A1_COLLECTOR_COMMANDS, A1_QUALITY_TABLES],
  );
  return result.rows[0];
}

export function getMaintenanceAdvisoryLockKeys() {
  return [...MAINTENANCE_LOCK_KEYS];
}

async function releaseMaintenanceLocks(client, heldLocks) {
  const errors = [];
  for (const key of [...heldLocks].reverse()) {
    try {
      const result = await client.query(
        'SELECT pg_advisory_unlock($1::bigint) AS unlocked',
        [key],
      );
      if (result.rows[0]?.unlocked !== true) {
        throw new Error(
          `A1 maintenance advisory lock was not held at release: ${key}`,
        );
      }
    } catch (error) {
      errors.push(error);
    }
  }
  return { errors };
}

export async function tryAcquireMaintenanceLocks(client) {
  const acquired = [];
  for (const key of MAINTENANCE_LOCK_KEYS) {
    try {
      const result = await client.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [key],
      );
      if (result.rows[0]?.acquired !== true) {
        const cleanup = await releaseMaintenanceLocks(client, acquired);
        return {
          acquired: false,
          held: [],
          cleanupErrors: cleanup.errors,
          error:
            cleanup.errors.length === 0
              ? null
              : new AggregateError(
                  cleanup.errors,
                  'A1 maintenance lock cleanup failed after contention',
                ),
        };
      }
    } catch (error) {
      const cleanup = await releaseMaintenanceLocks(client, acquired);
      return {
        acquired: false,
        held: [],
        cleanupErrors: cleanup.errors,
        error,
      };
    }
    acquired.push(key);
  }
  return {
    acquired: true,
    held: acquired,
    cleanupErrors: [],
    error: null,
  };
}

export async function releaseMaintenanceClient(
  client,
  heldLocks,
  { forceDestroy = false } = {},
) {
  const released = await releaseMaintenanceLocks(client, heldLocks);
  const errors = [...released.errors];
  let destroyed = false;
  try {
    const destroyReason =
      forceDestroy || errors.length > 0
        ? (errors[0] ?? new Error('A1 maintenance lock cleanup failed'))
        : undefined;
    destroyed = destroyReason !== undefined;
    // Returning a connection with unconfirmed advisory locks to the pool can
    // block every later maintenance run, so destroy it when cleanup is unsure.
    client.release(destroyReason);
  } catch (error) {
    errors.push(error);
  }
  return { errors, destroyed };
}

export async function runMaintenance({
  triggerSource = 'manual',
  skipChangeDetection = false,
  pool = getPool(),
  encryptedPayloadStore = null,
} = {}) {
  const maintenanceRunId = crypto.randomUUID();
  const started = new Date();
  await pool.query(
    `INSERT INTO ops.maintenance_run (
       maintenance_run_id, trigger_source, status, started_at
     ) VALUES ($1, $2, 'running', $3)`,
    [maintenanceRunId, triggerSource, started],
  );
  try {
    const client = await pool.connect();
    let heldLocks = [];
    let preCleanupErrors = [];
    let operationError = null;
    try {
      const lockAttempt = await tryAcquireMaintenanceLocks(client);
      heldLocks = lockAttempt.held;
      preCleanupErrors = lockAttempt.cleanupErrors;
      if (lockAttempt.error) throw lockAttempt.error;
      if (!lockAttempt.acquired) {
        const completed = new Date();
        const skippedSummary = {
          maintenanceRunId,
          skipped: true,
          reason: 'skipped_lock_contention',
          durationMs: completed.getTime() - started.getTime(),
        };
        await client.query(
          `UPDATE ops.maintenance_run
              SET status = 'skipped',
                  completed_at = $2,
                  duration_ms = $3,
                  summary = $4::jsonb
            WHERE maintenance_run_id = $1`,
          [
            maintenanceRunId,
            completed,
            skippedSummary.durationMs,
            JSON.stringify(skippedSummary),
          ],
        );
        return skippedSummary;
      }
      await ensureStreamRegistry(client);
      const streams = await loadStreamRegistry(client, { enabledOnly: true });
      const recoveredStaleRunResult = await recoverStaleRunningRuns(
        client,
        started,
      );
      const recoveredStaleRuns = recoveredStaleRunResult.runs;
      const statuses = await refreshStreamStatuses(client, streams, started);
      const changeSummary = skipChangeDetection
        ? []
        : await detectChangeEvents(client, streams);
      const integrityResults = await checkIntegrity(client, streams, started, {
        encryptedPayloadStore,
      });
      const statusByKey = new Map(
        statuses.map((item) => [item.streamKey, item]),
      );
      for (const result of integrityResults) {
        const item = statusByKey.get(result.streamKey);
        if (!item) continue;
        if (!result.ok) {
          item.status = 'failed';
          item.integrity = {
            findingCount: result.findingCount,
            severity: result.severity,
            byCode: result.byCode,
          };
          await client.query(
            `UPDATE ops.stream_status
                SET status = 'failed',
                    checked_at = $2,
                    details = COALESCE(details, '{}'::jsonb)
                      || jsonb_build_object('integrity', $3::jsonb)
              WHERE stream_key = $1`,
            [
              result.streamKey,
              started,
              JSON.stringify(item.integrity),
            ],
          );
        }
      }
      const openedIntegrity = await syncIntegrityOrders(
        client,
        integrityResults,
      );
      const runFailureSync = await syncRunFailureOrders(client, streams);
      const openedRuns = runFailureSync.opened;
      const openedFreshness = await syncFreshnessOrders(
        client,
        statuses,
        streams,
        runFailureSync.blockedStreamKeys,
      );
      const openedOfficialFailures =
        await syncOfficialToolFailureOrders(client, statuses, streams);
      const openedQuality = await syncQualityOrders(client);
      const counts = await workOrderCounts(client);
      const statusCounts = statuses.reduce(
        (accumulator, item) => {
          accumulator[item.status] = (accumulator[item.status] ?? 0) + 1;
          return accumulator;
        },
        { fresh: 0, late: 0, stale: 0, never: 0, failed: 0 },
      );
      const insertedEvents = changeSummary.reduce(
        (sum, item) => sum + item.inserted,
        0,
      );
      const transitionsObserved = changeSummary.reduce(
        (sum, item) => sum + item.transitionsObserved,
        0,
      );
      const baselineRows = changeSummary.reduce(
        (sum, item) => sum + item.baselineRows,
        0,
      );
      const changeErrors = changeSummary.filter((item) => item.error);
      const integrityErrors = integrityResults.filter((item) => item.error);
      const completed = new Date();
      const degraded =
        changeErrors.length > 0 ||
        integrityErrors.length > 0 ||
        statuses.some((item) => item.status === 'failed');
      const summary = {
        maintenanceRunId,
        status: degraded ? 'degraded' : 'succeeded',
        degraded,
        streamStatus: statusCounts,
        staleRunningRuns: {
          recovered: recoveredStaleRuns.length,
          fullSnapshotRunsFailed:
            recoveredStaleRunResult.failedFullSnapshotRuns,
          runs: recoveredStaleRuns.map((run) => ({
            runId: run.run_id,
            command: run.command,
            startedAt: toIso(run.started_at),
            completedAt: toIso(run.completed_at),
            lastHeartbeatAt: toIso(run.last_heartbeat_at),
          })),
        },
        changeEvents: {
          transitionsObserved,
          inserted: insertedEvents,
          baselineRows,
          errors: changeErrors,
          byStream: changeSummary.filter(
            (item) => item.baseline ||
              item.transitionsObserved > 0 ||
              item.inserted > 0 ||
              item.error,
          ),
        },
        integrity: {
          scannedRows: integrityResults.reduce(
            (sum, item) => sum + item.scannedRows,
            0,
          ),
          sourceObjects: integrityResults.reduce(
            (sum, item) => sum + item.sourceObjects,
            0,
          ),
          readObjects: integrityResults.reduce(
            (sum, item) => sum + item.readObjects,
            0,
          ),
          cacheSkippedObjects: integrityResults.reduce(
            (sum, item) => sum + item.cacheSkippedObjects,
            0,
          ),
          findings: integrityResults.reduce(
            (sum, item) => sum + item.findingCount,
            0,
          ),
          errors: integrityErrors,
          byStream: integrityResults.map((item) => ({
            streamKey: item.streamKey,
            ok: item.ok,
            findings: item.findingCount,
            scanMode: item.scanMode,
            scannedRows: item.scannedRows,
            sourceObjects: item.sourceObjects,
            readObjects: item.readObjects,
            cacheSkippedObjects: item.cacheSkippedObjects,
            identity: item.identity ?? null,
          })),
        },
        workOrders: {
          open: counts.open,
          p0: counts.p0,
          p1: counts.p1,
          p2: counts.p2,
          p3: counts.p3,
          openedThisRun: {
            freshness: openedFreshness,
            integrity: openedIntegrity,
            runFailure: openedRuns,
            officialApiFailure: openedOfficialFailures,
            qualityIssue: openedQuality,
          },
        },
        durationMs: completed.getTime() - started.getTime(),
      };
      await client.query(
        `UPDATE ops.maintenance_run
            SET status = 'succeeded',
                completed_at = $2,
                duration_ms = $3,
                summary = $4::jsonb
          WHERE maintenance_run_id = $1`,
        [
          maintenanceRunId,
          completed,
          summary.durationMs,
          JSON.stringify(summary),
        ],
      );
      return summary;
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      const released = await releaseMaintenanceClient(client, heldLocks, {
        forceDestroy: preCleanupErrors.length > 0,
      });
      const cleanupErrors = [...preCleanupErrors, ...released.errors];
      if (cleanupErrors.length > 0) {
        const errors = [operationError, ...cleanupErrors].filter(Boolean);
        if (errors.length === 1) throw errors[0];
        const detail = errors
          .map((error) => error?.message ?? String(error))
          .join('; ')
          .slice(0, 1000);
        throw new AggregateError(
          errors,
          `A1 maintenance operation and lock cleanup failed: ${detail}`,
        );
      }
    }
  } catch (error) {
    const completed = new Date();
    const errorEvidence = maintenanceErrorEvidence(
      error,
      'MAINTENANCE_OPERATION_FAILED',
    );
    await pool.query(
      `UPDATE ops.maintenance_run
          SET status = 'failed',
              completed_at = $2,
              duration_ms = $3,
              error_message = $4
        WHERE maintenance_run_id = $1`,
      [
        maintenanceRunId,
        completed,
        completed.getTime() - started.getTime(),
        formatMaintenanceError(errorEvidence),
      ],
    );
    throw error;
  }
}

export async function getOpsStatus() {
  const pool = getPool();
  const streams = await pool.query(
    `SELECT s.stream_key, s.domain, s.account_ref, s.dataset,
            s.schedule_minutes, s.sla_minutes, s.collector_script,
            s.collector_command, s.collector_args,
            s.enabled, s.notes,
            st.checked_at, st.status, st.last_observed_at, st.age_seconds,
            st.sla_seconds, st.row_count, st.latest_run_id, st.details,
            cs.baseline_completed, cs.scanned_through,
            cs.last_scan_completed_at, cs.last_inserted_events,
            cs.last_error AS change_scan_error,
            isc.last_checked_at AS integrity_last_checked_at,
            isc.last_ok AS integrity_last_ok,
            isc.finding_count AS integrity_finding_count,
            isc.details AS integrity_details
       FROM ops.stream s
       LEFT JOIN ops.stream_status st USING (stream_key)
       LEFT JOIN ops.change_scan_state cs USING (stream_key)
       LEFT JOIN ops.integrity_scan_state isc USING (stream_key)
      WHERE s.enabled = true
        AND s.stream_key = ANY($1::text[])
      ORDER BY s.domain, s.stream_key`,
    [A1_STREAM_KEYS],
  );
  const orders = await pool.query(
    `SELECT work_order_id, severity, category, stream_key, title, summary,
            status, detected_at, last_seen_at, occurrence_count
       FROM ops.work_order
      WHERE status NOT IN ('resolved', 'closed')
        AND (
          stream_key = ANY($1::text[])
          OR (category = 'run_failure' AND evidence->>'command' = ANY($2::text[]))
          OR (
            category = 'decision'
            AND evidence->>'blockageKind' = 'external_permission_blockage'
            AND evidence->>'command' = ANY($2::text[])
          )
          OR (category = 'quality_issue' AND evidence->>'tableName' = ANY($3::text[]))
        )
      ORDER BY severity ASC, last_seen_at DESC
      LIMIT 100`,
    [A1_STREAM_KEYS, A1_COLLECTOR_COMMANDS, A1_QUALITY_TABLES],
  );
  const lastRun = await pool.query(
    `SELECT maintenance_run_id::text, trigger_source, status, started_at,
            completed_at, duration_ms, summary, error_message
       FROM ops.maintenance_run
      ORDER BY started_at DESC
      LIMIT 1`,
  );
  const counts = await workOrderCounts(pool);
  return {
    streams: streams.rows,
    openWorkOrders: orders.rows,
    workOrderCounts: counts,
    lastMaintenanceRun: lastRun.rows[0] ?? null,
  };
}

export async function getDailyBriefData() {
  const pool = getPool();
  const [
    status,
    changes,
    recentChanges,
    slowRuns,
    slowEndpoints,
    contentAuthorizationCoverage,
    financeCoverage,
  ] = await Promise.all([
    getOpsStatus(),
    pool.query(
      `SELECT stream_key, count(*)::int AS transitions,
              min(current_first_seen_at) AS first_change_at,
              max(current_first_seen_at) AS last_change_at
         FROM ops.change_event
        WHERE current_first_seen_at >= now() - interval '24 hours'
          AND stream_key = ANY($1::text[])
        GROUP BY stream_key
        ORDER BY transitions DESC, stream_key`,
      [A1_STREAM_KEYS],
    ),
    pool.query(
      `SELECT event_id, stream_key, record_key, entity, previous_hash,
              current_hash, previous_first_seen_at, current_first_seen_at
         FROM ops.change_event
        WHERE current_first_seen_at >= now() - interval '24 hours'
          AND stream_key = ANY($1::text[])
        ORDER BY current_first_seen_at DESC, event_id DESC
        LIMIT 30`,
      [A1_STREAM_KEYS],
    ),
    pool.query(
      `SELECT run_id::text AS run_id, command, status, started_at, completed_at,
              round(extract(epoch from (completed_at - started_at))::numeric, 1) AS seconds
         FROM meta.ingestion_run
        WHERE completed_at IS NOT NULL
          AND command = ANY($1::text[])
        ORDER BY completed_at - started_at DESC
        LIMIT 8`,
      [A1_COLLECTOR_COMMANDS],
    ),
    pool.query(
      `SELECT a.endpoint, count(*)::int AS calls,
              round(avg(duration_ms)::numeric, 0) AS avg_ms,
              max(duration_ms) AS max_ms,
              round((sum(duration_ms) / 1000.0)::numeric, 1) AS total_seconds
         FROM meta.api_response a
         LEFT JOIN meta.ingestion_run r ON r.run_id = a.run_id
        WHERE a.duration_ms IS NOT NULL
          AND (
            r.command = ANY($1::text[])
            OR a.source_name = ANY($2::text[])
          )
        GROUP BY a.endpoint
        ORDER BY sum(duration_ms) DESC NULLS LAST
        LIMIT 8`,
      [A1_COLLECTOR_COMMANDS, A1_ADS_SOURCE_NAMES],
    ),
    pool.query(
      `SELECT count(*)::int AS latest_record_count,
              count(*) FILTER (
                WHERE auth_info_present = true
                  AND ad_auth_status = 'AUTHORIZED'
              )::int AS authorized_count,
              count(*) FILTER (
                WHERE auth_info_present = true
                  AND ad_auth_status = 'NORESPONSE'
              )::int AS no_response_count,
              count(*) FILTER (
                WHERE auth_info_present = false
                   OR ad_auth_status IS NULL
              )::int AS unknown_auth_count,
              count(DISTINCT item_id)::int AS item_id_count,
              count(DISTINCT identity_id)::int AS identity_id_count,
              max(observed_at) AS latest_observed_at
         FROM ads.content_authorization_projection_v1
        WHERE advertiser_id = $1`,
      [SG_ADS_ADVERTISER_ID],
    ),
    pool.query(
      `SELECT count(*) FILTER (
                WHERE snapshot_kind = 'statement'
              )::int AS statement_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'transaction'
              )::int AS transaction_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'unsettled'
              )::int AS unsettled_count,
              count(*) FILTER (
                WHERE snapshot_kind = 'payment'
              )::int AS payment_count,
              max(fetched_at) AS latest_fetched_at
         FROM (
           SELECT 'statement' AS snapshot_kind, fetched_at
             FROM core.finance_statement_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'transaction', fetched_at
             FROM core.finance_transaction_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'unsettled', fetched_at
             FROM core.finance_unsettled_transaction_snapshot
            WHERE shop_id = $1
           UNION ALL
           SELECT 'payment', fetched_at
             FROM core.finance_payment_snapshot
            WHERE shop_id = $1
         ) AS finance_snapshots`,
      [SG_SHOP_ID],
    ),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    status,
    changes24h: changes.rows,
    recentChanges: recentChanges.rows,
    slowRuns: slowRuns.rows,
    slowEndpoints: slowEndpoints.rows,
    contentAuthorization: selectContentAuthorizationMetrics(
      contentAuthorizationCoverage.rows[0],
    ),
    financeCoverage: selectFinanceCoverage(financeCoverage.rows[0]),
  };
}

export function renderDailyBrief(data) {
  const { status, changes24h, recentChanges, slowRuns, slowEndpoints } = data;
  const contentAuthorization =
    data.contentAuthorization ?? selectContentAuthorizationMetrics(null);
  const financeCoverage =
    data.financeCoverage ?? selectFinanceCoverage(null);
  const streams = Array.isArray(status.streams) ? status.streams : [];
  const streamModuleSummary = (selected) => {
    const fresh = selected.filter((item) => item.status === 'fresh').length;
    const abnormal = selected.length - fresh;
    return selected.length === 0
      ? '未接入'
      : `${fresh}/${selected.length} 新鲜；异常 ${abnormal}`;
  };
  const byKeys = (keys) => {
    const selectedKeys = new Set(keys);
    return streams.filter((stream) => selectedKeys.has(stream.stream_key));
  };
  const contentStreamKeys = new Set(['ads.account.identity_videos']);
  const productStreams = byKeys(['shop.sg.products', 'shop.sg.skus']);
  const contentStreams = byKeys(contentStreamKeys);
  const adsStreams = streams.filter(
    (stream) =>
      String(stream.stream_key ?? '').startsWith('ads.account.') &&
      !contentStreamKeys.has(stream.stream_key),
  );
  const orderFulfillmentStreams = byKeys([
    'shop.sg.orders',
    'shop.sg.order_lines',
    'shop.sg.fulfillment_packages',
    'shop.sg.tracking',
  ]);
  const inventoryStreams = byKeys(['shop.sg.inventory']);
  const customerServiceStreams = byKeys([
    'shop.sg.returns',
    'shop.sg.customer_conversations',
    'shop.sg.customer_messages',
  ]);
  const moduleSummaries = [
    `${COMMERCE_MODULE_NAMES[0]}: ${streamModuleSummary(productStreams)}`,
    `${COMMERCE_MODULE_NAMES[1]}: 授权事实 ${contentAuthorization.latestRecordCount}; ` +
      `AUTHORIZED ${contentAuthorization.authorizedCount}; ` +
      `NORESPONSE ${contentAuthorization.noResponseCount}; ` +
      `未知授权 ${contentAuthorization.unknownAuthCount}（不是未授权）; ` +
      `数据流 ${streamModuleSummary(contentStreams)}`,
    `${COMMERCE_MODULE_NAMES[2]}: 数据流 ${streamModuleSummary(adsStreams)}`,
    `${COMMERCE_MODULE_NAMES[3]}: ${streamModuleSummary(orderFulfillmentStreams)}`,
    `${COMMERCE_MODULE_NAMES[4]}: ${streamModuleSummary(inventoryStreams)}`,
    `${COMMERCE_MODULE_NAMES[5]}: ${streamModuleSummary(customerServiceStreams)}`,
    `${COMMERCE_MODULE_NAMES[6]}: 官方平台快照 ${financeCoverage.totalSnapshotCount}; ` +
      `最近抓取 ${financeCoverage.latestFetchedAt ?? 'null'}`,
    `${COMMERCE_MODULE_NAMES[7]}: 数据流 ${streamModuleSummary(streams)}; ` +
      `未关闭工单 ${status.workOrderCounts.open}`,
  ];
  const lines = [];
  lines.push(`# 数据中台值守日报`);
  lines.push('');
  lines.push(`生成时间: ${data.generatedAt}`);
  lines.push('');
  lines.push(`## 模块化经营摘要`);
  lines.push('');
  for (const summary of moduleSummaries) {
    lines.push(`- ${summary}`);
  }
  lines.push('');
  lines.push('- 没有异常不等于业务完成。');
  lines.push('- 数据缺失不等于零。');
  lines.push('- 平台结算不等于真实利润。');
  lines.push('- 审批记录不等于写授权。');
  lines.push(
    '- 内容模块当前只含官方授权投影；客服仅接入 A1 脱敏元数据，不包含回复、改单等业务写操作。',
  );
  lines.push('');
  lines.push(`## 数据流时效`);
  lines.push('');
  lines.push(
    `总计 ${status.streams.length}; ` +
    `fresh=${status.streams.filter((s) => s.status === 'fresh').length}; ` +
    `late=${status.streams.filter((s) => s.status === 'late').length}; ` +
    `stale=${status.streams.filter((s) => s.status === 'stale').length}; ` +
    `never=${status.streams.filter((s) => s.status === 'never').length}; ` +
    `failed=${status.streams.filter((s) => s.status === 'failed').length}`,
  );
  lines.push(
    `完整性: ok=${status.streams.filter((s) => s.integrity_last_ok === true).length}; ` +
    `findings=${status.streams.reduce(
      (sum, stream) => sum + Number(stream.integrity_finding_count ?? 0),
      0,
    )}`,
  );
  lines.push('');
  lines.push('| stream | status | last_observed | age | rows | collector |');
  lines.push('|---|---|---|---|---|---|');
  for (const stream of status.streams) {
    lines.push(
      `| ${stream.stream_key} | ${stream.status ?? 'unknown'} | ` +
      `${toIso(stream.last_observed_at) ?? 'null'} | ` +
      `${formatAge(stream.age_seconds === null ? null : Number(stream.age_seconds))} | ` +
      `${stream.row_count ?? 0} | ${stream.collector_script ?? 'none'} |`,
    );
  }
  lines.push('');
  lines.push(`## 未关闭工单`);
  lines.push('');
  lines.push(
    `open=${status.workOrderCounts.open}; P0=${status.workOrderCounts.p0}; ` +
    `P1=${status.workOrderCounts.p1}; P2=${status.workOrderCounts.p2}; ` +
    `P3=${status.workOrderCounts.p3}`,
  );
  if (status.openWorkOrders.length === 0) {
    lines.push('');
    lines.push('无未关闭工单。');
  } else {
    lines.push('');
    lines.push('| severity | category | stream | title | status | last_seen |');
    lines.push('|---|---|---|---|---|---|');
    for (const order of status.openWorkOrders.slice(0, 30)) {
      lines.push(
        `| ${order.severity} | ${order.category} | ${order.stream_key ?? '-'} | ` +
        `${order.title.replaceAll('|', '\\|')} | ${order.status} | ${toIso(order.last_seen_at)} |`,
      );
    }
  }
  lines.push('');
  lines.push(`## 近 24 小时官方记录哈希变化`);
  lines.push('');
  if (changes24h.length === 0) {
    lines.push('无新变化。');
  } else {
    for (const item of changes24h) {
      lines.push(
        `- ${item.stream_key}: ${item.transitions} 条; ` +
        `${toIso(item.first_change_at)} -> ${toIso(item.last_change_at)}`,
      );
    }
    lines.push('');
    lines.push('最近变化样本:');
    for (const item of recentChanges.slice(0, 10)) {
      lines.push(
        `- ${item.stream_key} ${item.record_key} ` +
        `${String(item.previous_hash).slice(0, 12)} -> ${String(item.current_hash).slice(0, 12)} ` +
        `@ ${toIso(item.current_first_seen_at)}`,
      );
    }
  }
  lines.push('');
  lines.push(`## 慢任务与慢接口`);
  lines.push('');
  lines.push('最近最慢采集任务:');
  if (slowRuns.length === 0) {
    lines.push('- 无');
  } else {
    for (const run of slowRuns.slice(0, 5)) {
      lines.push(`- ${run.seconds}s ${run.status} ${run.command} (${run.run_id})`);
    }
  }
  lines.push('');
  lines.push('累计耗时最高接口:');
  if (slowEndpoints.length === 0) {
    lines.push('- 无');
  } else {
    for (const item of slowEndpoints.slice(0, 5)) {
      lines.push(
        `- ${item.endpoint}: calls=${item.calls}; avg=${item.avg_ms}ms; ` +
        `max=${item.max_ms}ms; total=${item.total_seconds}s`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

export { formatAge };
