import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  reviewDecisionForAction,
  WmsMappingService,
} from '../lib/wms/core/mapping-service.mjs';
import { auditWmsMappingState } from '../lib/wms/core/mapping-audit.mjs';
import {
  auditWmsConnectionCoverage,
  normalizeConnectionCoverage,
  wmsConnectionCoverageInternals,
} from '../lib/wms/core/connection-coverage.mjs';
import {
  WMS_RECONCILIATION_CODES,
  WmsReconciliationService,
  wmsReconciliationInternals,
} from '../lib/wms/core/reconciliation-service.mjs';

const {
  compareFulfillment,
  compareInventory,
  scaled4,
  scaledText,
  summarize,
} = wmsReconciliationInternals;

test('review commands map to service decisions', () => {
  assert.equal(reviewDecisionForAction('approve'), 'approved');
  assert.equal(reviewDecisionForAction('reject'), 'rejected');
  assert.equal(reviewDecisionForAction('retire'), 'retired');
  assert.throws(
    () => reviewDecisionForAction('approved'),
    /must be approve, reject or retire/,
  );
});

test('reconciliation CLI forwards the resolved provider to the service', () => {
  const source = fs.readFileSync(
    new URL('../scripts/reconcile-wms.mjs', import.meta.url),
    'utf8',
  );
  assert.match(source, /providerCode: defaults\.providerCode/);
});

function mockPool() {
  const queries = [];
  let connected = 0;
  const client = {
    query: async (sql) => {
      queries.push(sql);
      return { rows: [] };
    },
    release: () => {},
  };
  return {
    queries,
    get connected() {
      return connected;
    },
    pool: {
      query: async () => ({ rows: [] }),
      connect: async () => {
        connected += 1;
        return client;
      },
    },
  };
}

function compare({
  tiktok = [],
  items = [],
  balances = [],
  mappings = [],
  authorities = [],
  sourceFreshness = null,
  maxAgeMinutes = 30,
  freshnessOverrideMinutes = null,
  now = new Date('2026-12-28T03:00:00.000Z'),
} = {}) {
  return compareInventory({
    tiktok,
    items,
    balances,
    mappings,
    authorities,
    sourceFreshness,
    now,
    maxAgeMinutes,
    freshnessOverrideMinutes,
  });
}

const fresh = '2026-12-28T02:55:00.000Z';
const stale = '2026-12-28T02:00:00.000Z';
const mapping = {
  mapping_id: 11,
  tiktok_product_id: 'tp-1',
  tiktok_sku_id: 'ts-1',
  external_product_id: 'wp-1',
  external_sku: 'ws-1',
  evidence: { rule: 'exact_sku_match_only' },
  reviewed_by: 'owner',
  reviewed_at: fresh,
};
const tiktokSku = {
  product_id: 'tp-1',
  sku_id: 'ts-1',
  seller_sku: 'SKU-A',
  inventory_quantity: '10',
  record_hash: 'a'.repeat(64),
  fetched_at: fresh,
};
const wmsItem = {
  observation_id: 21,
  external_product_id: 'wp-1',
  external_sku: 'ws-1',
  record_hash: 'b'.repeat(64),
  fetched_at: fresh,
};
const authority = {
  authority_id: 31,
  inventory_segment: 'sellable',
  external_warehouse_id: 'warehouse-1',
};
const balance = {
  observation_id: 41,
  external_warehouse_id: 'warehouse-1',
  external_product_id: 'wp-1',
  external_sku: 'ws-1',
  available_quantity: '10.0000',
  record_hash: 'c'.repeat(64),
  fetched_at: fresh,
};
const codes = (compared) => compared.results.map((row) => row.result_code);

test('SKU mapping review rejects batch IDs before opening a transaction', async () => {
  const mocked = mockPool();
  const service = new WmsMappingService({ pool: mocked.pool });
  await assert.rejects(
    service.reviewSkuMapping({
      mappingIds: ['1', '2'],
      decision: 'approved',
      reviewedBy: 'owner',
      evidence: { ticket: 'review-1' },
    }),
    /batch review is forbidden/,
  );
  assert.equal(mocked.connected, 0);
  assert.deepEqual(mocked.queries, []);
});

