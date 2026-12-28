import { canonicalJson, stableHash } from '../../../wms-provider-contract.mjs';
import { sanitizeForStorage } from '../../core/privacy.mjs';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const childNamesByRoot = new WeakMap();

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function text(value) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function numberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (
    typeof value === 'string' &&
    value.trim() !== '' &&
    Number.isFinite(Number(value))
  ) {
    return Number(value);
  }
  return null;
}

function booleanOrNull(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  return null;
}

function timestampOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim());
  if (!hasZone) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function dateOnlyOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed)
    ? null
    : new Date(parsed).toISOString().slice(0, 10);
}

function rootHash(dataset, key, payload) {
  return stableHash({ dataset, record_key: key, payload });
}

function childHash(dataset, parentKey, childName, payload) {
  return stableHash({
    dataset,
    parent_record_key: parentKey,
    child: childName,
    payload,
  });
}

function issue(ruleCode, recordKey, details = {}, severity = 'warning') {
  return {
    ruleCode,
    recordKey,
    severity,
    details: sanitizeForStorage(details) ?? {},
  };
}

function occurrenceKey(base, seen) {
  const count = (seen.get(base) ?? 0) + 1;
  seen.set(base, count);
  return count === 1 ? base : `${base}:duplicate:${count}`;
}

function withAggregatedIssues(roots, issues = []) {
  return {
    roots,
    issues: [...issues, ...roots.flatMap((root) => root.issues ?? [])],
  };
}

function normalizedRoot({
  dataset,
  recordKey,
  payload,
  rootTable,
  rootColumns,
  issues = [],
  identifiers = null,
}) {
  const safePayload = sanitizeForStorage(payload);
  const hash = rootHash(dataset, recordKey, safePayload);
  return {
    dataset,
    recordKey,
    recordHash: hash,
    payload: safePayload,
    observations: [
      {
        table: rootTable,
        root: true,
        columns: {
          ...rootColumns,
          record_hash: hash,
        },
      },
    ],
    identifiers,
    issues,
  };
}

function addChild(root, dataset, childName, payload, table, columns) {
  if (typeof childName !== 'string' || !childName.trim()) {
    throw new Error('WMS normalized child key missing');
  }
  let childNames = childNamesByRoot.get(root);
  if (!childNames) {
    childNames = new Set();
    childNamesByRoot.set(root, childNames);
  }
  if (childNames.has(childName)) {
    root.issues ??= [];
    root.issues.push(
      issue(
        'duplicate_child_key',
        root.recordKey,
        {
          table,
          childKey: childName,
          disposition: 'duplicate_occurrence_skipped',
        },
        'warning',
      ),
    );
    return false;
  }
  childNames.add(childName);
  const safePayload = sanitizeForStorage(payload);
  root.observations.push({
    table,
    root: false,
    columns: {
      ...columns,
      record_hash: childHash(dataset, root.recordKey, childName, safePayload),
    },
  });
  return true;
}

export function normalizeMerchant(payload) {
  const record = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
  const externalId = text(record?.merchantId);
  if (!externalId) {
    return { roots: [], issues: [issue('missing_merchant_id', null, {}, 'error')] };
  }
  const selected = {
    merchantId: externalId,
    businessName: text(record.businessName),
    merchantType: text(record.merchantType),
    companyPrefix: text(record.companyPrefix),
  };
  return {
    roots: [
      normalizedRoot({
        dataset: 'merchant',
        recordKey: externalId,
        payload: selected,
        rootTable: 'merchant_observation',
        rootColumns: {
          external_merchant_id: externalId,
          business_name: selected.businessName,
          merchant_type: selected.merchantType,
          company_prefix: selected.companyPrefix,
          native_status: null,
        },
      }),
    ],
    issues: [],
  };
}

export function normalizeWarehouse(payload) {
  const input = Array.isArray(payload?.data) ? payload.data : asArray(payload);
  const roots = [];
  const issues = [];
  input.forEach((record, index) => {
    const externalId = text(record?.id);
    if (!externalId) {
      issues.push(issue('missing_warehouse_id', `row:${index}`, {}, 'error'));
      return;
    }
    const selected = {
      id: externalId,
      name: text(record.name),
      status: text(record.status),
      type: text(record.type),
    };
    roots.push(
      normalizedRoot({
        dataset: 'warehouse',
        recordKey: externalId,
        payload: selected,
        rootTable: 'warehouse_source_record',
        rootColumns: {
          external_warehouse_id: externalId,
          name: selected.name,
          native_status: selected.status,
          native_type: selected.type,
          official_updated_at: null,
        },
      }),
    );
  });
  return { roots, issues };
}

