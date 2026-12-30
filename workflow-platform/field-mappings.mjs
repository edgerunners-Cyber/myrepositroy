import {
  assertNoCredentialFields,
  sha256Json,
} from './catalog.mjs';

export const FIELD_MAPPING_VERSION = 'workflow-field-mappings.v1';

const LISTING_FIELDS = Object.freeze({
  product_name: ['product_name', '商品名称', '产品名称', '商品名', '品名'],
  images: ['images', 'image_refs', '图片', '主图'],
  sku_price_lines: ['sku_price_lines', 'SKU与价格', 'sku与价格'],
  stock_lines: ['stock_lines', '库存'],
  presale_at: ['presale_at', '预售到货时间', '预售'],
  brand_id: ['brand_id', '品牌ID', '品牌'],
  currency: ['currency', '币种', '货币'],
  video_url: ['video_url', '视频链接'],
  warehouse_id: ['warehouse_id', '仓库ID', '仓库'],
  product_id: ['product_id', '商品ID', 'pid'],
  remark: ['remark', '备注', '说明'],
});

const TAP_FIELDS = Object.freeze({
  product_id: ['product_id', 'pid', '商品ID'],
  seller_sku: ['seller_sku', 'sku'],
  creator_commission_rate: ['creator_commission_rate', 'rate', '佣金率'],
  campaign_id: ['campaign_id', 'Campaign ID'],
});

const CONTROL_FIELDS = Object.freeze({
  workflow_code: ['workflow_code', 'Workflow'],
  request_state: ['request_state', 'Request State', '流程状态'],
  action: ['action', 'Action', '操作'],
  shop_code: ['shop_code', 'Shop Code', '店铺编码'],
  approved_by: ['approved_by', 'Approved By', '审批人'],
  plan_sha256: ['plan_sha256', 'Plan Hash', '计划哈希'],
  error_code: ['error_code', 'Error Code', '错误码'],
});

const OUTPUT_ONLY_FIELDS = new Set([
  'Record ID',
  'Approval Link',
  'Tap',
  'Updated At',
  'Result',
].map((name) => name.toLowerCase()));

const STATE_PENDING = new Set(['待执行', 'pending', 'pending_execution']);
const SENSITIVE_KEY =
  /(?:password|passwd|cookie|authorization|access[\s_-]?token|refresh[\s_-]?token|app[\s_-]?secret|customer[\s_-]?secret|credential|api[\s_-]?key|buyer[\s_-]?name|buyer[\s_-]?email|buyer[\s_-]?phone|customer[\s_-]?name|shipping[\s_-]?address|e[\s_-]?mail|phone|mobile|bank[\s_-]?account|iban|身份证|手机号|邮箱|买家|收货地址|银行账号)/i;
const SIGNED_QUERY =
  /[?&](?:x-amz-signature|x-amz-credential|signature|sig|token|access_token|expires|x-expires)=/i;
const EMAIL_VALUE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_VALUE = /(?<!\d)1[3-9]\d{9}(?!\d)/u;
const IDENTIFIER_KEY =
  /^(?:product_id|seller_sku|campaign_id|brand_id|warehouse_id|shop_code|sku)$/i;

function normalizeName(value) {
  return String(value ?? '').trim();
}

function assertNoSensitiveContent(
  value,
  location = 'intake',
  { identifierValue = false } = {},
) {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertNoSensitiveContent(child, `${location}[${index}]`, {
        identifierValue,
      });
    });
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        throw new Error(`Workflow sensitive field forbidden: ${location}`);
      }
      assertNoSensitiveContent(child, `${location}.${key}`, {
        identifierValue: IDENTIFIER_KEY.test(key),
      });
    }
    return;
  }
  if (typeof value !== 'string') return;
  if (
    SIGNED_QUERY.test(value)
    || (!identifierValue && (EMAIL_VALUE.test(value) || PHONE_VALUE.test(value)))
  ) {
    throw new Error(`Workflow sensitive value forbidden: ${location}`);
  }
}

function aliasMap() {
  const map = new Map();
  for (const [canonical, aliases] of Object.entries({
    ...CONTROL_FIELDS,
    ...LISTING_FIELDS,
    ...TAP_FIELDS,
  })) {
    for (const alias of aliases) {
      map.set(normalizeName(alias).toLowerCase(), canonical);
    }
  }
  return map;
}

const ALIASES = aliasMap();

function text(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof item.text === 'string') {
        return item.text;
      }
      return '';
    }).join('').trim();
  }
  return '';
}

function canonicalImages(value) {
  if (!Array.isArray(value)) return { images: [], issues: ['image_refs_not_array'] };
  const images = [];
  const issues = [];
  value.forEach((item, index) => {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(item.sha256)
      || typeof item.object_key !== 'string'
      || !item.object_key
      || item.object_key.length > 300
    ) {
      issues.push(`image_object_reference_missing:${index}`);
      return;
    }
    images.push({
      sha256: item.sha256,
      object_key: item.object_key,
      use_case: ['MAIN_IMAGE', 'ATTRIBUTE_IMAGE'].includes(item.use_case)
        ? item.use_case
        : 'MAIN_IMAGE',
      order: Number.isSafeInteger(item.order) ? item.order : index,
    });
  });
  return { images, issues };
}

