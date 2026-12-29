import crypto from 'node:crypto';
import { stableStringify } from './transform.mjs';

const MAX_DEPTH = 10;
const MAX_ARRAY_ITEMS = 100;
const FORBIDDEN_KEY = new RegExp(
  [
    '(?:^|_)(?:title|description|text|url|uri|image|images|hash_tags)',
    '(?:^|_)(?:nick_name|user_name|username|open_id|creator_id|creator)',
    '(?:^|_)(?:reference_images|how_to_solve|smart_texts|seo_words)',
    '(?:^|_)(?:query_words|tags|reward_info|contact|email|phone|address|buyer)',
    'token|secret|password|authorization|cookie|signature',
  ].join('|'),
  'i',
);
const SAFE_SCALAR_STRING =
  /^(?:[A-Za-z0-9][A-Za-z0-9_.:+/ -]{0,159}|-?\d+(?:\.\d+)?)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PRODUCT_METRIC_SECTIONS = new Set([
  'affiliate_live_performance',
  'affiliate_video_performance',
  'others_performance',
  'search_performance',
  'seller_live_performance',
  'seller_product_card_performance',
  'seller_video_performance',
  'shop_tab_performance',
  'total_performance',
]);

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function safeString(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replaceAll(/\s+/g, ' ').trim();
  if (
    normalized.length === 0
    || normalized.length > 160
    || !SAFE_SCALAR_STRING.test(normalized)
    || /https?:|www\.|@|bearer\s/i.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

export function sanitizeCommerceValue(value, depth = 0) {
  if (depth > MAX_DEPTH || value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Number.isSafeInteger(value) || !Number.isInteger(value)
      ? value
      : String(value);
  }
  if (typeof value === 'string') return safeString(value);
  if (Array.isArray(value)) {
    const result = [];
    for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
      const sanitized = sanitizeCommerceValue(item, depth + 1);
      if (sanitized !== undefined) result.push(sanitized);
    }
    return result;
  }
  if (!isPlainObject(value)) return undefined;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key)) continue;
    if (FORBIDDEN_KEY.test(key)) continue;
    const sanitized = sanitizeCommerceValue(child, depth + 1);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

function safeAmount(value) {
  if (!isPlainObject(value)) return undefined;
  const amount = safeString(value.amount);
  const currency = safeString(value.currency)?.toUpperCase();
  if (!amount || !currency || !/^[A-Z]{3}$/.test(currency)) return undefined;
  return { amount, currency };
}

function safePublicLabel(value, maxLength = 240) {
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

function safeMarketBucket(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return /^(?:<\s?\d+(?:\.\d+)?|\d+(?:\.\d+)?[kKmM]?\+?)$/.test(
    normalized,
  )
    ? normalized
    : undefined;
}

function safeCurrencyDisplay(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return /^(?:[A-Z]{3}|[$€£¥₹₱₩฿]|S\$|Rp|RM)$/.test(normalized)
    ? normalized
    : undefined;
}

function safeCouponMoney(value) {
  if (!isPlainObject(value)) return undefined;
  const amount = safeString(value.amount);
  const currencyDisplay = safeCurrencyDisplay(value.currency);
  if (!amount || !currencyDisplay) return undefined;
  return { amount, currency_display: currencyDisplay };
}

function safeIntegerOrNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) {
    return value;
  }
  return undefined;
}

function sanitizeProductInfo(value) {
  if (!isPlainObject(value)) return {};
  const result = {};
  const gmvRange = safeString(value.gmv_range);
  const listingStatus = safeString(value.listing_status);
  if (gmvRange) result.gmv_range = gmvRange;
  if (listingStatus) result.listing_status = listingStatus;
  return result;
}

export function transformProductPerformanceRow(row) {
  if (!isPlainObject(row) || typeof row.id !== 'string') return null;
  const metrics = {};
  for (const [key, value] of Object.entries(row)) {
    if (!PRODUCT_METRIC_SECTIONS.has(key)) continue;
    const sanitized = sanitizeCommerceValue(value);
    if (sanitized !== undefined) metrics[key] = sanitized;
  }
  const lifecycle = sanitizeCommerceValue(row.lifecycle);
  return {
    entity_id: row.id,
    related_id: '',
    metrics,
    context: {
      product_info: sanitizeProductInfo(row.product_info),
      ...(lifecycle && typeof lifecycle === 'object'
        ? { lifecycle }
        : {}),
    },
  };
}

