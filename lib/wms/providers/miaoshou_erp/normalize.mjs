import { stableHash } from '../../../wms-provider-contract.mjs';
import { sanitizeForStorage } from '../../core/privacy.mjs';

function text(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function numberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (
    typeof value === 'string'
    && value.trim() !== ''
    && Number.isFinite(Number(value))
  ) {
    return Number(value);
  }
  return null;
}

function withZonedTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function dateOnly(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value
    : null;
}

function queryPeriod(query, startKeys, endKeys) {
  const start = startKeys
    .map((key) => dateOnly(query?.[key]))
    .find(Boolean);
  const end = endKeys
    .map((key) => dateOnly(query?.[key]))
    .find(Boolean);
  return { start: start ?? null, end: end ?? null };
}

function shopScope(query) {
  return Array.isArray(query?.shopIds)
    ? `shops:${query.shopIds.map(String).join(',')}`
    : 'shops:all';
}

function issue(ruleCode, recordKey, details = {}, severity = 'warning') {
  return {
    ruleCode,
    recordKey,
    severity,
    details: sanitizeForStorage(details) ?? {},
  };
}

function rootHash(dataset, recordKey, payload) {
  return stableHash({ dataset, record_key: recordKey, payload });
}

function childHash(dataset, parentKey, childName, payload) {
  return stableHash({
    dataset,
    parent_record_key: parentKey,
    child: childName,
    payload,
  });
}

function normalizedRoot({
  dataset,
  recordKey,
  selected,
  table,
  columns,
  identifiers = [],
  issues = [],
}) {
  const payload = sanitizeForStorage(selected);
  const recordHash = rootHash(dataset, recordKey, payload);
  return {
    dataset,
    recordKey,
    recordHash,
    payload,
    identifiers: identifiers.filter(
      (item) =>
        item
        && typeof item.identifier_value === 'string'
        && item.identifier_value,
    ),
    issues,
    observations: [{
      table,
      root: true,
      columns: { ...columns, record_hash: recordHash },
    }],
  };
}

function addChild(root, dataset, childName, selected, table, columns) {
  const payload = sanitizeForStorage(selected);
  root.observations.push({
    table,
    root: false,
    columns: {
      ...columns,
      record_hash: childHash(dataset, root.recordKey, childName, payload),
    },
  });
}