function normalizeRecord(raw, workflowCode, {
  allowOutputColumns = true,
  requireListingDraftFields = true,
} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Workflow intake record must be an object');
  }
  const fields = {};
  const issues = [];
  const unknown = [];
  for (const [name, value] of Object.entries(raw)) {
    if (
      allowOutputColumns
      && OUTPUT_ONLY_FIELDS.has(normalizeName(name).toLowerCase())
    ) {
      continue;
    }
    const canonical = ALIASES.get(normalizeName(name).toLowerCase());
    assertNoCredentialFields({ [name]: value }, 'intake');
    if (SENSITIVE_KEY.test(name)) {
      throw new Error('Workflow sensitive field forbidden: intake');
    }
    assertNoSensitiveContent(value, `intake.${name}`, {
      identifierValue: Boolean(
        canonical && IDENTIFIER_KEY.test(canonical),
      ),
    });
    if (!canonical) {
      unknown.push(name);
      continue;
    }
    if (Object.hasOwn(fields, canonical)) {
      issues.push(`duplicate_mapping:${canonical}`);
      continue;
    }
    fields[canonical] = value;
  }
  if (unknown.length > 0) {
    issues.push(...unknown.map((name) => `unknown_field:${name}`));
  }

  const payload = {
    product_name: text(fields.product_name) || null,
    sku_price_lines: text(fields.sku_price_lines),
    stock_lines: text(fields.stock_lines),
    presale_at: text(fields.presale_at) || null,
    brand_id: text(fields.brand_id) || null,
    currency: text(fields.currency) || null,
    video_url: text(fields.video_url) || null,
    warehouse_id: text(fields.warehouse_id) || null,
    product_id: text(fields.product_id) || null,
    remark: text(fields.remark),
  };
  if (workflowCode === 'auto_listing') {
    if (requireListingDraftFields) {
      if (!payload.product_name) issues.push('product_name_missing');
      if (!payload.sku_price_lines) issues.push('sku_price_missing');
      const imageResult = canonicalImages(fields.images);
      payload.images = imageResult.images;
      issues.push(...imageResult.issues);
      if (
        payload.images.length === 0
        && !issues.includes('image_refs_not_array')
      ) {
        issues.push('images_missing');
      }
    } else if (fields.images === undefined) {
      payload.images = [];
    } else {
      const imageResult = canonicalImages(fields.images);
      payload.images = imageResult.images;
      issues.push(...imageResult.issues);
    }
  } else if (workflowCode === 'tap_link_export') {
    payload.product_id = text(fields.product_id);
    payload.seller_sku = text(fields.seller_sku) || null;
    const rate = Number(fields.creator_commission_rate);
    payload.creator_commission_rate = Number.isInteger(rate) ? rate : null;
    payload.campaign_id = text(fields.campaign_id) || null;
    delete payload.product_name;
    delete payload.images;
    delete payload.sku_price_lines;
    delete payload.stock_lines;
    delete payload.presale_at;
    delete payload.brand_id;
    delete payload.currency;
    delete payload.video_url;
    delete payload.warehouse_id;
    delete payload.remark;
    if (!payload.product_id) issues.push('product_id_missing');
    if (!Number.isInteger(payload.creator_commission_rate)
        || payload.creator_commission_rate < 100
        || payload.creator_commission_rate > 10000) {
      issues.push('creator_commission_rate_invalid');
    }
  } else {
    throw new Error(`Workflow field mapping unsupported: ${workflowCode}`);
  }
  return {
    fields,
    payload,
    issues,
    mappingVersion: FIELD_MAPPING_VERSION,
  };
}

export function mapListingPayload(raw, options = {}) {
  return normalizeRecord(raw, 'auto_listing', options);
}

export function mapTapPayload(raw) {
  return normalizeRecord(raw, 'tap_link_export');
}

export function mapControlFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const [name, value] of Object.entries(raw)) {
    const canonical = ALIASES.get(normalizeName(name).toLowerCase());
    if (Object.hasOwn(CONTROL_FIELDS, canonical)) {
      result[canonical] = value;
    }
  }
  return {
    workflowCode: text(result.workflow_code),
    requestState: text(result.request_state),
    action: text(result.action),
    shopCode: text(result.shop_code) || null,
    approvedBy: text(result.approved_by) || null,
    planSha256: text(result.plan_sha256) || null,
    errorCode: text(result.error_code) || null,
  };
}

export function isPendingRequestState(value) {
  return STATE_PENDING.has(text(value).toLowerCase());
}

export function canonicalPayloadSha256(payload) {
  return sha256Json(payload);
}
