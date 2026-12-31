import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { canonicalJson } from '../workflow-platform/catalog.mjs';
import { platformRoot } from '../lib/runtime.mjs';
import {
  PRODUCT_OPTIMIZATION_TOOL_NAME,
  validateOptimizationDescription,
  validateOptimizationTitle,
} from '../workflow-platform/product-link-optimization.mjs';

const TIKTOK_BASE_URL = 'https://open-api.tiktokglobalshop.com';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const STORE_CODE = /^[A-Z0-9]{8,32}$/;
const PRODUCT_ID = /^\d{1,30}$/;
const SKU_ID = /^\d{1,30}$/;
const SELLER_SKU = /^[A-Za-z0-9_-]{1,50}$/;
const CURRENCY = /^[A-Z]{3}$/;
const WAREHOUSE_ID = /^\d{1,30}$/;
const AMOUNT = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/;
const HEADER_NAME = /^[a-z0-9-]{2,80}$/i;
const FORBIDDEN_QUERY = /^(?:access_?token|refresh_?token|app_?secret|customer_?secret|secret|password|cookie|credential)$/i;
const ALLOWED_AUTH_HEADERS = new Set([
  'authorization',
  'x-tts-access-token',
]);

export const WORKFLOW_TIKTOK_TOOL_NAMES = Object.freeze([
  'tiktok.product.image.upload',
  'tiktok.product.create',
  'tiktok.product.partial_edit',
  'tiktok.product.price.update',
  'tiktok.product.inventory.update',
  'tiktok.product.activate',
  'tiktok.product.deactivate',
  'tiktok.product.delete',
  PRODUCT_OPTIMIZATION_TOOL_NAME,
]);

const TOOL_NAMES = new Set(WORKFLOW_TIKTOK_TOOL_NAMES);

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedStoreCode(value) {
  if (typeof value !== 'string' || !STORE_CODE.test(value)) {
    throw new Error('WORKFLOW_TOOL_STORE_CODE_INVALID');
  }
  return value;
}

function checkedProductId(value) {
  if (typeof value !== 'string' || !PRODUCT_ID.test(value)) {
    throw new Error('WORKFLOW_TOOL_PRODUCT_ID_INVALID');
  }
  return value;
}

function checkedSkuId(value) {
  if (typeof value !== 'string' || !SKU_ID.test(value)) {
    throw new Error('WORKFLOW_TOOL_SKU_ID_INVALID');
  }
  return value;
}

function checkedSellerSku(value) {
  if (typeof value !== 'string' || !SELLER_SKU.test(value)) {
    throw new Error('WORKFLOW_TOOL_SELLER_SKU_INVALID');
  }
  return value;
}

function checkedCurrency(value) {
  if (typeof value !== 'string' || !CURRENCY.test(value)) {
    throw new Error('WORKFLOW_TOOL_CURRENCY_INVALID');
  }
  return value;
}

function checkedAmount(value) {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : value;
  if (typeof text !== 'string' || !AMOUNT.test(text)) {
    throw new Error('WORKFLOW_TOOL_AMOUNT_INVALID');
  }
  return text;
}

function checkedWarehouseId(value) {
  if (typeof value !== 'string' || !WAREHOUSE_ID.test(value)) {
    throw new Error('WORKFLOW_TOOL_WAREHOUSE_ID_INVALID');
  }
  return value;
}

