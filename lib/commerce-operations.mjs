import crypto from 'node:crypto';

import { stableStringify } from './transform.mjs';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:+/ -]{0,159}$/;
const SAFE_DECIMAL = /^-?\d+(?:\.\d+)?$/;
const FORBIDDEN_KEYS = new Set([
  'access_token',
  'address',
  'buyer',
  'cookie',
  'document_details',
  'email',
  'icon_url',
  'main_images',
  'password',
  'phone',
  'promo_code',
  'sample_image_url',
  'secret',
  'signature',
  'token',
  'tracking_number',
  'url',
  'uri',
]);

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function safeId(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return SAFE_ID.test(normalized) ? normalized : undefined;
}

function safeCode(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return SAFE_CODE.test(normalized) ? normalized : undefined;
}

function safeLabel(value, maxLength = 300) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replaceAll(/\s+/g, ' ').trim();
  if (
    normalized.length === 0
    || normalized.length > maxLength
    || /https?:|www\.|@|bearer\s/i.test(normalized)
    || /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function safeDecimal(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return SAFE_DECIMAL.test(normalized) ? normalized : undefined;
}

function safeScalar(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    return DATE.test(value) ? value : safeLabel(value);
  }
  return undefined;
}

export function sanitizePublicTree(value, depth = 0) {
  if (value === null || value === undefined || depth > 8) return undefined;
  const scalar = safeScalar(value);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(value)) {
    return value
      .slice(0, 500)
      .map((item) => sanitizePublicTree(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (!isPlainObject(value)) return undefined;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (
      !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key)
      || FORBIDDEN_KEYS.has(key)
    ) {
      continue;
    }
    const sanitized = sanitizePublicTree(child, depth + 1);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

const PRICE_FIELDS = [
  'total',
  'payment',
  'sku_list_price',
  'sku_sale_price',
  'subtotal',
  'subtotal_deduction_seller',
  'subtotal_deduction_platform',
  'subtotal_tax_amount',
  'voucher_deduction_platform',
  'voucher_deduction_seller',
  'shipping_list_price',
  'shipping_sale_price',
  'shipping_fee_deduction_seller',
  'shipping_fee_deduction_platform',
  'shipping_fee_deduction_platform_voucher',
  'tax_amount',
  'tax_rate',
  'net_price_amount',
  'cod_fee',
  'cod_fee_amount',
  'cod_fee_net_amount',
  'sku_gift_original_price',
  'sku_gift_net_price',
  'distance_shipping_fee',
  'distance_fee',
];

function projectPriceFields(source) {
  if (!isPlainObject(source)) return {};
  const result = {};
  for (const field of PRICE_FIELDS) {
    const value = safeDecimal(source[field]);
    if (value !== undefined) result[field] = value;
  }
  return result;
}

function transformPromotion(row) {
  if (!isPlainObject(row)) return null;
  const activityId = safeId(row.activity_id);
  const discountAmount = safeDecimal(row.discount_amount);
  const discountType = safeCode(row.discount_type);
  if (!activityId && !discountAmount && !discountType) return null;
  return {
    ...(activityId ? { activity_id: activityId } : {}),
    ...(discountAmount ? { discount_amount: discountAmount } : {}),
    ...(discountType ? { discount_type: discountType } : {}),
  };
}

export function transformOrderPriceDetail(orderId, data) {
  const safeOrderId = safeId(orderId);
  if (!safeOrderId || !isPlainObject(data)) return null;
  const payload = projectPriceFields(data);
  const currency = safeCode(data.currency);
  if (currency) payload.currency = currency;
  if (!currency && Object.keys(payload).length === 0) return null;
  if (Array.isArray(data.line_items)) {
    payload.line_items = data.line_items
      .slice(0, 500)
      .map((row) => {
        if (!isPlainObject(row)) return null;
        const id = safeId(row.id);
        if (!id) return null;
        const lineCurrency = safeCode(row.currency);
        return {
          id,
          ...(lineCurrency ? { currency: lineCurrency } : {}),
          ...projectPriceFields(row),
          ...(Array.isArray(row.seller_funded_product_promotions)
            ? {
              seller_funded_product_promotions:
                row.seller_funded_product_promotions
                  .slice(0, 100)
                  .map(transformPromotion)
                  .filter(Boolean),
            }
            : {}),
        };
      })
      .filter(Boolean);
  }
  return {
    dataset: 'order_price_detail',
    entity_id: safeOrderId,
    scope: 'order',
    payload,
  };
}

function transformLimit(value) {
  if (!isPlainObject(value)) return null;
  const safe = sanitizePublicTree(value);
  return safe && Object.keys(safe).length ? safe : null;
}

export function transformWarehouseDeliveryOptions(
  warehouseId,
  scope,
  data,
) {
  const safeWarehouseId = safeId(warehouseId);
  const safeScope = safeCode(scope)?.toUpperCase();
  if (
    !safeWarehouseId
    || !['WAREHOUSE', 'PRODUCT'].includes(safeScope)
    || !isPlainObject(data)
  ) {
    return null;
  }
  const options = Array.isArray(data.delivery_options)
    ? data.delivery_options
      .slice(0, 500)
      .map((row) => {
        if (!isPlainObject(row)) return null;
        const id = safeId(row.id);
        if (!id) return null;
        const result = { id };
        for (const field of ['name', 'description']) {
          const value = safeLabel(row[field]);
          if (value) result[field] = value;
        }
        for (const field of ['type', 'platform']) {
          const value = safeCode(row[field]);
          if (value) result[field] = value;
        }
        if (Array.isArray(row.platform)) {
          result.platform = row.platform
            .map(safeCode)
            .filter(Boolean)
            .slice(0, 50);
        }
        const dimension = transformLimit(row.dimension_limit);
        const weight = transformLimit(row.weight_limit);
        if (dimension) result.dimension_limit = dimension;
        if (weight) result.weight_limit = weight;
        return result;
      })
      .filter(Boolean)
    : [];
  return {
    dataset: 'warehouse_delivery_options',
    entity_id: safeWarehouseId,
    scope: safeScope,
    payload: { delivery_options: options },
  };
}

export function transformShippingTemplates(data) {
  if (!isPlainObject(data)) return null;
  const templates = Array.isArray(data.templates)
    ? data.templates
      .slice(0, 500)
      .map((row) => {
        if (!isPlainObject(row)) return null;
        const result = sanitizePublicTree(row);
        return result && Object.keys(result).length ? result : null;
      })
      .filter(Boolean)
    : [];
  return {
    dataset: 'shipping_templates',
    entity_id: 'shop',
    scope: 'shop',
    payload: {
      templates,
      template_count: templates.length,
      ...(isPlainObject(data.weight)
        ? { weight: sanitizePublicTree(data.weight) }
        : {}),
      ...(isPlainObject(data.dimension)
        ? { dimension: sanitizePublicTree(data.dimension) }
        : {}),
    },
  };
}

export function transformCombinablePackage(row) {
  if (!isPlainObject(row)) return null;
  const id = safeId(row.id);
  if (!id) return null;
  return {
    dataset: 'combinable_packages',
    entity_id: id,
    scope: 'all',
    payload: {
      id,
      order_ids: Array.isArray(row.order_ids)
        ? row.order_ids.map(safeId).filter(Boolean).slice(0, 200)
        : [],
    },
  };
}

export function transformCombinablePackageSummary({
  totalCount,
  returnedCount,
  pageCount,
}) {
  return {
    dataset: 'combinable_packages',
    entity_id: '__collection__',
    scope: 'all',
    payload: {
      total_count: Number.isSafeInteger(totalCount) ? totalCount : null,
      returned_count: returnedCount,
      page_count: pageCount,
    },
  };
}

function transformCondition(row) {
  if (!isPlainObject(row)) return null;
  const result = {};
  for (const field of [
    'condition_type',
    'attribute_id',
    'attribute_value_id',
    'cascade_type',
  ]) {
    const value = safeCode(row[field]);
    if (value) result[field] = value;
  }
  return Object.keys(result).length ? result : null;
}

function transformAttribute(row) {
  if (!isPlainObject(row)) return null;
  const id = safeId(row.id);
  if (!id) return null;
  const result = { id };
  for (const field of ['name', 'value_data_format']) {
    const value = safeLabel(row[field]);
    if (value) result[field] = value;
  }
  const type = safeCode(row.type);
  if (type) result.type = type;
  const required = typeof row.is_required === 'boolean'
    ? row.is_required
    : row.is_requried;
  if (typeof required === 'boolean') result.is_required = required;
  for (const field of ['is_customizable', 'is_multiple_selection']) {
    if (typeof row[field] === 'boolean') result[field] = row[field];
  }
  if (Array.isArray(row.values)) {
    result.values = row.values
      .slice(0, 1000)
      .map((value) => {
        const valueId = safeId(value?.id);
        if (!valueId) return null;
        const name = safeLabel(value?.name);
        return { id: valueId, ...(name ? { name } : {}) };
      })
      .filter(Boolean);
  }
  if (Array.isArray(row.requirement_conditions)) {
    result.requirement_conditions = row.requirement_conditions
      .slice(0, 100)
      .map(transformCondition)
      .filter(Boolean);
  }
  if (Array.isArray(row.metric_standards)) {
    result.metric_standards = row.metric_standards
      .slice(0, 100)
      .map((row) => sanitizePublicTree(row))
      .filter(Boolean);
  }
  return result;
}

export function transformCategoryAttributes(categoryId, data) {
  const safeCategoryId = safeId(categoryId);
  if (!safeCategoryId || !isPlainObject(data)) return null;
  const attributes = Array.isArray(data.attributes)
    ? data.attributes
      .slice(0, 1000)
      .map(transformAttribute)
      .filter(Boolean)
    : [];
  return {
    dataset: 'category_attributes',
    entity_id: safeCategoryId,
    scope: 'v2',
    payload: {
      category_id: safeCategoryId,
      category_version: 'v2',
      attribute_count: attributes.length,
      attributes,
    },
  };
}

function transformCertification(row) {
  if (!isPlainObject(row)) return null;
  const id = safeId(row.id);
  if (!id) return null;
  const result = { id };
  const name = safeLabel(row.name);
  if (name) result.name = name;
  if (typeof row.is_required === 'boolean') {
    result.is_required = row.is_required;
  }
  if (Array.isArray(row.requirement_conditions)) {
    result.requirement_conditions = row.requirement_conditions
      .slice(0, 100)
      .map(transformCondition)
      .filter(Boolean);
  }
  if (isPlainObject(row.expiration_date)) {
    result.expiration_date = sanitizePublicTree(row.expiration_date);
  }
  return result;
}

export function transformCategoryRules(categoryId, data) {
  const safeCategoryId = safeId(categoryId);
  if (!safeCategoryId || !isPlainObject(data)) return null;
  const payload = {
    category_id: safeCategoryId,
    category_version: 'v2',
  };
  if (Array.isArray(data.product_certifications)) {
    payload.product_certifications = data.product_certifications
      .slice(0, 500)
      .map(transformCertification)
      .filter(Boolean);
  }
  for (const field of [
    'allowed_special_product_types',
    'cod',
    'epr',
    'fees',
    'manufacturer',
    'package_dimension',
    'responsible_person',
    'seller_sku',
    'size_chart',
    'vehicle_fitments',
  ]) {
    const value = sanitizePublicTree(data[field]);
    if (value !== undefined) payload[field] = value;
  }
  return {
    dataset: 'category_rules',
    entity_id: safeCategoryId,
    scope: 'v2',
    payload,
  };
}

export function commerceRecordHash(value) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(value))
    .digest('hex');
}