test('SKU mapping review requires reviewer and evidence', async () => {
  const mocked = mockPool();
  const service = new WmsMappingService({ pool: mocked.pool });
  await assert.rejects(
    service.reviewSkuMapping({
      mappingId: '11',
      decision: 'approved',
      reviewedBy: ' ',
      evidence: { ticket: 'review-1' },
    }),
    /reviewedBy must be a non-empty string/,
  );
  await assert.rejects(
    service.reviewSkuMapping({
      mappingId: '11',
      decision: 'approved',
      reviewedBy: 'owner',
      evidence: {},
    }),
    /evidence must be a non-empty object/,
  );
  assert.equal(mocked.connected, 0);
});

test('SKU mapping approval rejects global conflicts and product mismatches', async () => {
  const scenarios = [
    {
      identity: {
        sku_identity_state: 'observed_conflict',
        sku_key: 'WS-1',
        bound_product_id: null,
        seller_sku: 'ws-1',
        tiktok_owner_count: 1,
        wms_owner_count: 2,
      },
      code: 'WMS_SKU_IDENTITY_CONFLICT',
    },
    {
      identity: {
        sku_identity_state: 'observed_unique',
        sku_key: 'WS-1',
        bound_product_id: null,
        seller_sku: 'ws-1',
        tiktok_owner_count: 1,
        wms_owner_count: 2,
      },
      code: 'WMS_SKU_IDENTITY_CONFLICT',
    },
    {
      identity: {
        sku_identity_state: 'observed_unique',
        sku_key: 'OTHER-SKU',
        bound_product_id: null,
        seller_sku: 'ws-1',
        tiktok_owner_count: 1,
        wms_owner_count: 1,
      },
      code: 'WMS_SKU_IDENTITY_MISMATCH',
    },
    {
      identity: {
        sku_identity_state: 'bound',
        sku_key: 'WS-1',
        bound_product_id: 'different-product',
        seller_sku: 'ws-1',
        tiktok_owner_count: 1,
        wms_owner_count: 1,
      },
      code: 'WMS_SKU_PRODUCT_MISMATCH',
    },
  ];
  for (const scenario of scenarios) {
    const queries = [];
    const client = {
      async query(sql) {
        queries.push(sql);
        if (sql.includes('FROM wms.channel_catalog_mapping mapping')) {
          return {
            rows: [{
              mapping_id: '11',
              tiktok_product_id: 'product-1',
              tiktok_sku_id: 'sku-1',
              external_sku: 'ws-1',
              ...scenario.identity,
            }],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const service = new WmsMappingService({
      pool: { connect: async () => client },
    });
    await assert.rejects(
      () => service.reviewSkuMapping({
        mappingId: '11',
        decision: 'approved',
        reviewedBy: 'owner',
        evidence: { ticket: 'identity-review' },
      }),
      (error) => error?.code === scenario.code,
    );
    assert.equal(
      queries.some((sql) => sql.includes('UPDATE wms.channel_catalog_mapping')),
      false,
    );
    assert.equal(queries.some((sql) => sql === 'ROLLBACK'), true);
  }
});

test('SKU mapping approval accepts one globally unique exact identity', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM wms.channel_catalog_mapping mapping')) {
        return {
          rows: [{
            mapping_id: '11',
            tiktok_product_id: 'product-1',
            tiktok_sku_id: 'sku-1',
            external_sku: 'ws-1',
            sku_identity_state: 'observed_unique',
            sku_key: 'WS-1',
            bound_product_id: null,
            seller_sku: 'ws-1',
            tiktok_owner_count: 1,
            wms_owner_count: 1,
          }],
        };
      }
      if (sql.includes('UPDATE wms.channel_catalog_mapping')) {
        return {
          rows: [{
            mapping_id: '11',
            status: 'approved',
            reviewed_by: 'owner',
            reviewed_at: '2026-12-30T10:00:00.000Z',
            evidence: { approval: { ticket: 'identity-review' } },
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  const service = new WmsMappingService({
    pool: { connect: async () => client },
  });
  const result = await service.reviewSkuMapping({
    mappingId: '11',
    decision: 'approved',
    reviewedBy: 'owner',
    evidence: { ticket: 'identity-review' },
  });
  assert.equal(result.status, 'approved');
  assert.equal(queries.includes('COMMIT'), true);
  assert.equal(queries.includes('ROLLBACK'), false);
});

test('approved inventory authority requires explicit warehouse scope', async () => {
  const queries = [];
  const client = {
    query: async (sql) => {
      queries.push(sql);
      if (sql.includes('SELECT authority_id')) {
        return {
          rows: [{
            authority_id: '31',
            status: 'proposed',
            shop_id: 'shop-1',
            physical_warehouse_id: null,
            external_warehouse_id: null,
          }],
        };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const service = new WmsMappingService({
    pool: { query: async () => ({ rows: [] }), connect: async () => client },
  });

  await assert.rejects(
    service.reviewInventoryAuthority({
      mappingId: '31',
      decision: 'approved',
      reviewedBy: 'owner',
      evidence: { ticket: 'review-2' },
    }),
    /requires warehouse scope/,
  );
  assert.equal(queries.some((sql) => /\bUPDATE\s+wms\.inventory_authority/.test(sql)), false);
  assert.equal(queries.some((sql) => /ROLLBACK/.test(sql)), true);
});

test('exact WMS candidate generation is unique, read-only and never auto-approved', async () => {
  const queries = [];
  const pool = {
    connect: async () => ({}),
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  const service = new WmsMappingService({ pool });
  await service.proposeExactSkuMappings({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
    providerCode: 'boostware',
  });
  await service.proposeExactOrderLinks({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
  });
  await service.proposeExactPackageLinks({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
  });

  const [sku, order, shipment] = queries.map((item) => item.sql);
  assert.equal(queries.length, 3);
  assert.equal(sku.includes("'boostware'"), false);
  assert.equal(queries[0].params[2], 'boostware');
  assert.equal(sku.includes('matched_value'), false);
  assert.equal(sku.includes("'approved'"), true);
  assert.match(sku, /tiktok_candidate_count = 1[\s\S]*wms_candidate_count = 1/);
  assert.match(sku, /status IN \('proposed', 'approved'\)/);
  assert.match(sku, /status IN \('rejected', 'retired'\)/);
  assert.match(order, /WHERE source_account_id = \$2::uuid\s+AND marketplace = 'TIKTOK'/);
  assert.match(order, /t\.order_id = w\.order_number/);
  assert.match(order, /status IN \([\s\S]*'proposed', 'approved', 'rejected', 'retired'/);
  assert.match(order, /'proposed',[\s\S]*now\(\)/);
  assert.match(shipment, /core\.order_package_snapshot/);
  assert.match(shipment, /core\.fulfillment_package_snapshot/);
  assert.match(shipment, /t\.package_id = w\.marketplace_package_id/);
  assert.match(shipment, /status IN \([\s\S]*'proposed', 'approved', 'rejected', 'retired'/);
  assert.match(shipment, /'proposed',[\s\S]*now\(\)/);
});

test('pending mapping review scopes external links to one current WMS source account', async () => {
  const calls = [];
  const sourceAccountId = '00000000-0000-0000-0000-000000000001';
  const service = new WmsMappingService({
    pool: {
      connect: async () => ({}),
      query: async (sql, params = []) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    },
  });

  const result = await service.listPending({
    shopId: 'shop-1',
    sourceAccountId,
    limit: 1000,
  });
  assert.equal(calls.length, 3);
  const linksQuery = calls.find(({ sql }) =>
    sql.includes('FROM wms.external_record_link link'));
  assert.deepEqual(linksQuery.params, ['shop-1', sourceAccountId, 500]);
  assert.match(linksQuery.sql, /current_record\.source_account_id = \$2::uuid/);
  assert.match(linksQuery.sql, /other_record\.source_account_id <> \$2::uuid/);
  assert.match(linksQuery.sql, /FROM wms\.outbound_order_current_v1/);
  assert.match(linksQuery.sql, /FROM wms\.shipment_package_current_v1/);
  assert.match(linksQuery.sql, /current_record\.marketplace = 'TIKTOK'/);
  assert.equal(
    result.externalRecordLinksScope,
    'unique_current_wms_source_account_only',
  );

  const beforeStatusQuery = calls.length;
  await service.listExternalRecordLinkStatuses({
    shopId: 'shop-1',
    sourceAccountId,
  });
  const statusCalls = calls.slice(beforeStatusQuery);
  assert.equal(statusCalls.length, 1);
  assert.deepEqual(statusCalls[0].params, ['shop-1', sourceAccountId]);
  assert.match(statusCalls[0].sql, /GROUP BY link\.status/);
  assert.match(statusCalls[0].sql, /other_record\.source_account_id <> \$2::uuid/);
});

test('mapping state audit supports provider selection without unscoped links', async () => {
  const calls = [];
  const sourceAccountId = '00000000-0000-0000-0000-000000000002';
  const pool = {
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM wms.source_account')) {
        return {
          rowCount: 1,
          rows: [{
            source_account_id: sourceAccountId,
            provider_code: 'miaoshou_erp',
          }],
        };
      }
      if (sql.includes('FROM meta.authorized_shop')) {
        return { rowCount: 1, rows: [{ shop_id: 'shop-1' }] };
      }
      return { rowCount: 0, rows: [] };
    },
  };

  const result = await auditWmsMappingState({
    pool,
    providerCode: 'miaoshou_erp',
  });
  assert.equal(result.provider_code, 'miaoshou_erp');
  assert.equal(result.source_account_id, sourceAccountId);
  assert.equal(result.shop_id, 'shop-1');
  assert.equal(
    result.external_record_link_scope,
    'unique_current_wms_source_account_only',
  );
  assert.equal(
    calls.some(({ sql }) => sql.includes("provider_code = 'boostware'")),
    false,
  );
  assert.equal(
    calls.every(
      ({ sql }) =>
        /\bSELECT\b/.test(sql)
        && !/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/.test(sql),
    ),
    true,
  );

  const providerScoped = calls.filter(
    ({ sql }) =>
      sql.includes('FROM wms.channel_catalog_mapping')
      || sql.includes('FROM wms.inventory_authority')
      || sql.includes('FROM wms.review_event'),
  );
  assert.equal(providerScoped.length, 3);
  assert.equal(
    providerScoped.every(
      ({ sql, params }) =>
        sql.includes('provider_code = $3')
        && params[2] === 'miaoshou_erp',
    ),
    true,
  );

  const linksQuery = calls.find(({ sql }) =>
    sql.includes('FROM wms.external_record_link link')
    && sql.includes('GROUP BY link.status'));
  assert.deepEqual(linksQuery.params, ['shop-1', sourceAccountId]);
  assert.match(linksQuery.sql, /other_record\.source_account_id <> \$2::uuid/);
});

test('connection coverage is counts-only and audit performs SELECT queries only', async () => {
  const selected = normalizeConnectionCoverage({
    sku: {
      tiktok_total: '10',
      wms_total: '9',
      unique_candidates: '4',
      approved: '0',
      seller_sku: 'SECRET_SKU',
      evidence: 'SECRET_EVIDENCE',
    },
    return: {
      tiktok_total: '3',
      wms_total: '2',
      direct_candidates: '2',
      direct_identifier_available: true,
    },
    inventoryAuthority: {
      inventory_warehouses: '5',
      covered_warehouses: '2',
      warehouse_id: 'SECRET_WAREHOUSE',
    },
  });
  assert.equal(selected.sku.unique_candidates, 4);
  assert.equal(selected.sku.unmatched_tiktok_records, 0);
  assert.equal(selected.return.direct_candidates, 2);
  assert.equal(selected.return.direct_identifier_available, false);
  assert.equal(selected.return.requires_parent_order_link, true);
  assert.equal(selected.inventoryAuthority.missing_warehouses, 3);
  assert.equal(JSON.stringify(selected).includes('SECRET'), false);

  const queries = [];
  const result = await auditWmsConnectionCoverage({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
    pool: {
      query: async (sql) => {
        queries.push(sql);
        return { rows: [] };
      },
    },
  });
  assert.equal(queries.length, 5);
  assert.equal(
    queries.every(
      (sql) =>
        /\bSELECT\b/.test(sql) &&
        !/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/.test(sql) &&
        !/work_order/i.test(sql),
    ),
    true,
  );
  assert.equal(result.return.direct_identifier_available, false);
  assert.equal(
    Object.values(wmsConnectionCoverageInternals).every(
      (sql) => !/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/.test(sql),
    ),
    true,
  );
});

test('connection coverage scopes approved mappings and authority by provider', async () => {
  const calls = [];
  await auditWmsConnectionCoverage({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
    providerCode: 'miaoshou_erp',
    pool: {
      query: async (sql, params) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    },
  });
  assert.equal(calls.length, 5);
  assert.equal(
    calls.every(({ params }) => params[2] === 'miaoshou_erp'),
    true,
  );
  assert.equal(
    calls.some(({ sql }) => sql.includes("provider_code = 'boostware'")),
    false,
  );
});

test('inventory reconciliation scopes approved mappings and authority by provider', async () => {
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
    release: () => {},
  };
  const service = new WmsReconciliationService({
    pool: {
      connect: async () => client,
    },
  });
  await service.runInventory({
    shopId: 'shop-1',
    sourceAccountId: '00000000-0000-0000-0000-000000000001',
    providerCode: 'miaoshou_erp',
  });
  const scoped = queries.filter(
    ({ sql }) =>
      sql.includes('FROM wms.channel_catalog_mapping')
      || sql.includes('FROM wms.inventory_authority'),
  );
  assert.equal(scoped.length, 2);
  assert.equal(
    scoped.every(
      ({ sql, params }) =>
        sql.includes('provider_code = $4')
        && params[3] === 'miaoshou_erp',
    ),
    true,
  );
  assert.equal(
    scoped.some(({ sql }) => sql.includes("provider_code = 'boostware'")),
    false,
  );
  const freshness = queries.find(
    ({ sql }) =>
      sql.includes('scheduling_platform.task_catalog_release')
      && sql.includes('maximumAgeMinutes'),
  );
  assert.deepEqual(freshness.params, [[
    'tiktok-shop-sg.shop.products.read',
    'miaoshou-erp-sg.miaoshou.warehouse_core.read',
  ]]);
});

test('inventory comparison reports both unmapped sides', () => {
  const compared = compare({ tiktok: [tiktokSku], items: [wmsItem] });
  const found = codes(compared);
  assert.equal(found.includes(WMS_RECONCILIATION_CODES.unmappedTikTokSku), true);
  assert.equal(found.includes(WMS_RECONCILIATION_CODES.unmappedWmsSku), true);
  assert.equal(compared.source_counts.approved_mappings, 0);
});

test('reconciliation summary counts unmatched rows without NaN', () => {
  const summary = summarize([
    { result_code: WMS_RECONCILIATION_CODES.unmappedTikTokSku },
    { result_code: WMS_RECONCILIATION_CODES.unmappedWmsSku },
    { result_code: WMS_RECONCILIATION_CODES.sourceStale },
  ]);
  assert.deepEqual(summary, {
    matchedCount: 0,
    differenceCount: 1,
    unmatchedCount: 2,
    byCode: {
      [WMS_RECONCILIATION_CODES.unmappedTikTokSku]: 1,
      [WMS_RECONCILIATION_CODES.unmappedWmsSku]: 1,
      [WMS_RECONCILIATION_CODES.sourceStale]: 1,
    },
  });

  assert.deepEqual(
    summarize(
      [{ result_code: WMS_RECONCILIATION_CODES.unmappedTikTokSku }],
      { matchedCount: 2, differenceCount: 0, unmatchedCount: 0 },
    ),
    {
      matchedCount: 2,
      differenceCount: 0,
      unmatchedCount: 0,
      byCode: { [WMS_RECONCILIATION_CODES.unmappedTikTokSku]: 1 },
    },
  );
});

test('inventory comparison reports stale, scope and null values separately', () => {
  const staleResult = compare({
    tiktok: [{ ...tiktokSku, fetched_at: stale }],
    items: [wmsItem],
    balances: [balance],
    mappings: [mapping],
    authorities: [authority],
  });
  assert.equal(codes(staleResult).includes(WMS_RECONCILIATION_CODES.sourceStale), true);

  const scopeResult = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    mappings: [mapping],
  });
  assert.equal(
    codes(scopeResult).includes(WMS_RECONCILIATION_CODES.warehouseScopeMismatch),
    true,
  );

  const nullResult = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    balances: [{ ...balance, available_quantity: null }],
    mappings: [mapping],
    authorities: [authority],
  });
  assert.equal(codes(nullResult).includes(WMS_RECONCILIATION_CODES.nullValue), true);
});

test('inventory freshness uses recent schedule success over unchanged old rows', () => {
  const compared = compare({
    tiktok: [{
      ...tiktokSku,
      fetched_at: '2026-12-25T00:00:00.000Z',
    }],
    items: [{
      ...wmsItem,
      fetched_at: '2026-12-27T00:00:00.000Z',
    }],
    balances: [{
      ...balance,
      fetched_at: '2026-12-27T00:00:00.000Z',
    }],
    mappings: [mapping],
    authorities: [authority],
    sourceFreshness: {
      tiktok: {
        taskId: 'tiktok-shop-sg.shop.products.read',
        lastSuccessAt: fresh,
        maximumAgeMinutes: 4320,
        intervalMinutes: 1440,
      },
      wms: {
        taskId: 'boostware-sg.wms.maintenance.read',
        lastSuccessAt: fresh,
        maximumAgeMinutes: 60,
        intervalMinutes: 15,
      },
    },
  });
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.sourceStale),
    false,
  );
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.quantityMismatch),
    false,
  );
  assert.equal(
    compared.source_freshness.tiktok.basis,
    'schedule_success_watermark',
  );
  assert.equal(compared.source_freshness.tiktok.stale, false);
  assert.equal(compared.source_freshness.wms.max_age_minutes, 60);
});

test('inventory freshness still reports stale schedule watermarks', () => {
  const compared = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    balances: [balance],
    mappings: [mapping],
    authorities: [authority],
    sourceFreshness: {
      tiktok: {
        taskId: 'tiktok-shop-sg.shop.products.read',
        lastSuccessAt: '2026-12-28T01:00:00.000Z',
        maximumAgeMinutes: 60,
        intervalMinutes: 15,
      },
      wms: {
        taskId: 'boostware-sg.wms.maintenance.read',
        lastSuccessAt: fresh,
        maximumAgeMinutes: 60,
        intervalMinutes: 15,
      },
    },
  });
  const staleRows = compared.results.filter(
    (row) => row.result_code === WMS_RECONCILIATION_CODES.sourceStale,
  );
  assert.equal(staleRows.length, 1);
  assert.equal(staleRows[0].record_type, 'tiktok_sku');
  assert.equal(
    staleRows[0].details.freshness.basis,
    'schedule_success_watermark',
  );
  assert.equal(compared.source_freshness.tiktok.stale, true);
});