function onlyKeys(value, allowed, label) {
  if (!plainObject(value)) throw new Error(`${label} must be an object`);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} field forbidden: ${key}`);
    }
  }
  return value;
}

function validateImageRefs(value, { required = false } = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    if (required) throw new Error('WORKFLOW_TOOL_IMAGES_INVALID');
    return value;
  }
  if (value.length > 20) throw new Error('WORKFLOW_TOOL_IMAGES_INVALID');
  for (const image of value) {
    onlyKeys(image, ['uri'], 'workflow image');
    if (typeof image.uri !== 'string' || !image.uri || image.uri.length > 1000) {
      throw new Error('WORKFLOW_TOOL_IMAGE_URI_INVALID');
    }
  }
  return value;
}

function validateCreateSku(sku) {
  onlyKeys(sku, [
    'id',
    'seller_sku',
    'price',
    'inventory',
    'sales_attributes',
    'pre_sale',
  ], 'workflow create sku');
  if (sku.id !== '') throw new Error('WORKFLOW_TOOL_CREATE_SKU_ID_INVALID');
  checkedSellerSku(sku.seller_sku);
  onlyKeys(sku.price, ['sale_price', 'currency', 'tax_exclusive_price'], 'sku price');
  checkedAmount(sku.price.sale_price);
  checkedCurrency(sku.price.currency);
  checkedAmount(sku.price.tax_exclusive_price);
  if (!Array.isArray(sku.inventory) || sku.inventory.length !== 1) {
    throw new Error('WORKFLOW_TOOL_INVENTORY_INVALID');
  }
  onlyKeys(sku.inventory[0], ['quantity', 'warehouse_id'], 'sku inventory');
  if (
    !Number.isSafeInteger(sku.inventory[0].quantity)
    || sku.inventory[0].quantity < 0
  ) {
    throw new Error('WORKFLOW_TOOL_QUANTITY_INVALID');
  }
  checkedWarehouseId(sku.inventory[0].warehouse_id);
  if (!Array.isArray(sku.sales_attributes)) {
    throw new Error('WORKFLOW_TOOL_SALES_ATTRIBUTES_INVALID');
  }
  if (sku.pre_sale !== undefined) {
    onlyKeys(
      sku.pre_sale,
      ['type', 'fulfillment_type'],
      'sku pre_sale',
    );
    if (sku.pre_sale.type !== 'PRE_ORDER') {
      throw new Error('WORKFLOW_TOOL_PRE_SALE_TYPE_INVALID');
    }
    onlyKeys(
      sku.pre_sale.fulfillment_type,
      ['handling_duration_days', 'release_date'],
      'sku pre_sale fulfillment',
    );
    const fields = Object.keys(sku.pre_sale.fulfillment_type);
    if (fields.length !== 1) {
      throw new Error('WORKFLOW_TOOL_PRE_SALE_FULFILLMENT_INVALID');
    }
    if (
      fields[0] === 'handling_duration_days'
      && (
        !Number.isSafeInteger(
          sku.pre_sale.fulfillment_type.handling_duration_days,
        )
        || sku.pre_sale.fulfillment_type.handling_duration_days < 1
        || sku.pre_sale.fulfillment_type.handling_duration_days > 365
      )
    ) {
      throw new Error('WORKFLOW_TOOL_PRE_SALE_DURATION_INVALID');
    }
    if (
      fields[0] === 'release_date'
      && (
        !Number.isSafeInteger(sku.pre_sale.fulfillment_type.release_date)
        || sku.pre_sale.fulfillment_type.release_date < 1
      )
    ) {
      throw new Error('WORKFLOW_TOOL_PRE_SALE_RELEASE_INVALID');
    }
  }
}

function validatePartialSku(sku) {
  onlyKeys(sku, [
    'id',
    'seller_sku',
    'price',
    'inventory',
    'sales_attributes',
  ], 'workflow partial sku');
  checkedSkuId(sku.id);
  checkedSellerSku(sku.seller_sku);
  if (!plainObject(sku.price) || !Array.isArray(sku.inventory)) {
    throw new Error('WORKFLOW_TOOL_PARTIAL_SKU_INVALID');
  }
}

function validateCreateBody(body) {
  onlyKeys(body, [
    'save_mode',
    'title',
    'description',
    'category_id',
    'brand_id',
    'main_images',
    'skus',
    'category_version',
    'package_weight',
    'package_dimensions',
    'product_attributes',
  ], 'create plan body');
  if (body.save_mode !== 'AS_DRAFT') {
    throw new Error('WORKFLOW_TOOL_CREATE_MUST_BE_DRAFT');
  }
  if (typeof body.title !== 'string' || !body.title || body.title.length > 255) {
    throw new Error('WORKFLOW_TOOL_TITLE_INVALID');
  }
  validateImageRefs(body.main_images, { required: true });
  if (!Array.isArray(body.skus) || body.skus.length < 1 || body.skus.length > 100) {
    throw new Error('WORKFLOW_TOOL_SKUS_INVALID');
  }
  body.skus.forEach(validateCreateSku);
  const preSaleTypes = new Set(
    body.skus
      .map((sku) => sku.pre_sale?.type)
      .filter(Boolean),
  );
  if (preSaleTypes.size > 1) {
    throw new Error('WORKFLOW_TOOL_PRE_SALE_TYPE_CONFLICT');
  }
  return body;
}

function validatePartialBody(body) {
  onlyKeys(body, [
    'save_mode',
    'title',
    'description',
    'main_images',
    'skus',
    'product_attributes',
    'package_weight',
    'package_dimensions',
    'pre_sale',
  ], 'partial plan body');
  if (body.save_mode !== 'AS_DRAFT') {
    throw new Error('WORKFLOW_TOOL_PARTIAL_MUST_BE_DRAFT');
  }
  const keys = Object.keys(body).filter((key) => key !== 'save_mode');
  if (keys.length === 0) throw new Error('WORKFLOW_TOOL_PARTIAL_EMPTY');
  if (body.main_images !== undefined) validateImageRefs(body.main_images);
  if (body.skus !== undefined) {
    if (!Array.isArray(body.skus) || body.skus.length < 1) {
      throw new Error('WORKFLOW_TOOL_SKUS_INVALID');
    }
    body.skus.forEach(validatePartialSku);
  }
  return body;
}

function validatePriceBody(body) {
  onlyKeys(body, ['skus'], 'price plan body');
  if (!Array.isArray(body.skus) || body.skus.length < 1) {
    throw new Error('WORKFLOW_TOOL_PRICE_SKUS_INVALID');
  }
  const ids = new Set();
  for (const sku of body.skus) {
    onlyKeys(sku, ['id', 'price'], 'price sku');
    const id = checkedSkuId(sku.id);
    if (ids.has(id)) throw new Error('WORKFLOW_TOOL_DUPLICATE_SKU');
    ids.add(id);
    onlyKeys(sku.price, ['amount', 'currency'], 'price');
    checkedAmount(sku.price.amount);
    checkedCurrency(sku.price.currency);
  }
  return body;
}

function validateInventoryBody(body) {
  onlyKeys(body, ['skus'], 'inventory plan body');
  if (!Array.isArray(body.skus) || body.skus.length < 1) {
    throw new Error('WORKFLOW_TOOL_INVENTORY_SKUS_INVALID');
  }
  const ids = new Set();
  for (const sku of body.skus) {
    onlyKeys(sku, ['id', 'inventory'], 'inventory sku');
    const id = checkedSkuId(sku.id);
    if (ids.has(id)) throw new Error('WORKFLOW_TOOL_DUPLICATE_SKU');
    ids.add(id);
    if (!Array.isArray(sku.inventory) || sku.inventory.length !== 1) {
      throw new Error('WORKFLOW_TOOL_INVENTORY_INVALID');
    }
    onlyKeys(
      sku.inventory[0],
      ['warehouse_id', 'quantity'],
      'inventory entry',
    );
    checkedWarehouseId(sku.inventory[0].warehouse_id);
    if (
      !Number.isSafeInteger(sku.inventory[0].quantity)
      || sku.inventory[0].quantity < 0
    ) {
      throw new Error('WORKFLOW_TOOL_QUANTITY_INVALID');
    }
  }
  return body;
}

function validateListingOptimizationBody(body) {
  onlyKeys(
    body,
    ['save_mode', 'title', 'description', 'search_terms'],
    'listing optimization body',
  );
  if (body.save_mode !== 'LISTING') {
    throw new Error('WORKFLOW_OPTIMIZATION_MUST_USE_LISTING');
  }
  const fields = ['title', 'description', 'search_terms']
    .filter((field) => body[field] !== undefined);
  if (fields.length === 0) {
    throw new Error('WORKFLOW_OPTIMIZATION_EMPTY');
  }
  if (body.title !== undefined) {
    const checked = validateOptimizationTitle(body.title, 'SG');
    if (!checked.ok) throw new Error('WORKFLOW_OPTIMIZATION_TITLE_INVALID');
  }
  if (body.description !== undefined) {
    const checked = validateOptimizationDescription(body.description);
    if (!checked.ok) {
      throw new Error('WORKFLOW_OPTIMIZATION_DESCRIPTION_INVALID');
    }
  }
  if (body.search_terms !== undefined) {
    if (
      !Array.isArray(body.search_terms)
      || body.search_terms.length < 1
      || body.search_terms.length > 15
    ) {
      throw new Error('WORKFLOW_OPTIMIZATION_SEARCH_TERMS_INVALID');
    }
    let length = 0;
    const seen = new Set();
    for (const term of body.search_terms) {
      if (
        typeof term !== 'string'
        || !term
        || term.length > 100
        || /[\r\n\u0000-\u001f\u007f]/u.test(term)
      ) {
        throw new Error('WORKFLOW_OPTIMIZATION_SEARCH_TERMS_INVALID');
      }
      const key = term.toLowerCase();
      if (seen.has(key)) {
        throw new Error('WORKFLOW_OPTIMIZATION_SEARCH_TERMS_DUPLICATE');
      }
      seen.add(key);
      length += term.length;
    }
    if (length > 250) {
      throw new Error('WORKFLOW_OPTIMIZATION_SEARCH_TERMS_TOO_LONG');
    }
  }
  return body;
}

const IMAGE_USE_CASES = new Set([
  'MAIN_IMAGE',
  'ATTRIBUTE_IMAGE',
  'DESCRIPTION_IMAGE',
  'CERTIFICATION_IMAGE',
  'SIZE_CHART_IMAGE',
  'CUSTOMIZATION_IMAGE',
]);
const IMAGE_MEDIA_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.bmp': 'image/bmp',
});

function safeArtifactRelativePath(value) {
  if (
    typeof value !== 'string'
    || value.length < 3
    || value.length > 300
    || value.includes('\\')
    || path.posix.isAbsolute(value)
  ) {
    throw new Error('WORKFLOW_TOOL_IMAGE_PATH_INVALID');
  }
  const segments = value.split('/');
  if (
    segments.length < 2
    || segments.some((segment) => (
      !segment
      || segment === '.'
      || segment === '..'
      || !/^[A-Za-z0-9._-]{1,180}$/.test(segment)
    ))
  ) {
    throw new Error('WORKFLOW_TOOL_IMAGE_PATH_INVALID');
  }
  return segments;
}

function validateImageUpload(value) {
  onlyKeys(
    value,
    ['relativePath', 'sha256', 'bytes', 'fileName', 'useCase'],
    'image upload plan',
  );
  const segments = safeArtifactRelativePath(value.relativePath);
  if (
    typeof value.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(value.sha256)
    || !Number.isSafeInteger(value.bytes)
    || value.bytes < 1
    || value.bytes > MAX_IMAGE_BYTES
    || typeof value.fileName !== 'string'
    || value.fileName !== segments.at(-1)
    || !IMAGE_USE_CASES.has(value.useCase)
  ) {
    throw new Error('WORKFLOW_TOOL_IMAGE_PLAN_INVALID');
  }
  const extension = path.extname(value.fileName).toLowerCase();
  if (!Object.hasOwn(IMAGE_MEDIA_TYPES, extension)) {
    throw new Error('WORKFLOW_TOOL_IMAGE_TYPE_INVALID');
  }
  return {
    relativePath: value.relativePath,
    sha256: value.sha256,
    bytes: value.bytes,
    fileName: value.fileName,
    useCase: value.useCase,
    mediaType: IMAGE_MEDIA_TYPES[extension],
  };
}

function checkedPlan(toolName, plan) {
  if (!TOOL_NAMES.has(toolName)) {
    throw new Error(`WORKFLOW_TOOL_NOT_REGISTERED:${toolName}`);
  }
  const storeCode = checkedStoreCode(plan?.storeCode);
  if (toolName === 'tiktok.product.image.upload') {
    onlyKeys(plan, ['storeCode', 'imageUpload'], 'image upload plan');
    return {
      storeCode,
      method: 'POST',
      path: '/product/202309/images/upload',
      body: null,
      transport: 'multipart',
      imageUpload: validateImageUpload(plan.imageUpload),
      omitShopCipher: true,
    };
  }
  if (toolName === 'tiktok.product.create') {
    onlyKeys(plan, ['storeCode', 'body'], 'create plan');
    return {
      storeCode,
      method: 'POST',
      path: '/product/202309/products',
      body: validateCreateBody(plan.body),
    };
  }
  const productId = checkedProductId(plan.productId);
  if (toolName === 'tiktok.product.partial_edit') {
    onlyKeys(plan, ['storeCode', 'productId', 'body'], 'partial plan');
    return {
      storeCode,
      method: 'POST',
      path: `/product/202509/products/${productId}/partial_edit`,
      body: validatePartialBody(plan.body),
      productId,
    };
  }
  if (toolName === 'tiktok.product.price.update') {
    onlyKeys(plan, ['storeCode', 'productId', 'body'], 'price plan');
    return {
      storeCode,
      method: 'POST',
      path: `/product/202309/products/${productId}/prices/update`,
      body: validatePriceBody(plan.body),
      productId,
    };
  }
  if (toolName === 'tiktok.product.inventory.update') {
    onlyKeys(
      plan,
      ['storeCode', 'productId', 'body'],
      'inventory plan',
    );
    return {
      storeCode,
      method: 'POST',
      path: `/product/202309/products/${productId}/inventory/update`,
      body: validateInventoryBody(plan.body),
      productId,
    };
  }
  if (toolName === PRODUCT_OPTIMIZATION_TOOL_NAME) {
    onlyKeys(
      plan,
      ['storeCode', 'productId', 'body'],
      'listing optimization plan',
    );
    return {
      storeCode,
      method: 'POST',
      path: `/product/202509/products/${productId}/partial_edit`,
      body: validateListingOptimizationBody(plan.body),
      productId,
    };
  }
  if (toolName === 'tiktok.product.delete') {
    onlyKeys(plan, ['storeCode', 'productId'], 'delete plan');
    return {
      storeCode,
      method: 'DELETE',
      path: '/product/202309/products',
      body: { product_ids: [productId] },
      productId,
    };
  }
  onlyKeys(plan, ['storeCode', 'productId'], 'status plan');
  return {
    storeCode,
    method: 'POST',
    path: toolName === 'tiktok.product.activate'
      ? '/product/202309/products/activate'
      : '/product/202309/products/deactivate',
    body: { product_ids: [productId] },
    productId,
  };
}

export function validateWorkflowToolPlan(toolName, plan) {
  const checked = checkedPlan(toolName, plan);
  return {
    storeCode: checked.storeCode,
    method: checked.method,
    path: checked.path,
    ...(checked.transport === 'multipart'
      ? { multipart: checked.imageUpload }
      : { body: checked.body }),
    ...(checked.productId ? { productId: checked.productId } : {}),
  };
}

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function integerOrNull(value) {
  if (Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

async function boundedResponse(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    throw Object.assign(new Error('Response body too large'), {
      code: 'WORKFLOW_RESPONSE_TOO_LARGE',
    });
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw Object.assign(new Error('Response body too large'), {
        code: 'WORKFLOW_RESPONSE_TOO_LARGE',
      });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
}

function validateAuthorization(result) {
  if (!plainObject(result) || !plainObject(result.query) || !plainObject(result.headers)) {
    throw new Error('WORKFLOW_TOOL_AUTHORIZATION_INVALID');
  }
  const query = {};
  for (const [key, value] of Object.entries(result.query)) {
    if (
      !/^[a-z][a-z0-9_]{1,63}$/i.test(key)
      || FORBIDDEN_QUERY.test(key)
      || !['string', 'number'].includes(typeof value)
    ) {
      throw new Error('WORKFLOW_TOOL_AUTHORIZATION_INVALID');
    }
    query[key] = String(value);
  }
  const headers = {};
  for (const [key, value] of Object.entries(result.headers)) {
    if (
      !HEADER_NAME.test(key)
      || !ALLOWED_AUTH_HEADERS.has(key.toLowerCase())
      || typeof value !== 'string'
      || value.length > 2000
      || /[\r\n\u0000]/u.test(value)
    ) {
      throw new Error('WORKFLOW_TOOL_AUTHORIZATION_INVALID');
    }
    headers[key] = value;
  }
  if (
    result.credentialVersion !== undefined
    && (
      !Number.isSafeInteger(result.credentialVersion)
      || result.credentialVersion < 1
    )
  ) {
    throw new Error('WORKFLOW_TOOL_AUTHORIZATION_INVALID');
  }
  return {
    query,
    headers,
    credentialVersion: result.credentialVersion ?? null,
  };
}

function responseResult(response, bytes, accepted, rejectedCode) {
  const payload = parseJson(bytes);
  const apiCode = integerOrNull(payload?.code);
  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    return {
      kind: 'unknown',
      httpStatus: response.status,
      apiCode,
      responseBytes: bytes,
      errorCode: `HTTP_${response.status}_OUTCOME_UNCERTAIN`,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      kind: 'rejected',
      httpStatus: response.status,
      apiCode,
      responseBytes: bytes,
      errorCode: rejectedCode,
    };
  }
  if (
    payload?.code === 0
    && Array.isArray(payload?.data?.errors)
    && payload.data.errors.length > 0
  ) {
    return {
      kind: 'rejected',
      httpStatus: response.status,
      apiCode,
      responseBytes: bytes,
      errorCode: rejectedCode,
    };
  }
  if (!payload || !accepted(payload)) {
    return {
      kind: 'unknown',
      httpStatus: response.status,
      apiCode,
      responseBytes: bytes,
      errorCode: 'SUCCESS_RESPONSE_INVALID',
    };
  }
  return {
    kind: 'accepted',
    httpStatus: response.status,
    apiCode,
    responseBytes: bytes,
    errorCode: null,
  };
}

function mutationAccepted(payload) {
  return payload.code === 0
    && (!Array.isArray(payload?.data?.errors)
      || payload.data.errors.length === 0);
}

async function verifiedImageArtifact(artifactRoot, upload) {
  const root = await fs.realpath(artifactRoot);
  const target = path.resolve(root, ...upload.relativePath.split('/'));
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new Error('WORKFLOW_TOOL_IMAGE_PATH_INVALID');
  }
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== upload.bytes) {
    throw new Error('WORKFLOW_TOOL_IMAGE_ARTIFACT_INVALID');
  }
  const resolvedTarget = await fs.realpath(target);
  if (!resolvedTarget.startsWith(`${root}${path.sep}`)) {
    throw new Error('WORKFLOW_TOOL_IMAGE_PATH_INVALID');
  }
  const bytes = await fs.readFile(resolvedTarget);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== upload.bytes || sha256 !== upload.sha256) {
    throw new Error('WORKFLOW_TOOL_IMAGE_ARTIFACT_CHANGED');
  }
  return bytes;
}

export class WorkflowOfficialToolSender {
  constructor({
    authorizeRequest,
    fetchImpl = fetch,
    tiktokBaseUrl = TIKTOK_BASE_URL,
    artifactRoot = path.join(platformRoot, 'workflow-runs'),
  } = {}) {
    if (typeof authorizeRequest !== 'function') {
      throw new Error('Workflow tool sender requires control-plane authorization');
    }
    const base = new URL(tiktokBaseUrl);
    if (base.protocol !== 'https:') {
      throw new Error('Workflow tool base URL must use HTTPS');
    }
    this.authorizeRequest = authorizeRequest;
    this.fetchImpl = fetchImpl;
    this.tiktokBaseUrl = base.origin;
    this.artifactRoot = path.resolve(artifactRoot);
  }

  async send({ toolName, plan }) {
    let checked;
    try {
      checked = checkedPlan(toolName, plan);
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'WORKFLOW_TOOL_PLAN_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    const multipart = checked.transport === 'multipart';
    let imageBytes = null;
    if (multipart) {
      try {
        imageBytes = await verifiedImageArtifact(
          this.artifactRoot,
          checked.imageUpload,
        );
      } catch (error) {
        return {
          kind: 'rejected',
          errorCode: safeCode(
            error?.message,
            'WORKFLOW_TOOL_IMAGE_ARTIFACT_INVALID',
          ),
          httpStatus: null,
          apiCode: null,
          responseBytes: null,
        };
      }
    }
    const serializedBody = multipart ? '' : JSON.stringify(checked.body);
    const requestPayload = () => {
      if (!multipart) return serializedBody;
      const form = new FormData();
      form.append('use_case', checked.imageUpload.useCase);
      form.append(
        'data',
        new Blob([imageBytes], { type: checked.imageUpload.mediaType }),
        checked.imageUpload.fileName,
      );
      return form;
    };
    const authorize = async (rejectedCredentialVersion = null) => (
      validateAuthorization(await this.authorizeRequest({
        storeCode: checked.storeCode,
        method: checked.method,
        path: checked.path,
        body: serializedBody,
        rejectedCredentialVersion,
        omitShopCipher: checked.omitShopCipher === true,
      }))
    );
    let authorization;
    try {
      authorization = await authorize();
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'WORKFLOW_TOOL_AUTHORIZATION_FAILED',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (
        multipart
        && Object.hasOwn(authorization.query, 'shop_cipher')
      ) {
        return {
          kind: 'rejected',
          errorCode: 'WORKFLOW_TOOL_MULTIPART_SCOPE_INVALID',
          httpStatus: null,
          apiCode: null,
          responseBytes: null,
        };
      }
      const url = new URL(checked.path, this.tiktokBaseUrl);
      for (const [key, value] of Object.entries(authorization.query)) {
        url.searchParams.set(key, value);
      }
      let response;
      let bytes;
      try {
        response = await this.fetchImpl(url, {
          method: checked.method,
          headers: {
            Accept: 'application/json',
            ...(!multipart
              ? { 'Content-Type': 'application/json; charset=utf-8' }
              : {}),
            ...authorization.headers,
          },
          body: requestPayload(),
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        bytes = await boundedResponse(response);
      } catch (error) {
        return {
          kind: 'unknown',
          errorCode: safeCode(
            error?.code ?? error?.name,
            'WORKFLOW_TOOL_TRANSPORT_UNKNOWN',
          ),
          httpStatus: response?.status ?? null,
          apiCode: null,
          responseBytes: null,
        };
      }
      if (response.status === 401 && attempt === 0) {
        try {
          authorization = await authorize(authorization.credentialVersion);
        } catch {
          return {
            kind: 'rejected',
            errorCode: 'WORKFLOW_TOOL_AUTHORIZATION_FAILED',
            httpStatus: 401,
            apiCode: integerOrNull(parseJson(bytes)?.code),
            responseBytes: bytes,
          };
        }
        continue;
      }
      return responseResult(
        response,
        bytes,
        toolName === 'tiktok.product.image.upload'
          ? (payload) => (
            payload.code === 0
            && typeof payload?.data?.uri === 'string'
            && payload.data.uri.length > 0
            && payload.data.uri.length <= 1000
          )
          : toolName === 'tiktok.product.create'
            ? (payload) => (
              payload.code === 0
              && PRODUCT_ID.test(String(payload?.data?.product_id ?? ''))
            )
            : mutationAccepted,
        'TIKTOK_WORKFLOW_WRITE_REJECTED',
      );
    }
    return {
      kind: 'rejected',
      errorCode: 'TIKTOK_WORKFLOW_WRITE_REJECTED',
      httpStatus: 401,
      apiCode: null,
      responseBytes: null,
    };
  }
}

function normalizedAmount(value) {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : value;
  if (typeof text !== 'string' || !AMOUNT.test(text)) return null;
  return text.replace(/(?:\.0+)?$/u, '');
}

function productRecord(payload) {
  const product = payload?.data?.product ?? payload?.data;
  return plainObject(product) && PRODUCT_ID.test(String(product.id ?? product.product_id ?? ''))
    ? product
    : null;
}

function actualSkuMap(product) {
  if (!Array.isArray(product?.skus)) return null;
  const map = new Map();
  for (const sku of product.skus) {
    if (!plainObject(sku)) return null;
    const key = String(sku.id ?? sku.sku_id ?? '');
    if (!key || map.has(key)) return null;
    map.set(key, sku);
  }
  return map;
}

function skuPriceMatches(actual, expected) {
  const price = plainObject(actual?.price) ? actual.price : {};
  const actualAmount = normalizedAmount(
    price.amount ?? price.sale_price ?? actual?.price?.price?.amount,
  );
  const expectedAmount = normalizedAmount(expected.amount ?? expected.sale_price);
  return actualAmount === expectedAmount
    && String(price.currency ?? '') === String(expected.currency ?? '');
}

function inventoryMatches(actual, expected) {
  if (!Array.isArray(actual?.inventory) || !Array.isArray(expected.inventory)) {
    return false;
  }
  return expected.inventory.every((wanted) => actual.inventory.some((entry) => (
    String(entry?.warehouse_id ?? '') === String(wanted.warehouse_id)
    && Number(entry?.quantity) === Number(wanted.quantity)
  )));
}

function createReadbackMatches(body, product) {
  if (String(product.status ?? '').toUpperCase() !== 'DRAFT') return false;
  if (product.title !== undefined && product.title !== body.title) return false;
  if (Array.isArray(product.main_images)) {
    const actual = product.main_images.map((item) => item?.uri);
    const expected = body.main_images.map((item) => item.uri);
    if (canonicalJson(actual) !== canonicalJson(expected)) return false;
  }
  if (!Array.isArray(product.skus)) return false;
  const actualBySku = new Map(
    product.skus.map((sku) => [String(sku.seller_sku ?? ''), sku]),
  );
  return body.skus.every((expected) => {
    const actual = actualBySku.get(expected.seller_sku);
    return actual
      && inventoryMatches(actual, expected)
      && skuPriceMatches(actual, expected.price);
  });
}

function partialReadbackMatches(body, product) {
  if (String(product.status ?? '').toUpperCase() !== 'DRAFT') return false;
  for (const [key, expected] of Object.entries(body)) {
    if (key === 'save_mode') continue;
    if (key === 'skus') {
      const actual = actualSkuMap(product);
      if (!actual) return false;
      for (const sku of expected) {
        const found = actual.get(sku.id);
        if (
          !found
          || found.seller_sku !== sku.seller_sku
          || (Array.isArray(sku.inventory)
            && !inventoryMatches(found, sku))
        ) {
          return false;
        }
      }
      continue;
    }
    if (canonicalJson(product[key]) !== canonicalJson(expected)) return false;
  }
  return true;
}

function priceReadbackMatches(body, product) {
  const actual = actualSkuMap(product);
  return Boolean(actual) && body.skus.every((sku) => {
    const found = actual.get(sku.id);
    return found && skuPriceMatches(found, sku.price);
  });
}

function inventoryReadbackMatches(body, product) {
  const actual = actualSkuMap(product);
  return Boolean(actual) && body.skus.every((sku) => {
    const found = actual.get(sku.id);
    return found && inventoryMatches(found, sku);
  });
}

function optimizationReadbackMatches(body, product) {
  if (
    body.title !== undefined
    && String(product.title ?? '').trim() !== body.title.trim()
  ) {
    return false;
  }
  if (
    body.description !== undefined
    && String(product.description ?? '').trim() !== body.description.trim()
  ) {
    return false;
  }
  if (body.search_terms !== undefined) {
    const actual = Array.isArray(product.search_terms)
      ? product.search_terms.map((term) => (
        typeof term === 'string' ? term : term?.text ?? ''
      ))
      : [];
    if (canonicalJson(actual) !== canonicalJson(body.search_terms)) {
      return false;
    }
  }
  return true;
}

function submittedAuditStatus(sent) {
  const payload = parseJson(sent?.responseBytes ?? Buffer.alloc(0));
  const status = String(payload?.data?.audit?.status ?? '').toUpperCase();
  return ['NONE', 'AUDITING', 'APPROVED'].includes(status) ? status : null;
}

export class WorkflowOfficialToolReadback {
  constructor({
    authorizeRequest,
    fetchImpl = fetch,
    tiktokBaseUrl = TIKTOK_BASE_URL,
  } = {}) {
    if (typeof authorizeRequest !== 'function') {
      throw new Error('Workflow readback requires control-plane authorization');
    }
    const base = new URL(tiktokBaseUrl);
    if (base.protocol !== 'https:') {
      throw new Error('Workflow readback base URL must use HTTPS');
    }
    this.authorizeRequest = authorizeRequest;
    this.fetchImpl = fetchImpl;
    this.tiktokBaseUrl = base.origin;
  }

  async readProduct(storeCode, productId, {
    allowNotFound = false,
  } = {}) {
    const checkedStore = checkedStoreCode(storeCode);
    const checkedProduct = checkedProductId(productId);
    const path = `/product/202309/products/${checkedProduct}`;
    let authorization;
    try {
      authorization = validateAuthorization(await this.authorizeRequest({
        storeCode: checkedStore,
        method: 'GET',
        path,
        body: '',
      }));
    } catch {
      throw Object.assign(new Error('Workflow readback authorization failed'), {
        code: 'WORKFLOW_READBACK_AUTHORIZATION_FAILED',
      });
    }
    const url = new URL(path, this.tiktokBaseUrl);
    for (const [key, value] of Object.entries(authorization.query)) {
      url.searchParams.set(key, value);
    }
    let response;
    let bytes;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...authorization.headers,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      bytes = await boundedResponse(response);
    } catch {
      throw Object.assign(new Error('Workflow readback transport failed'), {
        code: 'WORKFLOW_READBACK_TRANSPORT_FAILED',
      });
    }
    const payload = parseJson(bytes);
    const apiCode = integerOrNull(payload?.code);
    const notFound = response.status === 404 || apiCode === 12052032;
    if (allowNotFound && notFound) {
      return {
        product: null,
        bytes,
        notFound: true,
      };
    }
    if (
      !response.ok
      || !payload
      || payload.code !== 0
      || !productRecord(payload)
    ) {
      throw Object.assign(new Error('Workflow readback rejected'), {
        code: 'WORKFLOW_READBACK_NOT_SUCCESS',
      });
    }
    return {
      product: productRecord(payload),
      bytes,
      notFound: false,
    };
  }

  async read({ toolName, plan, sent }) {
    if (!TOOL_NAMES.has(toolName) || !plainObject(plan) || !plainObject(sent)) {
      throw Object.assign(new Error('Workflow readback tool not registered'), {
        code: 'WORKFLOW_READBACK_TOOL_NOT_REGISTERED',
      });
    }
    const checked = checkedPlan(toolName, plan);
    if (toolName === 'tiktok.product.image.upload') {
      const payload = parseJson(sent.responseBytes ?? Buffer.alloc(0));
      const uri = payload?.data?.uri;
      const useCase = payload?.data?.use_case;
      const confirmed = sent.kind === 'accepted'
        && payload?.code === 0
        && typeof uri === 'string'
        && uri.length > 0
        && uri.length <= 1000
        && (
          useCase === undefined
          || useCase === checked.imageUpload.useCase
        );
      return {
        confirmed,
        payload: {
          tool_name: toolName,
          proof: 'official_write_response',
          uri_sha256: confirmed
            ? crypto
              .createHash('sha256')
              .update(uri)
              .digest('hex')
            : null,
          use_case: checked.imageUpload.useCase,
        },
        rawBytes: sent.responseBytes ?? Buffer.alloc(0),
      };
    }
    let productId = checked.productId ?? null;
    if (toolName === 'tiktok.product.create') {
      const written = parseJson(sent.responseBytes ?? Buffer.alloc(0));
      const candidate = String(written?.data?.product_id ?? '');
      if (PRODUCT_ID.test(candidate)) productId = candidate;
    }
    if (!productId) return { confirmed: false };
    if (toolName === 'tiktok.product.delete') {
      const result = await this.readProduct(
        checked.storeCode,
        productId,
        { allowNotFound: true },
      );
      return {
        confirmed: result.notFound,
        payload: {
          tool_name: toolName,
          product_id: productId,
          confirmed: result.notFound,
          absent: result.notFound,
        },
        rawBytes: result.bytes,
      };
    }
    const { product, bytes } = await this.readProduct(
      checked.storeCode,
      productId,
    );
    let confirmed = false;
    if (toolName === 'tiktok.product.create') {
      confirmed = createReadbackMatches(checked.body, product);
    } else if (toolName === 'tiktok.product.partial_edit') {
      confirmed = partialReadbackMatches(checked.body, product);
    } else if (toolName === 'tiktok.product.price.update') {
      confirmed = priceReadbackMatches(checked.body, product);
    } else if (toolName === 'tiktok.product.inventory.update') {
      confirmed = inventoryReadbackMatches(checked.body, product);
    } else if (toolName === PRODUCT_OPTIMIZATION_TOOL_NAME) {
      confirmed = optimizationReadbackMatches(checked.body, product);
      if (
        !confirmed
        && (
          submittedAuditStatus(sent) === 'AUDITING'
          || (sent.kind === 'accepted' && sent.apiCode === 0)
        )
      ) {
        return {
          confirmed: true,
          payload: {
            tool_name: toolName,
            product_id: productId,
            publication_state: 'auditing',
            platform_review_pending: true,
          },
          rawBytes: bytes,
        };
      }
      if (confirmed) {
        return {
          confirmed: true,
          payload: {
            tool_name: toolName,
            product_id: productId,
            publication_state: 'published',
            platform_review_pending: false,
          },
          rawBytes: bytes,
        };
      }
    } else {
      const expectedStatus = toolName === 'tiktok.product.activate'
        ? 'ACTIVATE'
        : 'SELLER_DEACTIVATED';
      confirmed = String(product.status ?? '').toUpperCase() === expectedStatus;
    }
    return {
      confirmed,
      payload: {
        tool_name: toolName,
        product_id: productId,
        confirmed,
      },
      rawBytes: bytes,
    };
  }
}
