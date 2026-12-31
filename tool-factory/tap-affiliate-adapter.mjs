import crypto from 'node:crypto';

const TAP_BASE_URL = 'https://open-api.tiktokglobalshop.com';
const STORE_CODE = /^[A-Z0-9_-]{3,64}$/;
const NUMERIC_ID = /^\d{1,30}$/;
const REGION = /^[A-Z]{2}$/;
const CATEGORY_ASSET_CIPHER = /^[A-Za-z0-9._~+/=-]{8,500}$/;
const SOURCE_ROW_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const TAP_PROMOTION_LINK_TOOL =
  'tiktok.affiliate_partner.campaign_product_link.generate';

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedString(value, pattern, code) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(code);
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

export function validateTapPromotionLinkPlan(plan) {
  onlyKeys(plan, [
    'shopCode',
    'campaignId',
    'productId',
    'region',
    'categoryAssetCipher',
    'creatorCommissionRate',
    'sourceRowId',
  ], 'TAP promotion link plan');
  const shopCode = checkedString(
    plan.shopCode,
    STORE_CODE,
    'TAP_PLAN_STORE_INVALID',
  );
  const sourceRowId = checkedString(
    plan.sourceRowId,
    SOURCE_ROW_ID,
    'TAP_PLAN_SOURCE_ROW_INVALID',
  );
  const campaignId = checkedString(
    plan.campaignId,
    NUMERIC_ID,
    'TAP_PLAN_CAMPAIGN_INVALID',
  );
  const productId = checkedString(
    plan.productId,
    NUMERIC_ID,
    'TAP_PLAN_PRODUCT_INVALID',
  );
  const region = checkedString(
    plan.region,
    REGION,
    'TAP_PLAN_REGION_INVALID',
  );
  const categoryAssetCipher = checkedString(
    plan.categoryAssetCipher,
    CATEGORY_ASSET_CIPHER,
    'TAP_PLAN_CATEGORY_ASSET_INVALID',
  );
  if (
    !Number.isSafeInteger(plan.creatorCommissionRate)
    || plan.creatorCommissionRate < 100
    || plan.creatorCommissionRate > 10000
  ) {
    throw new Error('TAP_PLAN_COMMISSION_RATE_INVALID');
  }
  return {
    shopCode,
    campaignId,
    productId,
    region,
    categoryAssetCipher,
    creatorCommissionRate: plan.creatorCommissionRate,
    sourceRowId,
  };
}

function parseJson(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
}

function integerOrNull(value) {
  if (Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

function validPromotionLink(value) {
  if (typeof value !== 'string' || value.length < 20 || value.length > 2000) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'affiliate.tiktok.com'
      && url.pathname.startsWith('/api/v1/share/')
      && url.username === ''
      && url.password === '';
  } catch {
    return false;
  }
}

function responsePayloadValid(payload) {
  return payload?.code === 0
    && validPromotionLink(payload?.data?.product_promotion_link);
}

async function boundedResponse(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    throw new Error('TAP_RESPONSE_TOO_LARGE');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_RESPONSE_BYTES) {
    throw new Error('TAP_RESPONSE_TOO_LARGE');
  }
  return bytes;
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
}