test('explicit max age overrides catalog SLA and missing watermark falls back to rows', () => {
  const overridden = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    balances: [balance],
    mappings: [mapping],
    authorities: [authority],
    sourceFreshness: {
      tiktok: {
        taskId: 'tiktok-shop-sg.shop.products.read',
        lastSuccessAt: '2026-12-28T02:00:00.000Z',
        maximumAgeMinutes: 4320,
      },
      wms: {
        taskId: 'boostware-sg.wms.maintenance.read',
        lastSuccessAt: fresh,
        maximumAgeMinutes: 60,
      },
    },
    freshnessOverrideMinutes: 30,
  });
  assert.equal(
    codes(overridden).includes(WMS_RECONCILIATION_CODES.sourceStale),
    true,
  );
  assert.equal(overridden.source_freshness.tiktok.override_max_age, true);
  assert.equal(overridden.source_freshness.tiktok.max_age_minutes, 30);

  const fallback = compare({
    tiktok: [{
      ...tiktokSku,
      fetched_at: '2026-12-24T00:00:00.000Z',
    }],
    items: [wmsItem],
    balances: [balance],
    mappings: [mapping],
    authorities: [authority],
    sourceFreshness: {
      tiktok: {
        taskId: 'tiktok-shop-sg.shop.products.read',
        lastSuccessAt: null,
        maximumAgeMinutes: 1440,
      },
      wms: {
        taskId: 'boostware-sg.wms.maintenance.read',
        lastSuccessAt: null,
        maximumAgeMinutes: 60,
      },
    },
  });
  const staleRows = fallback.results.filter(
    (row) => row.result_code === WMS_RECONCILIATION_CODES.sourceStale,
  );
  assert.equal(staleRows.length, 1);
  assert.equal(staleRows[0].details.freshness.basis, 'record_fetched_at');
  assert.equal(
    fallback.source_freshness.tiktok.basis,
    'record_fetched_at',
  );
});

