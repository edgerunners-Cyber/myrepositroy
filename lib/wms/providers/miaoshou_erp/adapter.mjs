import {
  createPaginationIdentityGuard,
} from '../../core/pagination-identity.mjs';
import { createMiaoshouNormalizer } from './normalize.mjs';

const DATASET_CONFIG = Object.freeze({
  warehouse: {
    toolName: 'ewmWarehouseFetchSearchWarehousePage',
    listKey: 'warehouseList',
    pageLimit: 100,
  },
  product: {
    toolName: 'ewmGoodsGoodsSkuSearchGoodsSkuPage',
    listKey: 'goodsSkuList',
    pageLimit: 100,
    requiresGoodsMode: true,
  },
  inventory_balance: {
    toolName: 'ewmStorageWarehouseSearchGoodsSkuWarehousePage',
    listKey: 'goodsSkuWarehouseList',
    pageLimit: 100,
  },
  package: {
    toolName: 'orderPackageFetchSearchPackageList',
    listKey: 'orderPackageList',
    pageLimit: 20,
  },
  stock_movement: {
    toolName: 'ewmGoodsOutInFetchSearchGoodsSkuWarehouseLogPage',
    listKey: 'goodsSkuWarehouseLogList',
    pageLimit: 100,
  },
  turnover_stat: {
    toolName: 'ewmStatGoodsTurnoverDataSearchGoodsTurnoverDataPage',
    listKey: 'goodsList',
    pageLimit: 100,
  },
  supplier: {
    toolName: 'ewmSupplierFetchSearchSupplierPage',
    listKey: 'supplierList',
    pageLimit: 100,
  },
  purchase_order: {
    toolName: 'ewmGoodsPurchaseOrderFetchSearchGoodsPurchaseOrderPage',
    listKey: 'goodsPurchaseOrderList',
    pageLimit: 100,
  },
  third_party_warehouse_auth: {
    toolName: 'ewmThirdWarehouseFetchSearchThirdProviderAuthPage',
    listKey: 'providerAuthList',
    pageLimit: 100,
  },
  third_party_warehouse: {
    toolName: 'ewmThirdWarehouseFetchSearchPlatformWarehousePage',
    listKey: 'warehouseList',
    pageLimit: 100,
    requiresPlatformWarehouseType: true,
  },
  sales_stat: {
    toolName: 'ewmStatGoodsSaleDataSearchGoodsSaleDataPage',
    listKey: 'goodsSaleList',
    pageLimit: 100,
    usesShopScope: true,
  },
  order_stat_item: {
    toolName: 'orderDataOrderStatSearchItemStatList',
    listKey: 'statList',
    pageLimit: 100,
    usesShopScope: true,
    requiresCurrency: true,
    requiresDimension: true,
  },
  after_sales_cancel: {
    toolName: 'orderAfterSalesFetchOrderCancelList',
    listKey: 'cancelList',
    pageLimit: 20,
    defaultsPlatform: true,
  },
  after_sales_return: {
    toolName: 'orderAfterSalesFetchOrderReturnList',
    listKey: 'returnList',
    pageLimit: 20,
    defaultsPlatform: true,
  },
});

function configFor(dataset) {
  const config = DATASET_CONFIG[dataset];
  if (!config) throw new Error(`Unsupported Miaoshou ERP dataset: ${dataset}`);
  return config;
}

function operationFor(manifest, toolName) {
  const endpoint = manifest.businessEndpoints.find(
    (item) => item.toolName === toolName,
  );
  if (!endpoint) {
    throw new Error(`Miaoshou MCP tool missing from manifest: ${toolName}`);
  }
  return endpoint.operationId;
}