export function normalizeProduct(payload) {
  const record = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
  const externalProductId = text(record?.productId);
  const externalSku = text(record?.sku);
  const recordKey = externalProductId && externalSku
    ? `${externalProductId}:${externalSku}`
    : null;
  if (!recordKey) {
    return {
      roots: [],
      issues: [issue('missing_product_or_sku', null, {}, 'error')],
    };
  }
  const selected = sanitizeForStorage({
    productId: externalProductId,
    sku: externalSku,
    productName: text(record.productName),
    status: numberOrNull(record.status),
    statusText: text(record.statusText),
    uom: text(record.uom),
    weight: numberOrNull(record.weight),
    weightUnit: text(record.weightUnit),
    height: numberOrNull(record.height),
    length: numberOrNull(record.length),
    width: numberOrNull(record.width),
    dimensionUnit: text(record.dimensionUnit),
    centralCodes: asArray(record.centralCodes).map(text).filter(Boolean),
    upcCodes: asArray(record.upcCodes).map(text).filter(Boolean),
    upcRevision: numberOrNull(record.upcRevision),
    cartonBarcode: text(record.cartonBarcode),
    cartonQuantity: numberOrNull(record.cartonQuantity),
    dischargeFlow: text(record.dischargeFlow),
    productShelveLife: numberOrNull(record.productShelveLife),
    hasInstallationService: booleanOrNull(record.hasInstallationService),
    availableQuantity: numberOrNull(record.availableQuantity),
    allocatedQuantity: numberOrNull(record.allocatedQuantity),
    quarantinedQuantity: numberOrNull(record.quarantinedQuantity),
    onHandQuantity: numberOrNull(record.onHandQuantity),
    warehouseInventory: asArray(record.warehouseInventory).map((entry) => ({
      warehouseId: text(entry?.warehouseId),
      availableQuantity: numberOrNull(entry?.availableQuantity),
      allocatedQuantity: numberOrNull(entry?.allocatedQuantity),
      quarantinedQuantity: numberOrNull(entry?.quarantinedQuantity),
      onHandQuantity: numberOrNull(entry?.onHandQuantity),
    })),
  });
  const root = normalizedRoot({
    dataset: 'product',
    recordKey,
    payload: selected,
    rootTable: 'item_source_record',
    rootColumns: {
      external_product_id: externalProductId,
      external_sku: externalSku,
      product_name: selected.productName,
      native_status: text(record.status),
      native_status_text: selected.statusText,
      uom: selected.uom,
      weight: selected.weight,
      weight_unit: selected.weightUnit,
      dimensions: {
        height: selected.height,
        length: selected.length,
        width: selected.width,
        unit: selected.dimensionUnit,
      },
      official_updated_at: null,
    },
    identifiers: [
      ...selected.centralCodes.map((value) => ({
        identifier_type: 'central_code',
        identifier_value: value,
        is_primary: false,
      })),
      ...selected.upcCodes.map((value, index) => ({
        identifier_type: 'upc',
        identifier_value: value,
        is_primary: index === 0,
      })),
    ],
  });
  addChild(
    root,
    'product',
    'summary',
    selected,
    'item_inventory_summary_observation',
    {
      external_product_id: externalProductId,
      external_sku: externalSku,
      on_hand_quantity: selected.onHandQuantity,
      allocated_quantity: selected.allocatedQuantity,
      quarantined_quantity: selected.quarantinedQuantity,
      available_quantity: selected.availableQuantity,
      measure_unit: selected.uom ?? 'unit',
      quantity_semantics: { scope: 'official_product_summary' },
      official_updated_at: null,
    },
  );
  const warehouseRows = new Map();
  selected.warehouseInventory.forEach((entry, index) => {
    if (!entry.warehouseId) {
      root.issues.push(
        issue(
          'missing_warehouse_inventory_id',
          recordKey,
          { row: index },
          'warning',
        ),
      );
      return;
    }
    if (warehouseRows.has(entry.warehouseId)) {
      root.issues.push(
        issue(
          'duplicate_warehouse_inventory',
          recordKey,
          {
            row: index,
            warehouseId: entry.warehouseId,
            disposition: 'first_occurrence_preserved',
          },
          'warning',
        ),
      );
      return;
    }
    warehouseRows.set(entry.warehouseId, entry);
    addChild(
      root,
      'product',
      `warehouse:${entry.warehouseId}`,
      entry,
      'inventory_balance_observation',
      {
        external_product_id: externalProductId,
        external_sku: externalSku,
        external_warehouse_id: entry.warehouseId,
        on_hand_quantity: entry.onHandQuantity,
        allocated_quantity: entry.allocatedQuantity,
        quarantined_quantity: entry.quarantinedQuantity,
        available_quantity: entry.availableQuantity,
        in_transit_quantity: null,
        measure_unit: selected.uom ?? 'unit',
        quantity_semantics: { scope: 'official_warehouse_breakdown' },
        official_occurred_at: null,
        official_updated_at: null,
      },
    );
  });
  return withAggregatedIssues([root]);
}

