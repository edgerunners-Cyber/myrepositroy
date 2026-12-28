import crypto from 'node:crypto';
import { getAppCredentials, getValidToken } from '../scripts/token-manager.mjs';

const TIKTOK_BASE_URL = 'https://open-api.tiktokglobalshop.com';
const BOOSTWARE_BASE_URL = 'https://open-api.boostware.sg/v1';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2_000;
const SHOP_CIPHER = /^[A-Za-z0-9._~-]{8,500}$/;
const PLATFORM_ID = /^\d{1,30}$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const TIKTOK_TOOL_NAMES = new Set([
  'tiktok.customer_service.reply',
  'tiktok.customer_service.mark_read',
]);
const BOOSTWARE_TOOL_NAMES = new Set([
  'boostware.order.cancel',
  'boostware.shipment_package.update_delivery_status',
  'boostware.return.update_tracking',
]);

function signTikTokRequest({ path, query, appSecret, body }) {
  const keys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  let base = path;
  for (const key of keys) base += `${key}${query[key]}`;
  base += body;
  return crypto
    .createHmac('sha256', appSecret)
    .update(`${appSecret}${base}${appSecret}`)
    .digest('hex');
}

function safeCode(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120) || fallback;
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
      code: 'RESPONSE_TOO_LARGE',
    });
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw Object.assign(new Error('Response body too large'), {
        code: 'RESPONSE_TOO_LARGE',
      });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function parseResponse(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function responseResult(response, bytes, accepted, rejectedCode) {
  const payload = parseResponse(bytes);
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

async function oneShotFetch(fetchImpl, url, options) {
  return fetchImpl(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
}

export class OfficialToolSender {
  constructor({
    fetchImpl = fetch,
    tiktokBaseUrl = TIKTOK_BASE_URL,
    boostwareBaseUrl = BOOSTWARE_BASE_URL,
    prepareTikTok = null,
    prepareBoostwareToken = null,
    now = () => Date.now(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.tiktokBaseUrl = tiktokBaseUrl;
    this.boostwareBaseUrl = boostwareBaseUrl;
    this.now = now;
    this.prepareTikTok = prepareTikTok ?? (async () => {
      const { appKey, appSecret } = getAppCredentials();
      const token = await getValidToken('SG');
      return { appKey, appSecret, accessToken: token.token.access_token };
    });
    this.prepareBoostwareToken = prepareBoostwareToken;
  }

  async send({ toolName, plan }) {
    if (TIKTOK_TOOL_NAMES.has(toolName)) {
      return this.sendTikTok(toolName, plan);
    }
    if (BOOSTWARE_TOOL_NAMES.has(toolName)) {
      return this.sendBoostware(toolName, plan);
    }
    throw new Error(`Official sender tool not registered: ${toolName}`);
  }

  async sendTikTok(toolName, plan) {
    if (!SHOP_CIPHER.test(plan.shopCipher) || !PLATFORM_ID.test(plan.conversationId)) {
      return {
        kind: 'rejected',
        errorCode: 'TIKTOK_PLAN_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    let credentials;
    try {
      credentials = await this.prepareTikTok();
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'TIKTOK_TOKEN_PREPARATION_FAILED',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    if (
      typeof credentials?.accessToken !== 'string'
      || typeof credentials.appSecret !== 'string'
      || typeof credentials.appKey !== 'string'
    ) {
      return {
        kind: 'rejected',
        errorCode: 'TIKTOK_TOKEN_PREPARATION_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }

    let path;
    let body;
    if (toolName === 'tiktok.customer_service.reply') {
      if (
        typeof plan.text !== 'string'
        || plan.text.length < 1
        || plan.text.length > MAX_TEXT_LENGTH
      ) {
        return {
          kind: 'rejected',
          errorCode: 'TIKTOK_TEXT_INVALID',
          httpStatus: null,
          apiCode: null,
          responseBytes: null,
        };
      }
      path =
        `/customer_service/202606/conversations/${plan.conversationId}/messages`;
      body = {
        type: 'TEXT',
        content: JSON.stringify({ content: plan.text }),
        sender_role: 'CUSTOMER_SERVICE',
      };
    } else {
      path =
        `/customer_service/202309/conversations/${plan.conversationId}/messages/read`;
      body = {};
    }
    const serializedBody = JSON.stringify(body);
    const query = {
      app_key: credentials.appKey,
      shop_cipher: plan.shopCipher,
      timestamp: String(Math.floor(this.now() / 1000)),
    };
    query.sign = signTikTokRequest({
      path,
      query,
      appSecret: credentials.appSecret,
      body: serializedBody,
    });
    const url = new URL(path, this.tiktokBaseUrl);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }

    let response;
    let bytes;
    try {
      response = await oneShotFetch(this.fetchImpl, url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'x-tts-access-token': credentials.accessToken,
        },
        body: serializedBody,
      });
      bytes = await boundedResponse(response);
    } catch (error) {
      return {
        kind: 'unknown',
        errorCode: safeCode(error?.code ?? error?.name, 'TIKTOK_WRITE_TRANSPORT_UNKNOWN'),
        httpStatus: response?.status ?? null,
        apiCode: null,
        responseBytes: null,
      };
    }
    return responseResult(
      response,
      bytes,
      (payload) => payload.code === 0
        && (toolName !== 'tiktok.customer_service.reply'
          || PLATFORM_ID.test(String(payload?.data?.message_id ?? ''))),
      'TIKTOK_WRITE_REJECTED',
    );
  }

  async sendBoostware(toolName, plan) {
    if (!ENTITY_ID.test(plan.wmsOrderId ?? plan.wmsPackageId ?? plan.wmsReturnId ?? '')) {
      return {
        kind: 'rejected',
        errorCode: 'BOOSTWARE_PLAN_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    if (typeof this.prepareBoostwareToken !== 'function') {
      return {
        kind: 'rejected',
        errorCode: 'BOOSTWARE_TOKEN_PREPARATION_UNAVAILABLE',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    let token;
    try {
      token = await this.prepareBoostwareToken();
    } catch {
      return {
        kind: 'rejected',
        errorCode: 'BOOSTWARE_TOKEN_PREPARATION_FAILED',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }
    if (typeof token !== 'string' || !token) {
      return {
        kind: 'rejected',
        errorCode: 'BOOSTWARE_TOKEN_PREPARATION_INVALID',
        httpStatus: null,
        apiCode: null,
        responseBytes: null,
      };
    }

    let path;
    let method;
    let body;
    if (toolName === 'boostware.order.cancel') {
      method = 'PUT';
      path = `/order/${encodeURIComponent(plan.wmsOrderId)}/cancel`;
      body = plan.remarks === undefined ? {} : { remarks: plan.remarks };
    } else if (toolName === 'boostware.shipment_package.update_delivery_status') {
      method = 'PATCH';
      path =
        `/shipment-package/${encodeURIComponent(plan.wmsPackageId)}/delivery-status`;
      body = { lastMileStatus: plan.deliveryStatus };
    } else {
      method = 'PUT';
      path = `/return/${encodeURIComponent(plan.wmsReturnId)}/tracking-number`;
      body = { trackingNumber: plan.trackingNumber };
    }
    const url = new URL(`${this.boostwareBaseUrl}${path}`);
    const serializedBody = JSON.stringify(body);
    let response;
    let bytes;
    try {
      response = await oneShotFetch(this.fetchImpl, url, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: serializedBody,
      });
      bytes = await boundedResponse(response);
    } catch (error) {
      return {
        kind: 'unknown',
        errorCode: safeCode(error?.code ?? error?.name, 'BOOSTWARE_WRITE_TRANSPORT_UNKNOWN'),
        httpStatus: response?.status ?? null,
        apiCode: null,
        responseBytes: null,
      };
    }
    return responseResult(
      response,
      bytes,
      (payload) => payload?.data && typeof payload.data === 'object',
      'BOOSTWARE_WRITE_REJECTED',
    );
  }
}

async function readTikTokPage({
  fetchImpl,
  prepareTikTok,
  baseUrl,
  endpoint,
  query,
  now,
}) {
  let credentials;
  try {
    credentials = await prepareTikTok();
  } catch {
    throw Object.assign(new Error('Token preparation failed'), {
      code: 'TIKTOK_READBACK_TOKEN_PREPARATION_FAILED',
    });
  }
  const signedQuery = {
    ...query,
    app_key: credentials.appKey,
    timestamp: String(Math.floor(now() / 1000)),
  };
  signedQuery.sign = signTikTokRequest({
    path: endpoint,
    query: signedQuery,
    appSecret: credentials.appSecret,
    body: '',
  });
  const url = new URL(endpoint, baseUrl);
  for (const [key, value] of Object.entries(signedQuery)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await oneShotFetch(fetchImpl, url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'x-tts-access-token': credentials.accessToken,
    },
  });
  const bytes = await boundedResponse(response);
  const payload = parseResponse(bytes);
  if (
    !response.ok
    || !payload
    || payload.code !== 0
    || payload.data === null
    || typeof payload.data !== 'object'
  ) {
    throw Object.assign(new Error('Official TikTok readback did not succeed'), {
      code: 'TIKTOK_READBACK_NOT_SUCCESS',
      httpStatus: response.status,
    });
  }
  return { bytes, payload };
}

export class OfficialToolReadback {
  constructor({
    fetchImpl = fetch,
    tiktokBaseUrl = TIKTOK_BASE_URL,
    boostwareBaseUrl = BOOSTWARE_BASE_URL,
    prepareTikTok = null,
    prepareBoostwareToken = null,
    now = () => Date.now(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.tiktokBaseUrl = tiktokBaseUrl;
    this.boostwareBaseUrl = boostwareBaseUrl;
    this.now = now;
    this.prepareTikTok = prepareTikTok ?? (async () => {
      const { appKey, appSecret } = getAppCredentials();
      const token = await getValidToken('SG');
      return { appKey, appSecret, accessToken: token.token.access_token };
    });
    this.prepareBoostwareToken = prepareBoostwareToken;
  }

  async read({ toolName, plan, sent }) {
    if (TIKTOK_TOOL_NAMES.has(toolName)) {
      return this.readTikTok(toolName, plan, sent);
    }
    if (BOOSTWARE_TOOL_NAMES.has(toolName)) {
      return this.readBoostware(toolName, plan);
    }
    throw Object.assign(new Error(`Official readback tool not registered: ${toolName}`), {
      code: 'OFFICIAL_READBACK_TOOL_NOT_REGISTERED',
    });
  }

  async readTikTok(toolName, plan, sent) {
    if (toolName === 'tiktok.customer_service.reply') {
      const written = parseResponse(sent?.responseBytes ?? Buffer.alloc(0));
      const messageId = PLATFORM_ID.test(String(written?.data?.message_id ?? ''))
        ? String(written.data.message_id)
        : null;
      if (!messageId) {
        return { confirmed: false };
      }
      const endpoint =
        `/customer_service/202309/conversations/${plan.conversationId}/messages`;
      const { bytes, payload } = await readTikTokPage({
        fetchImpl: this.fetchImpl,
        prepareTikTok: this.prepareTikTok,
        baseUrl: this.tiktokBaseUrl,
        endpoint,
        query: {
          shop_cipher: plan.shopCipher,
          page_size: 10,
          sort_order: 'DESC',
          sort_field: 'create_time',
          need_data: false,
          need_plaintext: false,
          time_zone: 'UTC',
        },
        now: this.now,
      });
      const messages = Array.isArray(payload.data.messages)
        ? payload.data.messages
        : [];
      return {
        confirmed: messages.some((item) => String(item?.id ?? '') === messageId),
        payload: {
          message_id: messageId,
          confirmed: messages.some((item) => String(item?.id ?? '') === messageId),
        },
        rawBytes: bytes,
      };
    }

    const endpoint = '/customer_service/202309/conversations';
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const query = {
        shop_cipher: plan.shopCipher,
        page_size: 20,
        ...(cursor ? { page_token: cursor } : {}),
      };
      const { bytes, payload } = await readTikTokPage({
        fetchImpl: this.fetchImpl,
        prepareTikTok: this.prepareTikTok,
        baseUrl: this.tiktokBaseUrl,
        endpoint,
        query,
        now: this.now,
      });
      const rows = Array.isArray(payload.data.conversations)
        ? payload.data.conversations
        : [];
      const conversation = rows.find(
        (item) => String(item?.id ?? '') === plan.conversationId,
      );
      if (conversation) {
        const confirmed = Number(conversation.unread_count) === 0;
        return {
          confirmed,
          payload: { conversation_id: plan.conversationId, unread_count: conversation.unread_count },
          rawBytes: bytes,
        };
      }
      const next = payload.data.next_page_token;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return { confirmed: false };
  }

  async readBoostware(toolName, plan) {
    if (typeof this.prepareBoostwareToken !== 'function') {
      throw Object.assign(new Error('Boostware token preparation unavailable'), {
        code: 'BOOSTWARE_READBACK_TOKEN_PREPARATION_FAILED',
      });
    }
    const token = await this.prepareBoostwareToken();
    const isReturn = toolName === 'boostware.return.update_tracking';
    const entityId = isReturn ? plan.wmsReturnId : plan.wmsOrderId;
    const path = isReturn
      ? `/return/${encodeURIComponent(entityId)}`
      : `/order/${encodeURIComponent(entityId)}`;
    const response = await oneShotFetch(
      this.fetchImpl,
      new URL(`${this.boostwareBaseUrl}${path}`),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      },
    );
    const bytes = await boundedResponse(response);
    const payload = parseResponse(bytes);
    if (!response.ok || !payload?.data || typeof payload.data !== 'object') {
      throw Object.assign(new Error('Official Boostware readback did not succeed'), {
        code: 'BOOSTWARE_READBACK_NOT_SUCCESS',
      });
    }
    let confirmed = false;
    if (toolName === 'boostware.order.cancel') {
      confirmed = Number(payload.data.status) === 9000
        || String(payload.data.statusText ?? '').toLowerCase() === 'cancelled';
    } else if (toolName === 'boostware.shipment_package.update_delivery_status') {
      const packages = Array.isArray(payload.data.shipmentPackages)
        ? payload.data.shipmentPackages
        : [];
      const found = packages.find(
        (item) => String(item?.id ?? '') === plan.wmsPackageId,
      );
      confirmed = found?.lastMileStatus === plan.deliveryStatus;
    } else if (toolName === 'boostware.return.update_tracking') {
      const tracking = String(payload.data.trackingNumber ?? '').trim();
      confirmed = tracking.toLowerCase() === plan.trackingNumber.trim().toLowerCase();
    } else {
      throw Object.assign(
        new Error(`Official Boostware readback tool not registered: ${toolName}`),
        { code: 'BOOSTWARE_READBACK_TOOL_NOT_REGISTERED' },
      );
    }
    return {
      confirmed,
      payload: { kind: toolName, confirmed },
      rawBytes: bytes,
    };
  }
}