function pageData(json, listKey, expectedPage, expectedLimit) {
  const data = json?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Miaoshou pagination data missing');
  }
  const records = data[listKey];
  const total = data.total;
  if (!Array.isArray(records) || !Number.isSafeInteger(total) || total < 0) {
    throw new Error('Miaoshou pagination shape invalid');
  }
  const totalPages = total === 0 ? 0 : Math.ceil(total / expectedLimit);
  const expectedOnPage = total === 0
    ? 0
    : Math.max(0, Math.min(
      expectedLimit,
      total - (expectedPage - 1) * expectedLimit,
    ));
  if (records.length !== expectedOnPage) {
    throw new Error(
      'Miaoshou pagination returned incomplete page: '
      + `page=${expectedPage} total=${total} returned=${records.length} `
      + `expected=${expectedOnPage} limit=${expectedLimit}`,
    );
  }
  return {
    records,
    metadata: {
      total,
      page: expectedPage,
      limit: expectedLimit,
      totalPages,
      complete: expectedPage >= totalPages,
    },
  };
}

export function createMiaoshouErpAdapter({ manifest, client }) {
  if (!manifest || !client) {
    throw new Error('Miaoshou ERP adapter dependencies missing');
  }
  const normalizer = createMiaoshouNormalizer();
  const listIdentity = (dataset, record) => {
    switch (dataset) {
      case 'warehouse':
        return record?.warehouseId == null ? null : String(record.warehouseId);
      case 'product':
        return record?.goodsSkuId == null ? null : String(record.goodsSkuId);
      case 'inventory_balance':
        return record?.goodsSkuWarehouseId == null
          ? null
          : String(record.goodsSkuWarehouseId);
      case 'package':
        return record?.opOrderPackageId == null
          ? null
          : String(record.opOrderPackageId);
      case 'stock_movement':
        return normalizer.normalizeStockMovement(record).roots[0]?.recordKey
          ?? null;
      case 'turnover_stat':
        return normalizer.normalizeTurnoverStat(record).roots[0]?.recordKey
          ?? null;
      case 'supplier':
        return normalizer.normalizeSupplier(record).roots[0]?.recordKey
          ?? null;
      case 'purchase_order':
        return normalizer.normalizePurchaseOrder(record).roots[0]?.recordKey
          ?? null;
      case 'third_party_warehouse_auth':
        return normalizer.normalizeThirdPartyWarehouseAuth(record)
          .roots[0]?.recordKey ?? null;
      case 'third_party_warehouse':
        return normalizer.normalizeThirdPartyWarehouse(record)
          .roots[0]?.recordKey ?? null;
      case 'sales_stat':
        return normalizer.normalizeSalesStat(record).roots[0]?.recordKey
          ?? null;
      case 'order_stat_item':
        return normalizer.normalizeOrderStatItem(record).roots[0]?.recordKey
          ?? null;
      case 'after_sales_cancel':
        return normalizer.normalizeAfterSalesCancel(record).roots[0]?.recordKey
          ?? null;
      case 'after_sales_return':
        return normalizer.normalizeAfterSalesReturn(record).roots[0]?.recordKey
          ?? null;
      default:
        throw new Error(`Unsupported Miaoshou list id: ${dataset}`);
    }
  };

  async function callPage(dataset, page, limit, query = {}) {
    const config = configFor(dataset);
    if (
      !Number.isSafeInteger(page)
      || page < 1
      || !Number.isSafeInteger(limit)
      || limit < 10
      || limit > config.pageLimit
    ) {
      throw new Error(`Miaoshou page request invalid: ${dataset}`);
    }
    const params = { page, pageSize: limit };
    for (const [key, value] of Object.entries(query)) {
      if (
        value !== undefined
        && value !== null
        && !(key === 'shopIds' && config.usesShopScope)
      ) {
        params[key] = value;
      }
    }
    if (config.requiresGoodsMode) {
      if (!['single', 'bundle'].includes(params.goodsMode)) {
        throw new Error('Miaoshou product goodsMode invalid');
      }
    }
    if (config.requiresPlatformWarehouseType) {
      if (!['FBT', 'FBA'].includes(params.platformWarehouseType)) {
        throw new Error('Miaoshou platform warehouse type invalid');
      }
    }
    if (config.usesShopScope) {
      const rawShopIds = Array.isArray(query.shopIds)
        ? query.shopIds
        : await discoverTikTokShopIds();
      const shopIds = [...new Set(rawShopIds.map(Number))];
      if (
        shopIds.length === 0
        || shopIds.length > 100
        || shopIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
      ) {
        throw new Error('Miaoshou shop scope invalid');
      }
      params.shopIds = shopIds;
    }
    if (config.requiresCurrency) {
      params.currency = typeof query.currency === 'string'
        && /^[A-Z]{3}$/.test(query.currency)
        ? query.currency
        : 'SGD';
      params.tzOffsetValue = 8;
    }
    if (config.requiresDimension) {
      params.dimension = ['sku', 'spu'].includes(query.dimension)
        ? query.dimension
        : 'sku';
    }
    if (config.defaultsPlatform) {
      params.platform = typeof query.platform === 'string'
        && query.platform
        ? query.platform
        : 'tiktok';
    }
    const result = await client.callReadTool(config.toolName, params);
    const operationId = operationFor(manifest, config.toolName);
    return {
      response: {
        operationId,
        status: 200,
        fetchedAt: result.fetchedAt,
        contentType: 'application/json',
        bytes: Buffer.from(result.text, 'utf8'),
      },
      json: result.json,
    };
  }

  async function* walkMode(dataset, query, goodsMode) {
    const config = configFor(dataset);
    const limit = Math.min(
      config.pageLimit,
      manifest.datasets?.[dataset]?.pageLimit
        ?? manifest.pagination?.defaultPageSize
        ?? config.pageLimit,
    );
    const identityGuard = createPaginationIdentityGuard({
      dataset,
      extractIdentity: (record) => listIdentity(dataset, record),
    });
    const first = await callPage(dataset, 1, limit, {
      ...query,
      ...(goodsMode ? { goodsMode } : {}),
    });
    const firstPage = pageData(first.json, config.listKey, 1, limit);
    identityGuard.register(firstPage.records, 1);
    yield {
      response: first.response,
      records: firstPage.records,
      metadata: firstPage.metadata,
    };
    if (firstPage.metadata.complete) {
      if (identityGuard.size() !== firstPage.metadata.total) {
        throw new Error('Miaoshou pagination identity completion mismatch');
      }
      return;
    }
    const expectedTotal = firstPage.metadata.total;
    const totalPages = firstPage.metadata.totalPages;
    for (let page = 2; page <= totalPages; page += 1) {
      const next = await callPage(dataset, page, limit, {
        ...query,
        ...(goodsMode ? { goodsMode } : {}),
      });
      const validated = pageData(next.json, config.listKey, page, limit);
      if (validated.metadata.total !== expectedTotal) {
        throw new Error('Miaoshou pagination total changed mid-walk');
      }
      identityGuard.register(validated.records, page);
      yield {
        response: next.response,
        records: validated.records,
        metadata: validated.metadata,
      };
    }
    if (identityGuard.size() !== expectedTotal) {
      throw new Error('Miaoshou pagination identity completion mismatch');
    }
  }

  async function discoverTikTokShopIds() {
    const ids = [];
    const seen = new Set();
    for (let pageNo = 1; pageNo <= 100; pageNo += 1) {
      const result = await client.callDirectReadTool(
        'productShopGetShopList',
        { platform: 'tiktok', pageNo, pageSize: 100 },
      );
      const rows = result.json?.data?.shopList;
      if (!Array.isArray(rows)) {
        throw new Error('Miaoshou shop discovery shape invalid');
      }
      for (const row of rows) {
        const id = Number(row?.shopId);
        if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
          ids.push(id);
          seen.add(id);
        }
      }
      if (rows.length < 100) return ids;
    }
    throw new Error('Miaoshou shop discovery exceeded page limit');
  }

  return {
    manifest,

    async listPage(dataset, { page, limit, query = {} }) {
      return callPage(dataset, page, limit, query);
    },

    async listStatic() {
      throw new Error('Miaoshou ERP dataset is not static');
    },

    async getDetail(dataset, recordId) {
      if (dataset !== 'product') {
        throw new Error(`Miaoshou ERP detail unsupported: ${dataset}`);
      }
      const goodsId = Number(recordId);
      if (
        !Number.isSafeInteger(goodsId)
        || goodsId <= 0
        || String(recordId) !== String(goodsId)
      ) {
        throw new Error('Miaoshou product detail goodsId invalid');
      }
      const toolName = 'ewmGoodsFetchGetGoodsInfo';
      const result = await client.callReadTool(toolName, { goodsId });
      return {
        response: {
          operationId: operationFor(manifest, toolName),
          status: 200,
          fetchedAt: result.fetchedAt,
          contentType: 'application/json',
          bytes: Buffer.from(result.text, 'utf8'),
        },
        json: result.json,
      };
    },

    normalizeList(dataset, record, query = {}) {
      switch (dataset) {
        case 'warehouse':
          return normalizer.normalizeWarehouse(record);
        case 'product':
          return normalizer.normalizeProduct(record);
        case 'inventory_balance':
          return normalizer.normalizeInventory(record);
        case 'package':
          return normalizer.normalizePackage(record);
        case 'stock_movement':
          return normalizer.normalizeStockMovement(record);
        case 'turnover_stat':
          return normalizer.normalizeTurnoverStat(record);
        case 'supplier':
          return normalizer.normalizeSupplier(record);
        case 'purchase_order':
          return normalizer.normalizePurchaseOrder(record);
        case 'third_party_warehouse_auth':
          return normalizer.normalizeThirdPartyWarehouseAuth(record);
        case 'third_party_warehouse':
          return normalizer.normalizeThirdPartyWarehouse(record);
        case 'sales_stat':
          return normalizer.normalizeSalesStat(record, query);
        case 'order_stat_item':
          return normalizer.normalizeOrderStatItem(record, query);
        case 'after_sales_cancel':
          return normalizer.normalizeAfterSalesCancel(record, query);
        case 'after_sales_return':
          return normalizer.normalizeAfterSalesReturn(record, query);
        default:
          throw new Error(`Unsupported Miaoshou normalization: ${dataset}`);
      }
    },

    normalizeDetail(dataset, json) {
      if (dataset !== 'product') {
        throw new Error(`Miaoshou ERP detail normalization unsupported: ${dataset}`);
      }
      const detail = json?.data?.goodsDetail;
      const skus = detail?.skuList;
      if (!detail || typeof detail !== 'object' || !Array.isArray(skus)) {
        throw new Error('Miaoshou product detail shape invalid');
      }
      const roots = [];
      const issues = [];
      for (const sku of skus) {
        const normalized = normalizer.normalizeProduct({
          ...sku,
          goodsId: sku?.goodsId ?? detail.goodsId,
          goodsName: sku?.goodsName ?? detail.goodsName,
          goodsMode: sku?.goodsMode ?? detail.goodsMode,
          goodsStatus: sku?.goodsStatus ?? detail.goodsStatus,
          goodsSaleStatus: sku?.goodsSaleStatus ?? detail.goodsSaleStatus,
          gmtCreate: sku?.gmtCreate ?? detail.gmtCreate,
          gmtModified: sku?.gmtModified ?? detail.gmtModified,
        });
        roots.push(...normalized.roots);
        issues.push(...normalized.issues);
      }
      return { roots, issues };
    },

    extractListId(dataset, record) {
      return listIdentity(dataset, record);
    },

    async *walkList(dataset, { query = {} } = {}) {
      if (dataset === 'product') {
        const modes = query.goodsMode
          ? [query.goodsMode]
          : ['single', 'bundle'];
        for (const goodsMode of modes) {
          yield* walkMode(dataset, query, goodsMode);
        }
        return;
      }
      if (
        dataset === 'package'
        && !Array.isArray(query.shopIds)
      ) {
        const shopIds = await discoverTikTokShopIds();
        if (shopIds.length === 0) {
          throw new Error('Miaoshou package collection requires shop scope');
        }
        for (const shopId of shopIds) {
          yield* walkMode(dataset, { ...query, shopIds: [shopId] }, null);
        }
        return;
      }
      if (dataset === 'third_party_warehouse') {
        const types = query.platformWarehouseType
          ? [query.platformWarehouseType]
          : ['FBT', 'FBA'];
        for (const platformWarehouseType of types) {
          yield* walkMode(
            dataset,
            { ...query, platformWarehouseType },
            null,
          );
        }
        return;
      }
      yield* walkMode(dataset, query, null);
    },
  };
}