test('inventory comparison uses exact fixed-point arithmetic and reports mismatch', () => {
  assert.equal(scaled4('10.0000'), scaled4('10'));
  assert.notEqual(scaled4('9.9999'), scaled4('10'));
  assert.equal(scaledText(scaled4('9.9999')), '9.9999');

  const equalResult = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    balances: [balance],
    mappings: [mapping],
    authorities: [authority],
  });
  assert.equal(
    codes(equalResult).includes(WMS_RECONCILIATION_CODES.quantityMismatch),
    false,
  );

  const mismatchResult = compare({
    tiktok: [tiktokSku],
    items: [wmsItem],
    balances: [{ ...balance, available_quantity: '9.9999' }],
    mappings: [mapping],
    authorities: [authority],
  });
  assert.equal(
    codes(mismatchResult).includes(WMS_RECONCILIATION_CODES.quantityMismatch),
    true,
  );
});

test('outbound reconciliation requires explicit approved links and preserves null quantities', () => {
  const compared = compareFulfillment('outbound_order', {
    headers: [{
      external_order_id: 'wo-1',
      order_number: 'tk-1',
      fetched_at: fresh,
    }],
    lines: [{
      external_order_id: 'wo-1',
      external_line_id: 'wol-1',
      ordered_quantity: '2.0000',
      allocated_quantity: null,
      shipped_quantity: null,
      cancelled_quantity: null,
      fetched_at: fresh,
    }],
    packages: [{
      external_package_id: 'wp-1',
      external_order_id: 'wo-1',
      fetched_at: fresh,
    }],
    tiktokOrders: [{ order_id: 'tk-1' }],
    links: [{
      link_id: 1,
      left_domain: 'wms',
      left_record_type: 'outbound_order',
      left_record_key: 'tk-1',
      right_domain: 'tiktok',
      right_record_type: 'order',
      right_record_key: 'tk-1',
      status: 'approved',
    }],
    now: new Date('2026-12-28T03:00:00.000Z'),
    maxAgeMinutes: 30,
  });
  assert.equal(compared.matchedCount, 1);
  assert.equal(compared.unmatchedCount, 0);
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.approvedLinkMissing),
    false,
  );
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.fieldMissing),
    true,
  );
});