function receivedItemColumns(item, extra = {}) {
  return {
    external_product_id: text(item?.productId),
    external_sku: text(item?.sku),
    lot_number: text(item?.lotNumber),
    expiry_date: dateOnlyOrNull(item?.expDate),
    received_quantity: numberOrNull(item?.quantity ?? item?.received),
    accepted_quantity: numberOrNull(item?.passed),
    rejected_quantity: numberOrNull(item?.failed),
    quarantined_quantity: null,
    measure_unit: text(item?.uom) ?? 'unit',
    quantity_semantics: { source: 'official_received_item' },
    official_updated_at: null,
    ...extra,
  };
}

export function normalizeAsn(payload) {
  const record = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
  const externalAsnId = text(record?.asnId ?? record?.asnNumber);
  if (!externalAsnId) {
    return { roots: [], issues: [issue('missing_asn_id', null, {}, 'error')] };
  }
  const selected = sanitizeForStorage({
    asnId: text(record.asnId),
    asnNumber: text(record.asnNumber),
    merchantId: text(record.merchantId),
    poNumber: text(record.poNumber),
    trackingNumber: text(record.trackingNumber),
    status: numberOrNull(record.status),
    statusText: text(record.statusText),
    etaDate: timestampOrNull(record.etaDate),
    estCbm: numberOrNull(record.estCbm),
    estNumberOfPallets: numberOrNull(record.estNumberOfPallets),
    orderDate: timestampOrNull(record.orderDate),
    createdAt: timestampOrNull(record.createdAt),
    asnInformation: asArray(record.asnInformation).map((line) => ({
      productId: text(line?.productId),
      sku: text(line?.sku),
      productName: text(line?.productName),
      expectedQuantity: numberOrNull(line?.expectedQuantity),
      received: numberOrNull(line?.received),
      passed: numberOrNull(line?.passed),
      failed: numberOrNull(line?.failed),
      uom: text(line?.uom),
      warehouseAsnInformation: asArray(line?.warehouseAsnInformation).map((row) => ({
        warehouseId: text(row?.warehouseId),
        received: numberOrNull(row?.received),
        passed: numberOrNull(row?.passed),
        failed: numberOrNull(row?.failed),
      })),
    })),
    grnInformation: asArray(record.grnInformation).map((grn) => ({
      grnNumber: text(grn?.grnNumber),
      closedDate: timestampOrNull(grn?.closedDate),
      receivedItemInfo: asArray(grn?.receivedItemInfo).map((item) => ({
        productId: text(item?.productId),
        sku: text(item?.sku),
        quantity: numberOrNull(item?.quantity),
        passed: numberOrNull(item?.passed),
        failed: numberOrNull(item?.failed),
        lotNumber: text(item?.lotNumber),
        expDate: dateOnlyOrNull(item?.expDate),
        mfgDate: dateOnlyOrNull(item?.mfgDate),
        centralCode: text(item?.centralCode),
        uom: text(item?.uom),
      })),
      warehouseReceivedInfo: asArray(grn?.warehouseReceivedInfo).map((warehouse) => ({
        warehouseId: text(warehouse?.warehouseId),
        receivedItemInfo: asArray(warehouse?.receivedItemInfo).map((item) => ({
          productId: text(item?.productId),
          sku: text(item?.sku),
          quantity: numberOrNull(item?.quantity),
          passed: numberOrNull(item?.passed),
          failed: numberOrNull(item?.failed),
          lotNumber: text(item?.lotNumber),
          expDate: dateOnlyOrNull(item?.expDate),
          mfgDate: dateOnlyOrNull(item?.mfgDate),
          centralCode: text(item?.centralCode),
          uom: text(item?.uom),
        })),
      })),
    })),
  });
  const root = normalizedRoot({
    dataset: 'asn',
    recordKey: externalAsnId,
    payload: selected,
    rootTable: 'inbound_order_observation',
    rootColumns: {
      external_asn_id: externalAsnId,
      external_warehouse_id: null,
      external_purchase_order_id: selected.poNumber,
      native_status: text(record.status),
      native_status_text: selected.statusText,
      official_status_category: null,
      expected_at: selected.etaDate,
      official_created_at: selected.createdAt,
      official_updated_at: null,
    },
  });
  const asnLineKeys = new Map();
  const asnBreakdownKeys = new Map();
  const receiptKeys = new Map();
  asArray(record.asnInformation).forEach((line) => {
    const lineBase =
      text(line?.lineNumber ?? line?.asnLineId) ??
      `${text(line?.productId) ?? 'unknown'}:${text(line?.sku) ?? 'unknown'}`;
    const lineId = occurrenceKey(lineBase, asnLineKeys);
    addChild(
      root,
      'asn',
      `line:${lineId}`,
      line,
      'inbound_line_observation',
      {
        external_asn_id: externalAsnId,
        external_line_id: lineId,
        external_product_id: text(line?.productId),
        external_sku: text(line?.sku),
        expected_quantity: numberOrNull(line?.expectedQuantity),
        received_quantity: numberOrNull(line?.received),
        accepted_quantity: numberOrNull(line?.passed),
        rejected_quantity: numberOrNull(line?.failed),
        quarantined_quantity: null,
        measure_unit: text(line?.uom) ?? 'unit',
        quantity_semantics: { source: 'official_asn_line' },
        official_updated_at: null,
      },
    );
    asArray(line?.warehouseAsnInformation).forEach((row) => {
      const breakdownBase = `${lineId}:${text(row?.warehouseId) ?? 'null'}`;
      const breakdownKey = occurrenceKey(breakdownBase, asnBreakdownKeys);
      addChild(
        root,
        'asn',
        `warehouse:${breakdownKey}`,
        row,
        'inbound_warehouse_observation',
        {
          external_asn_id: externalAsnId,
          external_asn_line_id: lineId,
          breakdown_key: breakdownKey,
          external_warehouse_id: text(row?.warehouseId),
          external_product_id: text(line?.productId),
          external_sku: text(line?.sku),
          expected_quantity: null,
          received_quantity: numberOrNull(row?.received),
          accepted_quantity: numberOrNull(row?.passed),
          rejected_quantity: numberOrNull(row?.failed),
          quarantined_quantity: null,
          measure_unit: text(line?.uom) ?? 'unit',
          quantity_semantics: { scope: 'official_warehouse_breakdown' },
          official_updated_at: null,
        },
      );
    });
  });
  const grnKeys = new Map();
  asArray(record.grnInformation).forEach((grn) => {
    const grnId = occurrenceKey(
      text(grn?.grnNumber) ?? 'grn:missing-number',
      grnKeys,
    );
    asArray(grn?.receivedItemInfo).forEach((item) => {
      const receiptBase = `${grnId}:${text(item?.sku) ?? 'unknown'}:${text(item?.centralCode) ?? 'no-central-code'}`;
      const receiptLineId = occurrenceKey(receiptBase, receiptKeys);
      addChild(
        root,
        'asn',
        `receipt:${receiptLineId}`,
        item,
        'receipt_line_observation',
        receivedItemColumns(item, {
          external_grn_id: grnId,
          external_receipt_line_id: receiptLineId,
          external_asn_id: externalAsnId,
          external_asn_line_id: null,
          external_warehouse_id: null,
        }),
      );
    });
    asArray(grn?.warehouseReceivedInfo).forEach((warehouse) => {
      asArray(warehouse?.receivedItemInfo).forEach((item) => {
        const receiptBase = `${grnId}:${text(warehouse?.warehouseId) ?? 'null'}:${text(item?.sku) ?? 'unknown'}:${text(item?.centralCode) ?? 'no-central-code'}`;
        const receiptLineId = occurrenceKey(receiptBase, receiptKeys);
        addChild(
          root,
          'asn',
          `warehouse-receipt:${receiptLineId}`,
          item,
          'receipt_line_observation',
          receivedItemColumns(item, {
            external_grn_id: grnId,
            external_receipt_line_id: receiptLineId,
            external_asn_id: externalAsnId,
            external_asn_line_id: null,
            external_warehouse_id: text(warehouse?.warehouseId),
          }),
        );
      });
    });
  });
  return withAggregatedIssues([root]);
}