export function createMiaoshouNormalizer() {
  function normalizeWarehouse(record) {
    const externalWarehouseId = text(record?.warehouseId);
    if (!externalWarehouseId) {
      return {
        roots: [],
        issues: [issue('missing_era_warehouse_id', null, {}, 'error')],
      };
    }
    const selected = {
      warehouseId: externalWarehouseId,
      warehouseName: text(record?.warehouseName),
      isDefault: numberOrNull(record?.isDefault),
      nativeType: 'self_operated',
    };
    return {
      roots: [normalizedRoot({
        dataset: 'warehouse',
        recordKey: externalWarehouseId,
        selected,
        table: 'warehouse_source_record',
        columns: {
          external_warehouse_id: externalWarehouseId,
          name: selected.warehouseName ?? `Miaoshou warehouse ${externalWarehouseId}`,
          native_status: null,
          native_type: selected.nativeType,
          official_updated_at: null,
        },
      })],
      issues: [],
    };
  }

  function normalizeProduct(record) {
    const externalProductId = text(record?.goodsId);
    const goodsSkuId = text(record?.goodsSkuId);
    const externalSku = text(record?.goodsSkuOuterId) ?? goodsSkuId;
    if (!externalProductId || !externalSku || !goodsSkuId) {
      return {
        roots: [],
        issues: [issue('missing_era_product_sku_id', null, {}, 'error')],
      };
    }
    const selected = {
      goodsId: externalProductId,
      goodsSkuId,
      goodsSkuOuterId: text(record?.goodsSkuOuterId),
      goodsName: text(record?.goodsName),
      goodsMode: text(record?.goodsMode),
      goodsStatus: text(record?.goodsStatus),
      goodsSaleStatus: text(record?.goodsSaleStatus),
      status: text(record?.status),
      isInWarehouse: text(record?.isInWarehouse),
      stockNum: numberOrNull(record?.stockNum),
      lockStockNum: numberOrNull(record?.lockStockNum),
      weight: numberOrNull(record?.weight),
      width: numberOrNull(record?.width),
      height: numberOrNull(record?.height),
      length: numberOrNull(record?.length),
      gmtCreate: text(record?.gmtCreate),
      gmtModified: text(record?.gmtModified),
      platformOuterSkuIds: Array.isArray(record?.platformOuterSkuIds)
        ? record.platformOuterSkuIds.map(text).filter(Boolean).slice(0, 100)
        : [],
      platformSkuIds: Array.isArray(record?.platformSkuIds)
        ? record.platformSkuIds.map(text).filter(Boolean).slice(0, 100)
        : [],
    };
    const recordKey = `${externalProductId}:${externalSku}`;
    return {
      roots: [normalizedRoot({
        dataset: 'product',
        recordKey,
        selected,
        table: 'item_source_record',
        columns: {
          external_product_id: externalProductId,
          external_sku: externalSku,
          product_name: selected.goodsName,
          native_status: selected.goodsStatus ?? selected.status,
          native_status_text: selected.goodsSaleStatus,
          uom: null,
          weight: selected.weight,
          weight_unit: null,
          dimensions: {
            width: selected.width,
            height: selected.height,
            length: selected.length,
            unit: null,
          },
          official_updated_at: withZonedTimestamp(selected.gmtModified),
        },
        identifiers: [
          {
            identifier_type: 'sku',
            identifier_value: externalSku,
            is_primary: true,
          },
          {
            identifier_type: 'merchant_code',
            identifier_value: goodsSkuId,
            is_primary: false,
          },
        ],
      })],
      issues: [],
    };
  }

  function normalizeInventory(record) {
    const goodsId = text(record?.goodsId);
    const goodsSkuId = text(record?.goodsSkuId);
    const warehouseId = text(record?.warehouseId);
    if (!goodsId || !goodsSkuId || !warehouseId) {
      return {
        roots: [],
        issues: [issue('missing_era_inventory_identity', null, {}, 'error')],
      };
    }
    // goodsSkuId is the stable Miaoshou primary key. Resolve the merchant
    // SKU through wms.item_identifier at mapping/reconciliation time instead
    // of depending on product data having been normalized earlier in memory.
    const externalSku = goodsSkuId;
    const onHand = numberOrNull(record?.stockNum);
    const available = numberOrNull(record?.availableStockNum);
    const allocated = numberOrNull(record?.lockedStockNum);
    const inTransit = numberOrNull(record?.onWayNum);
    const onPlan = numberOrNull(record?.onPlanNum);
    const selected = {
      goodsId,
      goodsSkuId,
      goodsSkuOuterId: text(record?.goodsSkuOuterId),
      warehouseId,
      warehouseName: text(record?.warehouseName),
      onHand,
      available,
      allocated,
      inTransit,
      onPlan,
      warehouseShelfCellCodes: Array.isArray(record?.warehouseShelfCellCodes)
        ? record.warehouseShelfCellCodes.map(text).filter(Boolean).slice(0, 100)
        : [],
      quantitySemantics: {
        source: 'miaoshou_erp',
        scope: 'self_operated_warehouse_sku',
        official_fields: {
          on_hand: 'stockNum',
          available: 'availableStockNum',
          allocated: 'lockedStockNum',
          in_transit: 'onWayNum',
          on_plan: 'onPlanNum',
        },
      },
    };
    const recordKey = `${externalSku}:${warehouseId}`;
    return {
      roots: [normalizedRoot({
        dataset: 'inventory_balance',
        recordKey,
        selected,
        table: 'inventory_balance_observation',
        columns: {
          external_product_id: goodsId,
          external_sku: externalSku,
          external_warehouse_id: warehouseId,
          on_hand_quantity: onHand,
          allocated_quantity: allocated,
          quarantined_quantity: null,
          available_quantity: available,
          in_transit_quantity: inTransit,
          measure_unit: 'unit',
          native_status: null,
          quantity_semantics: selected.quantitySemantics,
          official_occurred_at: null,
          official_updated_at: null,
        },
      })],
      issues: [],
    };
  }

  function normalizePackage(record) {
    const packageId = text(record?.opOrderPackageId);
    const order = record?.orderInfo ?? {};
    const orderId = text(order?.opOrderId) ?? text(order?.platformOrderSn);
    const lastMile = record?.opOrderPackageToPlatformLastMile ?? {};
    const agent = record?.logisticsAgentProductInfo ?? {};
    if (!packageId) {
      return {
        roots: [],
        issues: [issue('missing_era_package_id', null, {}, 'error')],
      };
    }
    const selected = sanitizeForStorage({
      opOrderPackageId: packageId,
      appPackageNo: text(record?.appPackageNo),
      platform: text(record?.platform),
      site: text(record?.site),
      shopId: text(record?.shopId),
      order: {
        opOrderId: text(order?.opOrderId),
        platformOrderSn: text(order?.platformOrderSn),
        platformOrderStatus: text(order?.platformOrderStatus),
        appOrderStatus: text(order?.appOrderStatus),
        appOrderStatusText: text(order?.appOrderStatusText),
        platformWarehouseName: text(order?.platformWarehouseName),
        gmtOrderStart: text(order?.gmtOrderStart),
        gmtOrderModified: text(order?.gmtOrderModified),
        gmtPay: text(order?.gmtPay),
        gmtDelivery: text(order?.gmtDelivery),
      },
      package: {
        platformPackageStatus: text(record?.platformPackageStatus),
        appPackageStatus: text(record?.appPackageStatus),
        appPackageStatusText: text(record?.appPackageStatusText),
        fulfillmentType: text(record?.fulfillmentType),
      },
      logistics: {
        logisticsNo: text(record?.logisticsNo) ?? text(lastMile?.logisticsNo),
        logisticsCompany: text(lastMile?.logisticsCompany)
          ?? text(agent?.logisticsCompany),
        platformPackageNo: text(lastMile?.platformPackageNo)
          ?? text(agent?.platformPackageNo),
        warehouseName: text(agent?.warehouseName)
          ?? text(order?.platformWarehouseName),
      },
    });
    const packagePayload = {
      ...selected,
      items: Array.isArray(record?.items)
        ? record.items.slice(0, 500).map((item) => ({
          opOrderItemId: text(item?.opOrderItemId),
          opOrderPackageItemId: text(item?.opOrderPackageItemId),
          platformItemId: text(item?.platformItemId),
          platformSkuId: text(item?.platformSkuId),
          platformOuterSkuId: text(item?.platformOuterSkuId),
          quantity: numberOrNull(item?.quantity),
          isGift: text(item?.isGift),
        }))
        : [],
    };
    const recordKey = packageId;
    const root = normalizedRoot({
      dataset: 'package',
      recordKey,
      selected: packagePayload,
      table: 'shipment_package_observation',
      columns: {
        external_package_id: packageId,
        external_order_id: orderId,
        external_warehouse_id: null,
        carrier_code: null,
        carrier_name: selected.logistics.logisticsCompany,
        tracking_number: selected.logistics.logisticsNo,
        native_status: selected.package.appPackageStatus,
        native_status_text: selected.package.appPackageStatusText,
        official_status_category: null,
        packed_at: null,
        shipped_at: null,
        delivered_at: null,
        official_updated_at: withZonedTimestamp(order?.gmtOrderModified),
        marketplace_package_id: selected.logistics.platformPackageNo
          ?? selected.appPackageNo,
      },
    });
    for (const [index, item] of packagePayload.items.entries()) {
      const lineId = item.opOrderPackageItemId
        ?? item.opOrderItemId
        ?? `${packageId}:${index}`;
      addChild(
        root,
        'package',
        `line:${lineId}`,
        item,
        'shipment_package_line_observation',
        {
          external_package_id: packageId,
          package_line_key: lineId,
          external_order_id: orderId,
          external_order_line_id: item.opOrderItemId,
          external_product_id: item.platformItemId,
          external_sku: item.platformOuterSkuId ?? item.platformSkuId,
          quantity: item.quantity,
          measure_unit: 'unit',
          quantity_semantics: {
            source: 'miaoshou_erp',
            scope: 'package_item_quantity',
          },
        },
      );
    }
    return { roots: [root], issues: [] };
  }

  function normalizeAuxiliary({
    dataset,
    entityId,
    relatedId = '',
    scope = '',
    periodStart = null,
    periodEnd = null,
    selected,
    officialUpdatedAt = null,
  }) {
    if (!entityId) {
      return {
        roots: [],
        issues: [issue(`missing_${dataset}_entity_id`, null, {}, 'error')],
      };
    }
    return {
      roots: [normalizedRoot({
        dataset,
        recordKey: entityId,
        selected,
        table: 'provider_auxiliary_observation',
        columns: {
          dataset,
          entity_id: entityId,
          related_id: relatedId,
          scope,
          period_start: periodStart,
          period_end: periodEnd,
          payload: selected,
          official_updated_at: officialUpdatedAt,
        },
      })],
      issues: [],
    };
  }

  function normalizeStockMovement(record) {
    const entityId = text(record?.goodsSkuWarehouseLogId)
      ?? text(record?.goodsSkuWarehouseOutInLogId)
      ?? [
        text(record?.goodsSkuWarehouseId),
        text(record?.bizNo),
        text(record?.bizRelatedId),
        text(record?.gmtCreate),
      ].filter(Boolean).join(':');
    const selected = {
      goodsSkuWarehouseLogId: text(record?.goodsSkuWarehouseLogId),
      goodsSkuWarehouseOutInLogId: text(record?.goodsSkuWarehouseOutInLogId),
      goodsSkuWarehouseId: text(record?.goodsSkuWarehouseId),
      bizCode: text(record?.bizCode),
      bizName: text(record?.bizName),
      bizNo: text(record?.bizNo),
      bizRelatedId: text(record?.bizRelatedId),
      bizRelatedType: text(record?.bizRelatedType),
      warehouseId: text(record?.warehouseId),
      warehouseName: text(record?.warehouseName),
      goodsId: text(record?.goodsId),
      goodsSkuId: text(record?.goodsSkuId),
      goodsSkuOuterId: text(record?.goodsSkuOuterId),
      goodsMode: text(record?.goodsMode),
      beforeStockNum: numberOrNull(record?.beforeStockNum),
      changeStockNum: numberOrNull(record?.changeStockNum),
      afterStockNum: numberOrNull(record?.afterStockNum),
      goodsPurchaseOrderInternalSn:
        text(record?.goodsPurchaseOrderInternalSn),
      platformOrderSn: text(record?.platformOrderSn),
      thirdWarehouseStockOrderSn:
        text(record?.thirdWarehouseStockOrderSn),
      warehouseTakeStockTaskSn: text(record?.warehouseTakeStockTaskSn),
      deliveryOrderSn: text(record?.deliveryOrderSn),
      returnSn: text(record?.returnSn),
      appWarehouseOutStorageOrderSn:
        text(record?.appWarehouseOutStorageOrderSn),
      appWarehouseOutStorageOrderSnPlatform:
        text(record?.appWarehouseOutStorageOrderSnPlatform),
      appWarehouseOutStorageOrderSnStatus:
        text(record?.appWarehouseOutStorageOrderSnStatus),
      gmtCreate: text(record?.gmtCreate),
    };
    return normalizeAuxiliary({
      dataset: 'stock_movement',
      entityId,
      relatedId:
        selected.goodsSkuOuterId ?? selected.goodsSkuId ?? '',
      scope: selected.warehouseId ?? selected.warehouseName ?? '',
      selected,
      officialUpdatedAt: withZonedTimestamp(selected.gmtCreate),
    });
  }

  function normalizeTurnoverStat(record, query = {}) {
    const info = record?.goodsSkuInfo ?? {};
    const entityId = text(info.goodsSkuId)
      ?? text(info.goodsSkuOuterId)
      ?? text(info.goodsId);
    const selected = {
      rank: text(record?.rank),
      turnoverRate: text(record?.turnoverRate),
      turnoverDay: text(record?.turnoverDay),
      saleRate: text(record?.saleRate),
      endDtStockNum: numberOrNull(record?.endDtStockNum),
      startDtStockNum: numberOrNull(record?.startDtStockNum),
      confirmUseGoodsSkuWarehouseCount:
        numberOrNull(record?.confirmUseGoodsSkuWarehouseCount),
      otherOutStorageCount: numberOrNull(record?.otherOutStorageCount),
      allInStorageCount: numberOrNull(record?.allInStorageCount),
      goodsSkuInfo: {
        goodsName: text(info.goodsName),
        goodsMode: text(info.goodsMode),
        goodsId: text(info.goodsId),
        goodsSkuId: text(info.goodsSkuId),
        goodsSkuOuterId: text(info.goodsSkuOuterId),
        goodsSkuSubName: text(info.goodsSkuSubName),
        goodsSkuCustomCode: text(info.goodsSkuCustomCode),
      },
    };
    return normalizeAuxiliary({
      dataset: 'turnover_stat',
      entityId,
      relatedId: text(info.goodsId) ?? '',
      scope: Array.isArray(query.warehouseIds)
        ? `warehouse:${query.warehouseIds.join(',')}`
        : 'warehouse:all',
      periodStart: query.gmtStart ?? null,
      periodEnd: query.gmtEnd ?? null,
      selected,
    });
  }

  function normalizeSupplier(record) {
    return normalizeAuxiliary({
      dataset: 'supplier',
      entityId: text(record?.goodsSupplierId),
      scope: text(record?.source) ?? '',
      selected: {
        goodsSupplierId: text(record?.goodsSupplierId),
        source: text(record?.source),
        sourceName: text(record?.sourceName),
        shopName: text(record?.shopName),
        arrivalDays: numberOrNull(record?.arrivalDays),
        supplyTime: numberOrNull(record?.supplyTime),
        totalPurchaseOrderNum: numberOrNull(record?.totalPurchaseOrderNum),
        returnPurchaseGoodsRate: text(record?.returnPurchaseGoodsRate),
        exceptionPurchaseOrderRate:
          text(record?.exceptionPurchaseOrderRate),
        totalPurchaseGoodsNum: numberOrNull(record?.totalPurchaseGoodsNum),
        returnPurchaseGoodsNum: numberOrNull(record?.returnPurchaseGoodsNum),
        exceptionPurchaseOrderNum:
          numberOrNull(record?.exceptionPurchaseOrderNum),
      },
    });
  }

  function normalizePurchaseOrder(record) {
    const supplier = record?.goodsPurchaseOrderSupplier ?? {};
    const warehouse = record?.warehouse ?? {};
    const selected = {
      goodsPurchaseOrderId: text(record?.goodsPurchaseOrderId),
      goodsPurchaseOrderInternalSn:
        text(record?.goodsPurchaseOrderInternalSn),
      goodsPurchaseOrderSn: text(record?.goodsPurchaseOrderSn),
      goodsPurchasePlatform: text(record?.goodsPurchasePlatform),
      status: text(record?.status),
      goodsPurchaseTotalNum: numberOrNull(record?.goodsPurchaseTotalNum),
      gmtCreate: text(record?.gmtCreate),
      gmtPredictArrival: text(record?.gmtPredictArrival),
      supplier: {
        shopName: text(supplier.shopName),
        sellerId: text(supplier.sellerId),
      },
      warehouse: {
        warehouseName: text(warehouse.warehouseName),
      },
      goodsPurchaseOrderSkuList: Array.isArray(
        record?.goodsPurchaseOrderSkuList,
      )
        ? record.goodsPurchaseOrderSkuList.slice(0, 500).map((line) => ({
          goodsPurchaseOrderSkuId: text(line?.goodsPurchaseOrderSkuId),
          goodsSkuId: text(line?.goodsSkuId),
          goodsName: text(line?.goodsName),
          goodsSkuSubName: text(line?.goodsSkuSubName),
          goodsSkuOuterId: text(line?.goodsSkuOuterId),
          purchaseNum: numberOrNull(line?.purchaseNum),
          receiveNum: numberOrNull(line?.receiveNum),
        }))
        : [],
      shippingList: Array.isArray(record?.shippingList)
        ? record.shippingList.slice(0, 100).map((shipping) => ({
          goodsPurchaseOrderShippingId:
            text(shipping?.goodsPurchaseOrderShippingId),
          platformOrderSn: text(shipping?.platformOrderSn),
          platformOrderStatus: text(shipping?.platformOrderStatus),
          platform: text(shipping?.platform),
          platformName: text(shipping?.platformName),
          platformOrderOriginStatus:
            text(shipping?.platformOrderOriginStatus),
        }))
        : [],
    };
    return normalizeAuxiliary({
      dataset: 'purchase_order',
      entityId: text(record?.goodsPurchaseOrderId),
      relatedId: text(supplier.sellerId) ?? '',
      scope: text(warehouse.warehouseName) ?? '',
      selected,
      officialUpdatedAt: withZonedTimestamp(record?.gmtCreate),
    });
  }

  function normalizeThirdPartyWarehouseAuth(record) {
    const entityId = text(record?.thirdWarehouseProviderAgentAuthId)
      ?? text(record?.thirdWarehouseForwarderProviderAuthId)
      ?? text(record?.thirdWarehouseProviderAuthId)
      ?? text(record?.providerAuthId)
      ?? text(record?.authId)
      ?? text(record?.id);
    const selected = {
      providerAuthId: entityId,
      providerKind: text(record?.providerAuthType)
        ?? text(record?.providerType)
        ?? text(record?.type)
        ?? text(record?.sourceType),
      provider: text(record?.provider)
        ?? text(record?.providerCode)
        ?? text(record?.source),
      providerName: text(record?.providerName)
        ?? text(record?.name),
      platform: text(record?.platform),
      status: text(record?.status)
        ?? text(record?.authStatus),
      enabled: numberOrNull(record?.enabled)
        ?? numberOrNull(record?.isEnabled),
    };
    return normalizeAuxiliary({
      dataset: 'third_party_warehouse_auth',
      entityId,
      scope: selected.providerKind ?? selected.provider ?? '',
      selected,
    });
  }

  function normalizeThirdPartyWarehouse(record) {
    const entityId = text(record?.warehouseId)
      ?? text(record?.platformWarehouseId)
      ?? text(record?.id);
    const selected = {
      warehouseId: entityId,
      platformWarehouseType: text(record?.platformWarehouseType)
        ?? text(record?.warehouseType),
      platformWarehouseCode: text(record?.platformWarehouseCode)
        ?? text(record?.warehouseCode),
      warehouseName: text(record?.warehouseName)
        ?? text(record?.name),
      platform: text(record?.platform),
      status: text(record?.status),
      countryCode: text(record?.countryCode)
        ?? text(record?.country),
    };
    return normalizeAuxiliary({
      dataset: 'third_party_warehouse',
      entityId,
      scope: selected.platformWarehouseType ?? selected.platform ?? '',
      selected,
    });
  }

  function normalizeSalesStat(record, query = {}) {
    const info = record?.goodsSkuInfo ?? {};
    const entityId = text(record?.goodsSkuId)
      ?? text(info.goodsSkuId)
      ?? text(info.goodsSkuOuterId);
    const period = queryPeriod(query, ['gmtStart', 'dtStart'], ['gmtEnd', 'dtEnd']);
    const selected = {
      goodsSkuId: text(record?.goodsSkuId) ?? text(info.goodsSkuId),
      orderSaleCount: numberOrNull(record?.orderSaleCount),
      goodsSaleCount: numberOrNull(record?.goodsSaleCount),
      goodsRefundCount: numberOrNull(record?.goodsRefundCount),
      rank: numberOrNull(record?.rank) ?? text(record?.rank),
      goodsSkuInfo: {
        goodsName: text(info.goodsName),
        goodsMode: text(info.goodsMode),
        goodsId: text(info.goodsId),
        goodsSkuId: text(info.goodsSkuId),
        goodsSkuOuterId: text(info.goodsSkuOuterId),
        goodsSkuSubName: text(info.goodsSkuSubName),
        goodsSkuCustomCode: text(info.goodsSkuCustomCode),
      },
    };
    return normalizeAuxiliary({
      dataset: 'sales_stat',
      entityId,
      relatedId: text(info.goodsId) ?? '',
      scope: shopScope(query),
      periodStart: period.start,
      periodEnd: period.end,
      selected,
    });
  }

  function normalizeOrderStatItem(record, query = {}) {
    const platformItemId = text(record?.platformItemId);
    const externalSku = text(record?.platformOuterSkuId);
    const entityId = [platformItemId, externalSku].filter(Boolean).join(':')
      || text(record?.platformItemNum);
    const period = queryPeriod(query, ['dtStart', 'gmtStart'], ['dtEnd', 'gmtEnd']);
    const selected = {
      platformItemId,
      platformItemNum: text(record?.platformItemNum),
      platformOuterSkuId: externalSku,
      title: text(record?.title),
      payOrderCount: numberOrNull(record?.payOrderCount),
      paySaleCount: numberOrNull(record?.paySaleCount),
      refundOrderCount: numberOrNull(record?.refundOrderCount),
      refundSaleCount: numberOrNull(record?.refundSaleCount),
      validOrderCount: numberOrNull(record?.validOrderCount),
      validSaleCount: numberOrNull(record?.validSaleCount),
      refundRate: text(record?.refundRate),
      shopName: text(record?.shopName),
    };
    return normalizeAuxiliary({
      dataset: 'order_stat_item',
      entityId,
      relatedId: selected.platformItemNum ?? '',
      scope: [
        shopScope(query),
        `currency:${query.currency ?? 'SGD'}`,
        `dimension:${query.dimension ?? 'sku'}`,
      ].join('|'),
      periodStart: period.start,
      periodEnd: period.end,
      selected,
    });
  }

  function normalizeAfterSalesCancel(record, query = {}) {
    const entityId = text(record?.opOrderCancelId)
      ?? text(record?.platformOrderSn)
      ?? text(record?.opOrderId);
    const period = queryPeriod(
      query,
      ['gmtStartFrom', 'gmtStart'],
      ['gmtStartTo', 'gmtEnd'],
    );
    const selected = {
      opOrderCancelId: text(record?.opOrderCancelId),
      opOrderId: text(record?.opOrderId),
      platformOrderSn: text(record?.platformOrderSn),
      shopId: text(record?.shopId),
      platform: text(record?.platform),
      site: text(record?.site),
      status: text(record?.status)
        ?? text(record?.platformOrderStatus)
        ?? text(record?.appOrderStatus),
      reverseType: text(record?.reverseType),
      gmtCreateTime: text(record?.gmtCreateTime)
        ?? text(record?.gmtCreate),
      gmtModifiedTime: text(record?.gmtModifiedTime)
        ?? text(record?.gmtModified),
    };
    return normalizeAuxiliary({
      dataset: 'after_sales_cancel',
      entityId,
      relatedId: selected.platformOrderSn ?? selected.opOrderId ?? '',
      scope: `${text(query.platform) ?? 'tiktok'}|shops:${text(record?.shopId) ?? 'all'}`,
      periodStart: period.start,
      periodEnd: period.end,
      selected,
      officialUpdatedAt: withZonedTimestamp(selected.gmtModifiedTime),
    });
  }

  function normalizeAfterSalesReturn(record, query = {}) {
    const entityId = text(record?.opOrderReturnId)
      ?? text(record?.platformReturnSn);
    const period = queryPeriod(
      query,
      ['gmtStartFrom', 'gmtStart'],
      ['gmtStartTo', 'gmtEnd'],
    );
    const items = Array.isArray(record?.items)
      ? record.items.slice(0, 500).map((item) => ({
          platformOuterSkuId: text(item?.platformOuterSkuId),
          platformSkuId: text(item?.platformSkuId),
          quantity: numberOrNull(item?.quantity),
        }))
      : [];
    const selected = {
      opOrderReturnId: text(record?.opOrderReturnId),
      opOrderId: text(record?.opOrderId),
      platformReturnSn: text(record?.platformReturnSn),
      platformOrderSn: text(record?.platformOrderSn),
      shopId: text(record?.shopId),
      platform: text(record?.platform),
      site: text(record?.site),
      status: text(record?.status),
      platformReturnStatus: text(record?.platformReturnStatus),
      appReturnStatusText: text(record?.appReturnStatusText),
      reverseType: text(record?.reverseType),
      needsLogistics: numberOrNull(record?.needsLogistics),
      gmtCreateTime: text(record?.gmtCreateTime),
      gmtDueDate: text(record?.gmtDueDate),
      itemCount: items.length,
      items,
    };
    return normalizeAuxiliary({
      dataset: 'after_sales_return',
      entityId,
      relatedId: selected.platformOrderSn ?? selected.opOrderId ?? '',
      scope: `${text(query.platform) ?? 'tiktok'}|shops:${text(record?.shopId) ?? 'all'}`,
      periodStart: period.start,
      periodEnd: period.end,
      selected,
      officialUpdatedAt: withZonedTimestamp(selected.gmtCreateTime),
    });
  }

  return {
    normalizeWarehouse,
    normalizeProduct,
    normalizeInventory,
    normalizePackage,
    normalizeStockMovement,
    normalizeTurnoverStat,
    normalizeSupplier,
    normalizePurchaseOrder,
    normalizeThirdPartyWarehouseAuth,
    normalizeThirdPartyWarehouse,
    normalizeSalesStat,
    normalizeOrderStatItem,
    normalizeAfterSalesCancel,
    normalizeAfterSalesReturn,
  };
}