test('outbound reconciliation does not match unapproved or fuzzy identifiers', () => {
  const compared = compareFulfillment('outbound_order', {
    headers: [{
      external_order_id: 'wo-1',
      order_number: 'wo-1',
      fetched_at: fresh,
    }],
    lines: [{
      external_order_id: 'wo-1',
      external_line_id: 'wol-1',
      ordered_quantity: '2.0000',
      allocated_quantity: '2.0000',
      shipped_quantity: '2.0000',
      cancelled_quantity: '0.0000',
      fetched_at: fresh,
    }],
    packages: [{
      external_package_id: 'wo-1',
      external_order_id: 'wo-1',
      fetched_at: fresh,
    }],
    tiktokOrders: [{ order_id: 'wo-1' }],
    links: [{
      link_id: 1,
      left_domain: 'wms',
      left_record_type: 'outbound_order',
      left_record_key: 'wo-1',
      right_domain: 'tiktok',
      right_record_type: 'order',
      right_record_key: 'wo-1',
      status: 'proposed',
    }],
    now: new Date('2026-12-28T03:00:00.000Z'),
    maxAgeMinutes: 30,
  });
  assert.equal(compared.matchedCount, 0);
  assert.equal(compared.unmatchedCount, 1);
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.approvedLinkMissing),
    true,
  );
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.orphanRecord),
    false,
  );
});

