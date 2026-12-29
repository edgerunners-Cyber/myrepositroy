function column(name, type, nullable = false, sourceSql = null) {
  return Object.freeze({
    name,
    type,
    nullable,
    ...(sourceSql ? { sourceSql } : {}),
  });
}

const lineageColumns = [
  column(
    'source_region',
    'UTF8',
    false,
    'account.region',
  ),
  column('provider_code', 'UTF8'),
  column('source_account_id', 'UTF8'),
  column('record_hash', 'UTF8'),
  column('source_object_sha256', 'UTF8'),
  column('run_id', 'UTF8'),
  column('fetched_at', 'TIMESTAMP_MILLIS'),
];

function decimalText(name) {
  return column(name, 'UTF8', true, `source.${name}::text`);
}

function dateText(name) {
  return column(name, 'UTF8', true, `source.${name}::text`);
}

function snakeCaseIdentifier(value) {
  return value
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replaceAll(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase();
}

function auxiliaryText(key) {
  return column(
    snakeCaseIdentifier(key),
    'UTF8',
    true,
    `payload ->> '${key}'`,
  );
}

function auxiliaryNestedText(path) {
  const segments = path
    .split('.')
    .map((segment) => `'${segment.replaceAll("'", "''")}'`)
    .join(',');
  return column(
    snakeCaseIdentifier(path),
    'UTF8',
    true,
    `payload #>> ARRAY[${segments}]`,
  );
}

function wmsSpec({
  name,
  sourceTable,
  keyColumns,
  columns,
  selection = 'wms_region_current',
  sourceDataset = null,
}) {
  return Object.freeze({
    name,
    sourceTable,
    domain: 'wms',
    selection,
    sourceDataset,
    partitionKey: keyColumns,
    keyColumns,
    columns,
  });
}

function auxiliarySpec({
  name,
  sourceDataset,
  columns,
}) {
  const identityColumns = [
    column('source_region', 'UTF8', false, 'account.region'),
    column('provider_code', 'UTF8'),
    column('source_account_id', 'UTF8'),
    column('dataset', 'UTF8'),
    column('entity_id', 'UTF8'),
    column('related_id', 'UTF8'),
    column('scope', 'UTF8'),
    dateText('period_start'),
    dateText('period_end'),
  ];
  return wmsSpec({
    name,
    sourceTable: 'wms.provider_auxiliary_observation',
    selection: 'wms_region_auxiliary_latest',
    sourceDataset,
    keyColumns: [
      'source_region',
      'provider_code',
      'source_account_id',
      'dataset',
      'entity_id',
      'related_id',
      'scope',
      'period_start',
      'period_end',
    ],
    columns: [
      ...identityColumns,
      ...columns,
      column('record_hash', 'UTF8'),
      column('source_object_sha256', 'UTF8'),
      column('run_id', 'UTF8'),
      column('fetched_at', 'TIMESTAMP_MILLIS'),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  });
}

const warehouseIdentity = [
  'source_region',
  'provider_code',
  'source_account_id',
];

export const wmsParquetSpecs = Object.freeze([
  wmsSpec({
    name: 'wms_warehouses',
    sourceTable: 'wms.warehouse_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_warehouse_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_warehouse_id', 'UTF8'),
      column('name', 'UTF8'),
      column('native_status', 'UTF8', true),
      column('native_type', 'UTF8', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_items',
    sourceTable: 'wms.item_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_product_id',
      'external_sku',
    ],
    columns: [
      ...lineageColumns,
      column('item_id', 'UTF8', true),
      column('external_product_id', 'UTF8'),
      column('external_sku', 'UTF8'),
      column('product_name', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('native_status_text', 'UTF8', true),
      column('uom', 'UTF8', true),
      decimalText('weight'),
      column('weight_unit', 'UTF8', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_inventory_balances',
    sourceTable: 'wms.inventory_balance_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_product_id',
      'external_sku',
      'external_warehouse_id',
    ],
    columns: [
      ...lineageColumns,
      column('item_id', 'UTF8', true),
      column('physical_warehouse_id', 'UTF8', true),
      column('external_product_id', 'UTF8'),
      column('external_sku', 'UTF8'),
      column('external_warehouse_id', 'UTF8'),
      decimalText('on_hand_quantity'),
      decimalText('allocated_quantity'),
      decimalText('quarantined_quantity'),
      decimalText('available_quantity'),
      decimalText('in_transit_quantity'),
      column('measure_unit', 'UTF8'),
      column('native_status', 'UTF8', true),
      column(
        'quantity_scope',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'scope'",
      ),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('official_occurred_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_inventory_lots',
    sourceTable: 'wms.inventory_lot_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_product_id',
      'external_sku',
      'external_warehouse_id',
      'lot_key',
    ],
    columns: [
      ...lineageColumns,
      column('external_product_id', 'UTF8'),
      column('external_sku', 'UTF8'),
      column('external_warehouse_id', 'UTF8'),
      column('lot_key', 'UTF8'),
      column('lot_number', 'UTF8', true),
      column('central_code', 'UTF8', true),
      dateText('manufacturing_date'),
      dateText('expiry_date'),
      column('official_quality_status', 'UTF8', true),
      decimalText('on_hand_quantity'),
      decimalText('available_quantity'),
      decimalText('allocated_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column('official_occurred_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_merchants',
    sourceTable: 'wms.merchant_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_merchant_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_merchant_id', 'UTF8'),
      column('business_name', 'UTF8', true),
      column('merchant_type', 'UTF8', true),
      column('company_prefix', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_item_inventory_summaries',
    sourceTable: 'wms.item_inventory_summary_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_product_id',
      'external_sku',
    ],
    columns: [
      ...lineageColumns,
      column('external_product_id', 'UTF8'),
      column('external_sku', 'UTF8'),
      decimalText('on_hand_quantity'),
      decimalText('allocated_quantity'),
      decimalText('quarantined_quantity'),
      decimalText('available_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_scope',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'scope'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_inbound_orders',
    sourceTable: 'wms.inbound_order_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_asn_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_asn_id', 'UTF8'),
      column('external_warehouse_id', 'UTF8', true),
      column('external_purchase_order_id', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('native_status_text', 'UTF8', true),
      column('official_status_category', 'UTF8', true),
      column('expected_at', 'TIMESTAMP_MILLIS', true),
      column('official_created_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_inbound_lines',
    sourceTable: 'wms.inbound_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_asn_id',
      'external_line_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_asn_id', 'UTF8'),
      column('external_line_id', 'UTF8'),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      decimalText('expected_quantity'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_receipt_lines',
    sourceTable: 'wms.receipt_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_grn_id',
      'external_receipt_line_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_grn_id', 'UTF8'),
      column('external_receipt_line_id', 'UTF8'),
      column('external_asn_id', 'UTF8', true),
      column('external_asn_line_id', 'UTF8', true),
      column('external_warehouse_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      column('lot_number', 'UTF8', true),
      dateText('expiry_date'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('received_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_outbound_orders',
    sourceTable: 'wms.outbound_order_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_order_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_order_id', 'UTF8'),
      column('external_warehouse_id', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('native_status_text', 'UTF8', true),
      column('official_status_category', 'UTF8', true),
      column('placed_at', 'TIMESTAMP_MILLIS', true),
      column('shipped_at', 'TIMESTAMP_MILLIS', true),
      column('cancelled_at', 'TIMESTAMP_MILLIS', true),
      column('official_created_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_outbound_lines',
    sourceTable: 'wms.outbound_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_order_id',
      'external_line_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_order_id', 'UTF8'),
      column('external_line_id', 'UTF8'),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      decimalText('ordered_quantity'),
      decimalText('allocated_quantity'),
      decimalText('shipped_quantity'),
      decimalText('cancelled_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_shipment_packages',
    sourceTable: 'wms.shipment_package_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_package_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_package_id', 'UTF8'),
      column('external_order_id', 'UTF8', true),
      column('external_warehouse_id', 'UTF8', true),
      column('carrier_code', 'UTF8', true),
      column('carrier_name', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('native_status_text', 'UTF8', true),
      column('official_status_category', 'UTF8', true),
      column('packed_at', 'TIMESTAMP_MILLIS', true),
      column('shipped_at', 'TIMESTAMP_MILLIS', true),
      column('delivered_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_shipment_package_lines',
    sourceTable: 'wms.shipment_package_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_package_id',
      'package_line_key',
    ],
    columns: [
      ...lineageColumns,
      column('external_package_id', 'UTF8'),
      column('package_line_key', 'UTF8'),
      column('external_order_id', 'UTF8', true),
      column('external_order_line_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      decimalText('quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column(
        'quantity_scope',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'scope'",
      ),
    ],
  }),
  wmsSpec({
    name: 'wms_tracking_events',
    sourceTable: 'wms.tracking_event_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_package_id',
      'event_key',
    ],
    columns: [
      ...lineageColumns,
      column('external_package_id', 'UTF8'),
      column('event_key', 'UTF8'),
      column('external_event_id', 'UTF8', true),
      column('native_event_code', 'UTF8', true),
      column('official_event_category', 'UTF8', true),
      column('event_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_return_orders',
    sourceTable: 'wms.return_order_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_return_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_return_id', 'UTF8'),
      column('external_original_order_id', 'UTF8', true),
      column('external_warehouse_id', 'UTF8', true),
      column('return_type', 'UTF8', true),
      column('native_status', 'UTF8', true),
      column('native_status_text', 'UTF8', true),
      column('official_status_category', 'UTF8', true),
      column('requested_at', 'TIMESTAMP_MILLIS', true),
      column('received_at', 'TIMESTAMP_MILLIS', true),
      column('closed_at', 'TIMESTAMP_MILLIS', true),
      column('official_created_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_return_lines',
    sourceTable: 'wms.return_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_return_id',
      'external_return_line_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_return_id', 'UTF8'),
      column('external_return_line_id', 'UTF8'),
      column('external_order_line_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      decimalText('requested_quantity'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_return_receipt_lines',
    sourceTable: 'wms.return_receipt_line_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_grr_id',
      'external_receipt_line_id',
    ],
    columns: [
      ...lineageColumns,
      column('external_grr_id', 'UTF8'),
      column('external_receipt_line_id', 'UTF8'),
      column('external_return_id', 'UTF8', true),
      column('external_return_line_id', 'UTF8', true),
      column('external_warehouse_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      column('item_id', 'UTF8', true),
      column('lot_number', 'UTF8', true),
      dateText('expiry_date'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_source',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'source'",
      ),
      column('received_at', 'TIMESTAMP_MILLIS', true),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_inbound_warehouse_breakdowns',
    sourceTable: 'wms.inbound_warehouse_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_asn_id',
      'external_asn_line_id',
      'breakdown_key',
    ],
    columns: [
      ...lineageColumns,
      column('external_asn_id', 'UTF8'),
      column('external_asn_line_id', 'UTF8'),
      column('breakdown_key', 'UTF8'),
      column('external_warehouse_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      decimalText('expected_quantity'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_scope',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'scope'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  wmsSpec({
    name: 'wms_return_warehouse_breakdowns',
    sourceTable: 'wms.return_warehouse_current_v1',
    keyColumns: [
      ...warehouseIdentity,
      'external_return_id',
      'external_return_line_id',
      'breakdown_key',
    ],
    columns: [
      ...lineageColumns,
      column('external_return_id', 'UTF8'),
      column('external_return_line_id', 'UTF8'),
      column('breakdown_key', 'UTF8'),
      column('external_warehouse_id', 'UTF8', true),
      column('external_product_id', 'UTF8', true),
      column('external_sku', 'UTF8', true),
      decimalText('expected_quantity'),
      decimalText('received_quantity'),
      decimalText('accepted_quantity'),
      decimalText('rejected_quantity'),
      decimalText('quarantined_quantity'),
      column('measure_unit', 'UTF8'),
      column(
        'quantity_scope',
        'UTF8',
        true,
        "source.quantity_semantics ->> 'scope'",
      ),
      column('official_updated_at', 'TIMESTAMP_MILLIS', true),
    ],
  }),
  auxiliarySpec({
    name: 'wms_stock_movements',
    sourceDataset: 'stock_movement',
    columns: [
      auxiliaryText('goodsSkuWarehouseLogId'),
      auxiliaryText('goodsSkuWarehouseOutInLogId'),
      auxiliaryText('goodsSkuWarehouseId'),
      auxiliaryText('bizCode'),
      auxiliaryText('bizName'),
      auxiliaryText('bizNo'),
      auxiliaryText('bizRelatedId'),
      auxiliaryText('bizRelatedType'),
      auxiliaryText('warehouseId'),
      auxiliaryText('warehouseName'),
      auxiliaryText('goodsId'),
      auxiliaryText('goodsSkuId'),
      auxiliaryText('goodsSkuOuterId'),
      auxiliaryText('goodsMode'),
      auxiliaryText('beforeStockNum'),
      auxiliaryText('changeStockNum'),
      auxiliaryText('afterStockNum'),
      auxiliaryText('goodsPurchaseOrderInternalSn'),
      auxiliaryText('platformOrderSn'),
      auxiliaryText('thirdWarehouseStockOrderSn'),
      auxiliaryText('warehouseTakeStockTaskSn'),
      auxiliaryText('deliveryOrderSn'),
      auxiliaryText('returnSn'),
      auxiliaryText('appWarehouseOutStorageOrderSn'),
      auxiliaryText('appWarehouseOutStorageOrderSnPlatform'),
      auxiliaryText('appWarehouseOutStorageOrderSnStatus'),
      auxiliaryText('gmtCreate'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_stock_turnover',
    sourceDataset: 'turnover_stat',
    columns: [
      column(
        'goods_id',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsId']",
      ),
      column(
        'goods_mode',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsMode']",
      ),
      column(
        'goods_name',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsName']",
      ),
      column(
        'goods_sku_custom_code',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsSkuCustomCode']",
      ),
      column(
        'goods_sku_id',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsSkuId']",
      ),
      column(
        'goods_sku_outer_id',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsSkuOuterId']",
      ),
      column(
        'goods_sku_sub_name',
        'UTF8',
        true,
        "payload #>> ARRAY['goodsSkuInfo','goodsSkuSubName']",
      ),
      auxiliaryText('startDtStockNum'),
      auxiliaryText('endDtStockNum'),
      auxiliaryText('allInStorageCount'),
      auxiliaryText('otherOutStorageCount'),
      auxiliaryText('confirmUseGoodsSkuWarehouseCount'),
      auxiliaryText('saleRate'),
      auxiliaryText('turnoverDay'),
      auxiliaryText('turnoverRate'),
      auxiliaryText('rank'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_suppliers',
    sourceDataset: 'supplier',
    columns: [
      auxiliaryText('goodsSupplierId'),
      auxiliaryText('shopName'),
      auxiliaryText('source'),
      auxiliaryText('sourceName'),
      auxiliaryText('arrivalDays'),
      auxiliaryText('supplyTime'),
      auxiliaryText('totalPurchaseOrderNum'),
      auxiliaryText('totalPurchaseGoodsNum'),
      auxiliaryText('returnPurchaseGoodsNum'),
      auxiliaryText('returnPurchaseGoodsRate'),
      auxiliaryText('exceptionPurchaseOrderNum'),
      auxiliaryText('exceptionPurchaseOrderRate'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_purchase_orders',
    sourceDataset: 'purchase_order',
    columns: [
      auxiliaryText('goodsPurchaseOrderId'),
      auxiliaryText('goodsPurchaseOrderInternalSn'),
      auxiliaryText('goodsPurchaseOrderSn'),
      auxiliaryText('goodsPurchasePlatform'),
      auxiliaryText('goodsPurchaseTotalNum'),
      auxiliaryText('status'),
      auxiliaryText('gmtCreate'),
      auxiliaryText('gmtPredictArrival'),
      auxiliaryNestedText('supplier.sellerId'),
      auxiliaryNestedText('supplier.shopName'),
      auxiliaryNestedText('warehouse.warehouseName'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_third_party_warehouse_auth',
    sourceDataset: 'third_party_warehouse_auth',
    columns: [
      auxiliaryText('providerAuthId'),
      auxiliaryText('providerKind'),
      auxiliaryText('provider'),
      auxiliaryText('providerName'),
      auxiliaryText('platform'),
      auxiliaryText('status'),
      auxiliaryText('enabled'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_third_party_warehouses',
    sourceDataset: 'third_party_warehouse',
    columns: [
      auxiliaryText('warehouseId'),
      auxiliaryText('platformWarehouseType'),
      auxiliaryText('platformWarehouseCode'),
      auxiliaryText('warehouseName'),
      auxiliaryText('platform'),
      auxiliaryText('status'),
      auxiliaryText('countryCode'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_sales_stats',
    sourceDataset: 'sales_stat',
    columns: [
      auxiliaryText('goodsSkuId'),
      auxiliaryText('orderSaleCount'),
      auxiliaryText('goodsSaleCount'),
      auxiliaryText('goodsRefundCount'),
      auxiliaryText('rank'),
      auxiliaryNestedText('goodsSkuInfo.goodsId'),
      auxiliaryNestedText('goodsSkuInfo.goodsMode'),
      auxiliaryNestedText('goodsSkuInfo.goodsName'),
      auxiliaryNestedText('goodsSkuInfo.goodsSkuId'),
      auxiliaryNestedText('goodsSkuInfo.goodsSkuOuterId'),
      auxiliaryNestedText('goodsSkuInfo.goodsSkuSubName'),
      auxiliaryNestedText('goodsSkuInfo.goodsSkuCustomCode'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_order_stats',
    sourceDataset: 'order_stat_item',
    columns: [
      auxiliaryText('platformItemId'),
      auxiliaryText('platformItemNum'),
      auxiliaryText('platformOuterSkuId'),
      auxiliaryText('title'),
      auxiliaryText('payOrderCount'),
      auxiliaryText('paySaleCount'),
      auxiliaryText('refundOrderCount'),
      auxiliaryText('refundSaleCount'),
      auxiliaryText('validOrderCount'),
      auxiliaryText('validSaleCount'),
      auxiliaryText('refundRate'),
      auxiliaryText('shopName'),
    ],
  }),
  auxiliarySpec({
    name: 'wms_after_sales_returns',
    sourceDataset: 'after_sales_return',
    columns: [
      auxiliaryText('opOrderReturnId'),
      auxiliaryText('opOrderId'),
      auxiliaryText('platformReturnSn'),
      auxiliaryText('platformOrderSn'),
      auxiliaryText('shopId'),
      auxiliaryText('platform'),
      auxiliaryText('site'),
      auxiliaryText('status'),
      auxiliaryText('platformReturnStatus'),
      auxiliaryText('appReturnStatusText'),
      auxiliaryText('reverseType'),
      auxiliaryText('needsLogistics'),
      auxiliaryText('gmtCreateTime'),
      auxiliaryText('gmtDueDate'),
      auxiliaryText('itemCount'),
      column(
        'items',
        'UTF8',
        true,
        "(payload -> 'items')::text",
      ),
    ],
  }),
]);

export function isWmsParquetSpec(spec) {
  return spec?.domain === 'wms';
}

function selectedColumnsSql(spec) {
  return spec.columns
    .map((entry) =>
      `${entry.sourceSql ?? `source.${entry.name}`} AS ${entry.name}`)
    .join(', ');
}

function scopedSourceSql(spec) {
  return `
    ${spec.sourceTable} AS source
    JOIN wms.source_account AS account
      ON account.source_account_id = source.source_account_id
     AND account.provider_code = source.provider_code
    JOIN wms.provider AS provider
      ON provider.provider_code = source.provider_code
  `;
}

export function wmsParquetQueryFor(spec, { region }) {
  if (!isWmsParquetSpec(spec)) {
    throw new Error(`Not a WMS Parquet spec: ${spec?.name ?? 'unknown'}`);
  }
  if (spec.selection === 'wms_region_current') {
    return {
      text: `
        SELECT ${selectedColumnsSql(spec)}
        FROM ${scopedSourceSql(spec)}
        WHERE account.enabled = true
          AND provider.enabled = true
          AND account.region = $1
      `,
      values: [region],
    };
  }
  if (spec.selection === 'wms_region_auxiliary_latest') {
    return {
      text: `
        SELECT DISTINCT ON (
          source.source_account_id,
          source.dataset,
          source.entity_id,
          source.related_id,
          source.scope,
          source.period_start,
          source.period_end
        ) ${selectedColumnsSql(spec)}
        FROM ${scopedSourceSql(spec)}
        WHERE account.enabled = true
          AND provider.enabled = true
          AND account.region = $1
          AND source.dataset = $2
        ORDER BY
          source.source_account_id,
          source.dataset,
          source.entity_id,
          source.related_id,
          source.scope,
          source.period_start,
          source.period_end,
          source.fetched_at DESC,
          source.observation_id DESC
      `,
      values: [region, spec.sourceDataset],
    };
  }
  throw new Error(`Unsupported WMS Parquet selection: ${spec.selection}`);
}