export function transformSkuPerformanceRow(row) {
  if (!isPlainObject(row)) return null;
  const skuId = typeof row.sku_id === 'string' ? row.sku_id : null;
  if (!skuId) return null;
  const productId = typeof row.product_id_string === 'string'
    ? row.product_id_string
    : '';
  const metrics = {};
  for (const key of ['gmv', 'gross_sales', 'sku_orders', 'units_sold']) {
    const value = key.endsWith('gmv') || key === 'gross_sales'
      ? safeAmount(row[key])
      : sanitizeCommerceValue(row[key]);
    if (value !== undefined) metrics[key] = value;
  }
  return {
    entity_id: skuId,
    related_id: productId,
    metrics,
    context: {
      listing_status: safeString(row.listing_status) ?? null,
      stock_status: safeString(row.stock_status) ?? null,
    },
  };
}

export function transformVideoPerformanceRow(row, accountType = 'ALL') {
  if (!isPlainObject(row) || typeof row.id !== 'string') return null;
  const metrics = {};
  const moneyKeys = new Set(['attributed_gmv', 'gmv', 'gpm', 'indirect_gmv']);
  const metricKeys = [
    'advertisable',
    'attributed_gmv',
    'avg_customers',
    'click_through_rate',
    'comments',
    'ctor',
    'duration',
    'gmv',
    'gpm',
    'indirect_gmv',
    'items_sold',
    'likes',
    'new_followers',
    'product_clicks',
    'product_impressions',
    'review_type',
    'shares',
    'sku_orders',
    'v_to_l_clicks',
    'v_to_l_rate',
    'video_finish_rate',
    'views',
  ];
  for (const key of metricKeys) {
    const value = moneyKeys.has(key)
      ? safeAmount(row[key])
      : sanitizeCommerceValue(row[key]);
    if (value !== undefined) metrics[key] = value;
  }
  const context = {
    author_type: safeString(row.creator?.author_type) ?? null,
    duration_seconds: Number.isSafeInteger(row.duration) ? row.duration : null,
    product_ids: Array.isArray(row.products)
      ? row.products
        .map((item) => item?.id)
        .filter((id) => typeof id === 'string' && /^\d+$/.test(id))
        .slice(0, 100)
      : [],
    review_type: safeString(row.review_type) ?? null,
    video_post_time: safeString(row.video_post_time) ?? null,
  };
  return {
    entity_id: row.id,
    related_id: '',
    scope: `account_type:${accountType}`,
    metrics,
    context,
  };
}

export function transformVideoOverviewIntervals(performance) {
  const intervals = Array.isArray(performance?.intervals)
    ? performance.intervals
    : [];
  return intervals
    .filter((row) => isPlainObject(row))
    .map((row) => {
      const start = DATE.test(String(row.start_date)) ? row.start_date : null;
      const end = DATE.test(String(row.end_date)) ? row.end_date : null;
      const metrics = {};
      for (const [key, value] of Object.entries(row)) {
        if (key === 'start_date' || key === 'end_date' || key === 'today') {
          continue;
        }
        const sanitized = sanitizeCommerceValue(value);
        if (sanitized !== undefined) metrics[key] = sanitized;
      }
      return {
        entity_id: start && end ? `${start}:${end}` : 'unknown',
        related_id: '',
        window_start: start,
        window_end: end,
        metrics,
        context: { today: typeof row.today === 'boolean' ? row.today : null },
      };
    });
}