test('return reconciliation reports missing receipt identifiers instead of guessing links', () => {
  const compared = compareFulfillment('return', {
    headers: [{
      external_return_id: 'wr-1',
      external_original_order_id: 'wo-1',
      external_warehouse_id: 'wh-1',
      fetched_at: fresh,
    }],
    lines: [{
      external_return_id: 'wr-1',
      external_return_line_id: 'wrl-1',
      requested_quantity: '1.0000',
      received_quantity: '1.0000',
      accepted_quantity: '1.0000',
      rejected_quantity: '0.0000',
      quarantined_quantity: null,
      fetched_at: fresh,
    }],
    receiptLines: [{
      external_grr_id: 'grr-1',
      external_receipt_line_id: 'grrl-1',
      external_return_id: 'wr-1',
      external_return_line_id: null,
      received_quantity: '1.0000',
      accepted_quantity: '1.0000',
      rejected_quantity: '0.0000',
      quarantined_quantity: null,
      fetched_at: fresh,
    }],
    tiktokReturns: [{ return_id: 'tk-r-1' }],
    links: [],
    now: new Date('2026-12-28T03:00:00.000Z'),
    maxAgeMinutes: 30,
  });
  const missing = compared.results.filter(
    (row) => row.result_code === WMS_RECONCILIATION_CODES.fieldMissing,
  );
  assert.equal(
    missing.some(
      (row) =>
        row.record_type === 'wms_return_receipt_line' &&
        row.expected_facts.field === 'external_return_line_id',
    ),
    true,
  );
  assert.equal(
    compared.results.some(
      (row) =>
        row.result_code === WMS_RECONCILIATION_CODES.orphanRecord &&
        row.record_type === 'wms_return_receipt_line',
    ),
    false,
  );
});

test('inbound reconciliation reports orphan lines and zero-line headers separately', () => {
  const compared = compareFulfillment('inbound', {
    headers: [
      { external_asn_id: 'asn-1', fetched_at: fresh },
      { external_asn_id: 'asn-2', fetched_at: fresh },
    ],
    lines: [{
      external_asn_id: 'missing-asn',
      external_line_id: 'asnl-1',
      expected_quantity: '1.0000',
      received_quantity: '1.0000',
      accepted_quantity: '1.0000',
      rejected_quantity: '0.0000',
      quarantined_quantity: null,
      fetched_at: fresh,
    }],
    receiptLines: [],
    now: new Date('2026-12-28T03:00:00.000Z'),
    maxAgeMinutes: 30,
  });
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.orphanRecord),
    true,
  );
  assert.equal(
    codes(compared).includes(WMS_RECONCILIATION_CODES.childRecordMissing),
    true,
  );
  assert.equal(compared.matchedCount, 0);
});
