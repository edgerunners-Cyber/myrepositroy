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
  const skuByGoodsSkuId = new Map();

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
    skuByGoodsSkuId.set(goodsSkuId, externalSku);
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
    const externalSku = skuByGoodsSkuId.get(goodsSkuId) ?? goodsSkuId;
    const onHand = numberOrNull(record?.stockNum);
    const available = numberOrNull(record?.availableStockNum);
    const allocated = numberOrNull(record?.lockedStockNum);
    const inTransit = numberOrNull(record?.onWayNum);
    const onPlan = numberOrNull(record?.onPlanNum);
    const selected = {
      goodsId,
      goodsSkuId,
      goodsSkuOuterId: externalSku,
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

  return {
    normalizeWarehouse,
    normalizeProduct,
    normalizeInventory,
    normalizePackage,
  };
}