export function transformDiagnosisProduct(row) {
  if (!isPlainObject(row) || typeof row.id !== 'string') return null;
  const currentTier = safeString(row.listing_quality?.current_tier) ?? null;
  const remaining = Number.isSafeInteger(
    row.listing_quality?.remaining_recommendations,
  )
    ? row.listing_quality.remaining_recommendations
    : null;
  const diagnoses = Array.isArray(row.diagnoses) ? row.diagnoses : [];
  const rows = [];
  for (const diagnosis of diagnoses) {
    if (!isPlainObject(diagnosis)) continue;
    const field = safeString(diagnosis.field) ?? null;
    const results = Array.isArray(diagnosis.diagnosis_results)
      ? diagnosis.diagnosis_results
      : [];
    const suggestion = isPlainObject(diagnosis.suggestion)
      ? diagnosis.suggestion
      : {};
    const suggestionCounts = {
      seo_words: Array.isArray(suggestion.seo_words)
        ? suggestion.seo_words.length
        : 0,
      smart_texts: Array.isArray(suggestion.smart_texts)
        ? suggestion.smart_texts.length
        : 0,
      images: Array.isArray(suggestion.images)
        ? suggestion.images.length
        : 0,
    };
    if (results.length === 0) {
      rows.push({
        product_id: row.id,
        field,
        issue_code: null,
        quality_tier: null,
        current_tier: currentTier,
        remaining_recommendations: remaining,
        suggestion_counts: suggestionCounts,
      });
      continue;
    }
    for (const result of results) {
      rows.push({
        product_id: row.id,
        field,
        issue_code: safeString(result?.code) ?? null,
        quality_tier: safeString(result?.quality_tier) ?? null,
        current_tier: currentTier,
        remaining_recommendations: remaining,
        suggestion_counts: suggestionCounts,
      });
    }
  }
  if (rows.length === 0) {
    rows.push({
      product_id: row.id,
      field: null,
      issue_code: null,
      quality_tier: null,
      current_tier: currentTier,
      remaining_recommendations: remaining,
      suggestion_counts: { seo_words: 0, smart_texts: 0, images: 0 },
    });
  }
  return rows;
}

export function transformPrerequisite(checkResult) {
  if (!isPlainObject(checkResult) || typeof checkResult.check_item !== 'string') {
    return null;
  }
  const reasons = Array.isArray(checkResult.fail_reasons)
    ? checkResult.fail_reasons
      .filter((value) => typeof value === 'string')
      .map((value) => value.replaceAll(/\s+/g, ' ').trim())
    : [];
  return {
    entity_id: checkResult.check_item,
    related_id: '',
    metrics: {},
    context: {
      is_failed: checkResult.is_failed === true,
      reason_count: reasons.length,
      reason_sha256: crypto
        .createHash('sha256')
        .update(stableStringify(reasons))
        .digest('hex'),
    },
  };
}

export function transformOpportunity(row) {
  if (!isPlainObject(row) || typeof row.id !== 'string') return null;
  const context = {
    title: safePublicLabel(row.title, 240) ?? null,
    category_id_level_1: safeString(row.category_id_level_1) ?? null,
    category_id_level_2: safeString(row.category_id_level_2) ?? null,
    category_id_level_3: safeString(row.category_id_level_3) ?? null,
    category_name_level_1:
      safePublicLabel(row.category_name_level_1, 160) ?? null,
    category_name_level_2:
      safePublicLabel(row.category_name_level_2, 160) ?? null,
    category_name_level_3:
      safePublicLabel(row.category_name_level_3, 160) ?? null,
    opportunity_type: safeString(row.opportunity_type) ?? null,
    is_collected: typeof row.is_collected === 'boolean'
      ? row.is_collected
      : null,
    brand_name: safePublicLabel(row.brand_name, 160) ?? null,
    tag_codes: Array.isArray(row.tag_codes)
      ? row.tag_codes
        .map((value) => safeString(value))
        .filter(Boolean)
        .slice(0, 50)
      : [],
    external_product_id: safeString(row.external_product_id) ?? null,
    reference_source: safeString(row.reference_source) ?? null,
    create_time: Number.isFinite(Number(row.create_time))
      ? Number(row.create_time)
      : null,
    expire_time: Number.isFinite(Number(row.expire_time))
      ? Number(row.expire_time)
      : null,
  };
  const metrics = {};
  for (const key of [
    'est_market_sales_volume',
    'est_market_gmv',
    'search_volume',
    'competitor_product_count',
    'video_view_pv',
  ]) {
    const value = [
      'est_market_sales_volume',
      'est_market_gmv',
      'competitor_product_count',
      'video_view_pv',
    ].includes(key)
      ? safeMarketBucket(row[key])
      : safeString(row[key]);
    if (value) metrics[key] = value;
  }
  return { entity_id: row.id, related_id: '', metrics, context };
}