export function normalizeOutboundOrder(payload) {
  const record = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
  const externalOrderId = text(record?.orderId ?? record?.orderNumber);
  if (!externalOrderId) {
    return { roots: [], issues: [issue('missing_order_id', null, {}, 'error')] };
  }
  const selected = sanitizeForStorage({
    orderId: text(record.orderId),
    orderNumber: text(record.orderNumber),
    merchantId: text(record.merchantId),
    marketplace: text(record.marketplace),
    status: numberOrNull(record.status),
    statusText: text(record.statusText),
    isHeld: booleanOrNull(record.isHeld),
    lastMileStatus: text(record.lastMileStatus),
    orderDate: timestampOrNull(record.orderDate),
    deliveryDate: dateOnlyOrNull(record.deliveryDate),
    shipDueDate: timestampOrNull(record.shipDueDate),
    isDoCollection: booleanOrNull(record.isDoCollection),
    isExchange: booleanOrNull(record.isExchange),
    isNextDayDelivery: booleanOrNull(record.isNextDayDelivery),
    isInstantDelivery: booleanOrNull(record.isInstantDelivery),
    isSameDayDelivery: booleanOrNull(record.isSameDayDelivery),
    cashOnDeliveryAmount: numberOrNull(record.cashOnDeliveryAmount),
    weightInGram: numberOrNull(record.weightInGram),
    createdAt: timestampOrNull(record.createdAt),
    orderLineItems: asArray(record.orderLineItems).map((line) => ({
      productId: text(line?.productId),
      sku: text(line?.sku),
      lineNumber: text(line?.lineNumber),
      quantity: numberOrNull(line?.quantity),
      price: numberOrNull(line?.price),
      subTotal: numberOrNull(line?.subTotal),
    })),
    shipmentPackages: asArray(record.shipmentPackages).map((parcel) => ({
      id: text(parcel?.id),
      trackingNumber: text(parcel?.trackingNumber),
      courier: text(parcel?.courier),
      marketplacePackageId: text(parcel?.marketplacePackageId),
      packedDate: timestampOrNull(parcel?.packedDate),
      weightInGram: numberOrNull(parcel?.weightInGram),
      shippedDate: timestampOrNull(parcel?.shippedDate),
      lastMileStatus: text(parcel?.lastMileStatus),
    })),
  });
  const root = normalizedRoot({
    dataset: 'outbound_order',
    recordKey: externalOrderId,
    payload: selected,
    rootTable: 'outbound_order_observation',
    rootColumns: {
      external_order_id: externalOrderId,
      external_warehouse_id: null,
      native_status: text(record.status),
      native_status_text: selected.statusText,
      official_status_category: null,
      placed_at: selected.orderDate,
      shipped_at: null,
      cancelled_at: null,
      official_created_at: selected.createdAt,
      official_updated_at: null,
      marketplace: selected.marketplace,
      order_number: selected.orderNumber,
    },
  });
  const orderLineKeys = new Map();
  asArray(record.orderLineItems).forEach((line) => {
    const lineId = occurrenceKey(
      text(line?.lineNumber) ??
        `${text(line?.productId) ?? 'unknown'}:${text(line?.sku) ?? 'unknown'}`,
      orderLineKeys,
    );
    addChild(
      root,
      'outbound_order',
      `line:${lineId}`,
      line,
      'outbound_line_observation',
      {
        external_order_id: externalOrderId,
        external_line_id: lineId,
        external_product_id: text(line?.productId),
        external_sku: text(line?.sku),
        ordered_quantity: numberOrNull(line?.quantity),
        allocated_quantity: null,
        shipped_quantity: null,
        cancelled_quantity: null,
        measure_unit: 'unit',
        quantity_semantics: { source: 'official_order_line' },
        official_updated_at: null,
      },
    );
  });
  asArray(record.shipmentPackages).forEach((parcel, index) => {
    const packageId = text(parcel?.id);
    if (!packageId) {
      root.issues.push(
        issue('missing_package_id', externalOrderId, { row: index }, 'warning'),
      );
      return;
    }
    addChild(root, 'outbound_order', `package:${packageId}`, parcel, 'shipment_package_observation', {
      external_package_id: packageId,
      external_order_id: externalOrderId,
      external_warehouse_id: null,
      carrier_code: text(parcel?.courier),
      carrier_name: text(parcel?.courier),
      tracking_number: text(parcel?.trackingNumber),
      native_status: text(parcel?.lastMileStatus),
      native_status_text: text(parcel?.lastMileStatus),
      official_status_category: null,
      packed_at: timestampOrNull(parcel?.packedDate),
      shipped_at: timestampOrNull(parcel?.shippedDate),
      delivered_at: null,
      official_updated_at: null,
      marketplace_package_id: text(parcel?.marketplacePackageId),
    });
  });
  return withAggregatedIssues([root]);
}