export class TapAffiliateToolSender {
  constructor({
    credentialProvider,
    fetchImpl = fetch,
    baseUrl = TAP_BASE_URL,
  } = {}) {
    if (
      !credentialProvider
      || typeof credentialProvider.authorizeRequest !== 'function'
    ) {
      throw new Error('TAP sender requires independent credential provider');
    }
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('TAP sender base URL must use HTTPS');
    }
    this.credentialProvider = credentialProvider;
    this.fetchImpl = fetchImpl;
    this.baseUrl = parsed.origin;
  }

  async send({ toolName, plan }) {
    if (toolName !== TAP_PROMOTION_LINK_TOOL) {
      return {
        kind: 'rejected',
        errorCode: 'TAP_TOOL_NOT_REGISTERED',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    let checked;
    try {
      checked = validateTapPromotionLinkPlan(plan);
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'TAP_PLAN_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    const requestPath = [
      '/affiliate_partner/202405/campaigns',
      checked.campaignId,
      'products',
      checked.productId,
      'promotion_link/generate',
    ].join('/');
    const body = JSON.stringify({
      creator_commission_rate: checked.creatorCommissionRate,
    });
    let authorization;
    try {
      authorization = await this.credentialProvider.authorizeRequest({
        method: 'POST',
        path: requestPath,
        query: {
          category_asset_cipher: checked.categoryAssetCipher,
        },
        body,
      });
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'TAP_AUTHORIZATION_FAILED',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const url = new URL(requestPath, this.baseUrl);
      for (const [key, value] of Object.entries(authorization.query)) {
        url.searchParams.set(key, value);
      }
      let response;
      let bytes;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json; charset=utf-8',
            ...authorization.headers,
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        bytes = await boundedResponse(response);
      } catch (error) {
        return {
          kind: 'unknown',
          errorCode: safeCode(
            error?.message,
            'TAP_TRANSPORT_OUTCOME_UNKNOWN',
          ),
          httpStatus: response?.status ?? null,
          apiCode: null,
          responseBytes: null,
        };
      }
      if (response.status === 401 && attempt === 0) {
        try {
          authorization = await this.credentialProvider.authorizeRequest({
            method: 'POST',
            path: requestPath,
            query: {
              category_asset_cipher: checked.categoryAssetCipher,
            },
            body,
            forceRefresh: true,
          });
        } catch {
          return {
            kind: 'rejected',
            errorCode: 'TAP_AUTHORIZATION_FAILED',
            httpStatus: 401,
            apiCode: integerOrNull(parseJson(bytes)?.code),
            responseBytes: bytes,
          };
        }
        continue;
      }
      const payload = parseJson(bytes);
      const apiCode = integerOrNull(payload?.code);
      if (
        response.status >= 500
        || response.status === 408
        || response.status === 429
      ) {
        return {
          kind: 'unknown',
          errorCode: `HTTP_${response.status}_OUTCOME_UNCERTAIN`,
          httpStatus: response.status,
          apiCode,
          responseBytes: bytes,
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          kind: 'rejected',
          errorCode: 'TAP_WRITE_REJECTED',
          httpStatus: response.status,
          apiCode,
          responseBytes: bytes,
        };
      }
      if (!responsePayloadValid(payload)) {
        return {
          kind: 'unknown',
          errorCode: 'TAP_SUCCESS_RESPONSE_INVALID',
          httpStatus: response.status,
          apiCode,
          responseBytes: bytes,
        };
      }
      return {
        kind: 'accepted',
        errorCode: null,
        httpStatus: response.status,
        apiCode,
        responseBytes: bytes,
      };
    }
    return {
      kind: 'rejected',
      errorCode: 'TAP_AUTHORIZATION_RETRY_REJECTED',
      httpStatus: 401,
      apiCode: null,
      responseBytes: null,
    };
  }
}

export class TapAffiliateResponseVerifier {
  read({ toolName, plan, sent }) {
    if (toolName !== TAP_PROMOTION_LINK_TOOL) {
      return { confirmed: false };
    }
    try {
      validateTapPromotionLinkPlan(plan);
    } catch {
      return { confirmed: false };
    }
    if (sent?.kind !== 'accepted' || !responsePayloadValid(
      parseJson(sent?.responseBytes),
    )) {
      return { confirmed: false };
    }
    return {
      confirmed: true,
      payload: {
        tool_name: TAP_PROMOTION_LINK_TOOL,
        proof: 'official_write_response',
        link_sha256: safeResponseHash(sent.responseBytes),
      },
      rawBytes: sent.responseBytes,
    };
  }
}

function safeResponseHash(bytes) {
  return crypto
    .createHash('sha256')
    .update(Buffer.from(bytes))
    .digest('hex');
}