export function transformCoupon(row) {
  if (!isPlainObject(row) || typeof row.id !== 'string') return null;
  const metrics = {};
  for (const [key, fields] of [
    ['claim_duration', ['start_time', 'end_time']],
    [
      'redemption_duration',
      ['type', 'start_time', 'end_time', 'relative_time'],
    ],
    ['usage_limits', [
      'redemption_limit',
      'single_buyer_claim_limit',
      'total_claim_limit',
    ]],
  ]) {
    if (!isPlainObject(row[key])) continue;
    const selected = {};
    for (const field of fields) {
      const value = key === 'redemption_duration' && field === 'type'
        ? safeString(row[key][field])
        : safeIntegerOrNumber(row[key][field]);
      if (value !== undefined) selected[field] = value;
    }
    if (Object.keys(selected).length) metrics[key] = selected;
  }

  if (isPlainObject(row.discount)) {
    const discount = {};
    const type = safeString(row.discount.type);
    const percentage = safeString(row.discount.percentage);
    const reductionAmount = safeCouponMoney(row.discount.reduction_amount);
    const maxDiscount = safeCouponMoney(row.discount.max_discount);
    if (type) discount.type = type;
    if (percentage) discount.percentage = percentage;
    if (reductionAmount) discount.reduction_amount = reductionAmount;
    if (maxDiscount) discount.max_discount = maxDiscount;
    if (Object.keys(discount).length) metrics.discount = discount;
  }

  if (isPlainObject(row.threshold)) {
    const threshold = {};
    const type = safeString(row.threshold.type);
    const minSpend = safeCouponMoney(row.threshold.min_spend);
    if (type) threshold.type = type;
    if (minSpend) threshold.min_spend = minSpend;
    if (Object.keys(threshold).length) metrics.threshold = threshold;
  }

  for (const key of ['create_time', 'update_time']) {
    const value = safeIntegerOrNumber(row[key]);
    if (value !== undefined) metrics[key] = value;
  }

  return {
    entity_id: row.id,
    related_id: '',
    metrics,
    context: {
      status: safeString(row.status) ?? null,
      creation_source: safeString(row.creation_source) ?? null,
      display_type: safeString(row.display_type) ?? null,
      product_scope: safeString(row.product_scope) ?? null,
      target_buyer_segment: safeString(row.target_buyer_segment) ?? null,
    },
  };
}

export function flattenMetrics(metrics, prefix = '') {
  const rows = [];
  if (metrics === null || metrics === undefined) return rows;
  if (Array.isArray(metrics)) {
    metrics.forEach((value, index) => {
      const key = `${prefix}[${index}]`;
      if (isPlainObject(value) || Array.isArray(value)) {
        rows.push(...flattenMetrics(value, key));
      } else {
        const scalar = scalarRow(key, value);
        if (scalar) rows.push(scalar);
      }
    });
    return rows;
  }
  if (isPlainObject(metrics)) {
    for (const [key, value] of Object.entries(metrics)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(value) || Array.isArray(value)) {
        rows.push(...flattenMetrics(value, path));
      } else {
        const scalar = scalarRow(path, value);
        if (scalar) rows.push(scalar);
      }
    }
    return rows;
  }
  const scalar = scalarRow(prefix || 'value', metrics);
  if (scalar) rows.push(scalar);
  return rows;
}

function scalarRow(metricPath, value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') {
    return { metric_path: metricPath, metric_value: String(value), value_kind: 'boolean' };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return { metric_path: metricPath, metric_value: String(value), value_kind: 'number' };
  }
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (!normalized || normalized.length > 1000) return null;
    return {
      metric_path: metricPath,
      metric_value: normalized,
      value_kind: /^-?\d+(?:\.\d+)?$/.test(normalized) ? 'number' : 'string',
    };
  }
  return null;
}

export function dateInTimeZone(instant = new Date(), timeZone = 'Asia/Singapore') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

export function shiftDate(date, days) {
  if (!DATE.test(date) || !Number.isSafeInteger(days)) {
    throw new Error('Invalid date window input');
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) throw new Error('Invalid date');
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function commerceDateWindow({
  now = new Date(),
  days = 30,
  timeZone = 'Asia/Singapore',
} = {}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 60) {
    throw new Error('Commerce window days must be between 1 and 60');
  }
  const endDate = dateInTimeZone(now, timeZone);
  return {
    startDate: shiftDate(endDate, -days),
    endDate,
  };
}

export function recordHashFor(value) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(value))
    .digest('hex');
}