export function normalizeReturn(payload) {
  const record = payload?.data && !Array.isArray(payload.data) ? payload.data : payload;
  const externalReturnId = text(record?.returnId ?? record?.returnNumber);
  if (!externalReturnId) {
    return { roots: [], issues: [issue('missing_return_id', null, {}, 'error')] };
  }
  const selected = sanitizeForStorage({
    returnId: text(record.returnId),
    returnNumber: text(record.returnNumber),
    merchantId: text(record.merchantId),
    orderNumber: text(record.orderNumber),
    trackingNumber: text(record.trackingNumber),
    status: numberOrNull(record.status),
    statusText: text(record.statusText),
    returnDate: timestampOrNull(record.returnDate),
    createdAt: timestampOrNull(record.createdAt),
    returnInformation: asArray(record.returnInformation).map((line) => ({
      productId: text(line?.productId),
      sku: text(line?.sku),
      productName: text(line?.productName),
      expectedQuantity: numberOrNull(line?.expectedQuantity),
      received: numberOrNull(line?.received),
      passed: numberOrNull(line?.passed),
      failed: numberOrNull(line?.failed),
      uom: text(line?.uom),
      warehouseReturnInformation: asArray(line?.warehouseReturnInformation).map((row) => ({
        warehouseId: text(row?.warehouseId),
        received: numberOrNull(row?.received),
        passed: numberOrNull(row?.passed),
        failed: numberOrNull(row?.failed),
      })),
    })),
    grrInformation: asArray(record.grrInformation).map((grn) => ({
      grrNumber: text(grn?.grrNumber),
      closedDate: timestampOrNull(grn?.closedDate),
      receivedItemInfo: asArray(grn?.receivedItemInfo).map((item) => ({
        productId: text(item?.productId),
        sku: text(item?.sku),
        quantity: numberOrNull(item?.quantity),
        passed: numberOrNull(item?.passed),
        failed: numberOrNull(item?.failed),
        lotNumber: text(item?.lotNumber),
        expDate: dateOnlyOrNull(item?.expDate),
        mfgDate: dateOnlyOrNull(item?.mfgDate),
        centralCode: text(item?.centralCode),
        uom: text(item?.uom),
      })),
      warehouseReceivedInfo: asArray(grn?.warehouseReceivedInfo).map((warehouse) => ({
        warehouseId: text(warehouse?.warehouseId),
        receivedItemInfo: asArray(warehouse?.receivedItemInfo).map((item) => ({
          productId: text(item?.productId),
          sku: text(item?.sku),
          quantity: numberOrNull(item?.quantity),
          passed: numberOrNull(item?.passed),
          failed: numberOrNull(item?.failed),
          lotNumber: text(item?.lotNumber),
          expDate: dateOnlyOrNull(item?.expDate),
          mfgDate: dateOnlyOrNull(item?.mfgDate),
          centralCode: text(item?.centralCode),
          uom: text(item?.uom),
        })),
      })),
    })),
  });
  const root = normalizedRoot({
    dataset: 'return_order',
    recordKey: externalReturnId,
    payload: selected,
    rootTable: 'return_order_observation',
    rootColumns: {
      external_return_id: externalReturnId,
      external_original_order_id: selected.orderNumber,
      external_warehouse_id: null,
      return_type: null,
      native_status: text(record.status),
      native_status_text: selected.statusText,
      official_status_category: null,
      requested_at: selected.returnDate,
      received_at: null,
      closed_at: null,
      official_created_at: selected.createdAt,
      official_updated_at: null,
    },
  });
  const returnLineKeys = new Map();
  const returnBreakdownKeys = new Map();
  const returnReceiptKeys = new Map();
  asArray(record.returnInformation).forEach((line) => {
    const lineId = occurrenceKey(
      `${text(line?.productId) ?? 'unknown'}:${text(line?.sku) ?? 'unknown'}`,
      returnLineKeys,
    );
    addChild(root, 'return_order', `line:${lineId}`, line, 'return_line_observation', {
      external_return_id: externalReturnId,
      external_return_line_id: lineId,
      external_order_line_id: null,
      external_product_id: text(line?.productId),
      external_sku: text(line?.sku),
      requested_quantity: numberOrNull(line?.expectedQuantity),
      received_quantity: numberOrNull(line?.received),
      accepted_quantity: numberOrNull(line?.passed),
      rejected_quantity: numberOrNull(line?.failed),
      quarantined_quantity: null,
      measure_unit: text(line?.uom) ?? 'unit',
      quantity_semantics: { source: 'official_return_line' },
      official_updated_at: null,
    });
    asArray(line?.warehouseReturnInformation).forEach((row) => {
      const baseKey = `${lineId}:${text(row?.warehouseId) ?? 'null'}`;
      const key = occurrenceKey(baseKey, returnBreakdownKeys);
      addChild(root, 'return_order', `warehouse:${key}`, row, 'return_warehouse_observation', {
        external_return_id: externalReturnId,
        external_return_line_id: lineId,
        breakdown_key: key,
        external_warehouse_id: text(row?.warehouseId),
        external_product_id: text(line?.productId),
        external_sku: text(line?.sku),
        expected_quantity: null,
        received_quantity: numberOrNull(row?.received),
        accepted_quantity: numberOrNull(row?.passed),
        rejected_quantity: numberOrNull(row?.failed),
        quarantined_quantity: null,
        measure_unit: text(line?.uom) ?? 'unit',
        quantity_semantics: { scope: 'official_warehouse_breakdown' },
        official_updated_at: null,
      });
    });
  });
  const grrKeys = new Map();
  asArray(record.grrInformation).forEach((grn) => {
    const grrId = occurrenceKey(
      text(grn?.grrNumber) ?? 'grr:missing-number',
      grrKeys,
    );
    asArray(grn?.receivedItemInfo).forEach((item) => {
      const baseKey = `${grrId}:${text(item?.sku) ?? 'unknown'}:${text(item?.centralCode) ?? 'no-central-code'}`;
      const key = occurrenceKey(baseKey, returnReceiptKeys);
      addChild(root, 'return_order', `receipt:${key}`, item, 'return_receipt_line_observation', receivedItemColumns(item, {
        external_grr_id: grrId,
        external_receipt_line_id: key,
        external_return_id: externalReturnId,
        external_return_line_id: null,
        external_warehouse_id: null,
      }));
    });
    asArray(grn?.warehouseReceivedInfo).forEach((warehouse) => {
      asArray(warehouse?.receivedItemInfo).forEach((item) => {
        const baseKey = `${grrId}:${text(warehouse?.warehouseId) ?? 'null'}:${text(item?.sku) ?? 'unknown'}:${text(item?.centralCode) ?? 'no-central-code'}`;
        const key = occurrenceKey(baseKey, returnReceiptKeys);
        addChild(root, 'return_order', `warehouse-receipt:${key}`, item, 'return_receipt_line_observation', receivedItemColumns(item, {
          external_grr_id: grrId,
          external_receipt_line_id: key,
          external_return_id: externalReturnId,
          external_return_line_id: null,
          external_warehouse_id: text(warehouse?.warehouseId),
        }));
      });
    });
  });
  return withAggregatedIssues([root]);
}

export function normalizeDataset(dataset, payload) {
  switch (dataset) {
    case 'merchant':
      return normalizeMerchant(payload);
    case 'warehouse':
      return normalizeWarehouse(payload);
    case 'product':
      return normalizeProduct(payload);
    case 'asn':
      return normalizeAsn(payload);
    case 'outbound_order':
      return normalizeOutboundOrder(payload);
    case 'return_order':
      return normalizeReturn(payload);
    default:
      throw new Error(`Unsupported Boostware dataset: ${dataset}`);
  }
}

export function normalizedCanonical(value) {
  return canonicalJson(sanitizeForStorage(value));
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
