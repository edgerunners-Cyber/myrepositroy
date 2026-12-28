const OPERATIONS = Object.freeze({
  'customer_service.conversations.list': {
    endpoint: '/customer_service/202309/conversations',
    queryKeys: new Set([
      'shop_cipher',
      'page_size',
      'locale',
      'need_session_id',
      'need_session_info',
      'page_token',
    ]),
  },
  'customer_service.messages.list': {
    endpoint:
      '/customer_service/202309/conversations/{conversation_id}/messages',
    queryKeys: new Set([
      'shop_cipher',
      'page_size',
      'locale',
      'sort_order',
      'sort_field',
      'need_data',
      'need_plaintext',
      'time_zone',
      'page_token',
    ]),
  },
});

const SHOP_CIPHER = /^[A-Za-z0-9._~-]{8,500}$/;
const PLATFORM_ID = /^\d{1,30}$/;
const CURSOR = /^[A-Za-z0-9._~-]{1,1000}$/;

function scalarText(value, maximum = 1000) {
  if (
    typeof value !== 'string' ||
    value.length > maximum ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error('TikTok read query value invalid');
  }
  return value;
}

function safeQuery(operation, query) {
  const safe = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (!operation.queryKeys.has(key)) {
      throw new Error(`TikTok read query parameter forbidden: ${key}`);
    }
    if (value === null || value === undefined) continue;
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new Error(`TikTok read query parameter must be scalar: ${key}`);
    }
    safe[key] = value;
  }
  if (!SHOP_CIPHER.test(String(safe.shop_cipher ?? ''))) {
    throw new Error('TikTok read shop_cipher invalid');
  }
  if (safe.page_token !== undefined && !CURSOR.test(String(safe.page_token))) {
    throw new Error('TikTok read page_token invalid');
  }
  return safe;
}

export class RestrictedTikTokReadClient {
  constructor({ client }) {
    if (!client || typeof client.request !== 'function') {
      throw new Error('TikTok read-only client requires underlying client');
    }
    this.client = client;
  }

  async requestPage({
    operationId,
    query,
    conversationId,
    dataset,
  }) {
    const operation = OPERATIONS[operationId];
    if (!operation) {
      throw new Error(`TikTok read operation forbidden: ${operationId}`);
    }
    let endpoint = operation.endpoint;
    if (operation.endpoint.includes('{conversation_id}')) {
      if (typeof conversationId !== 'string' || !PLATFORM_ID.test(conversationId)) {
        throw new Error('TikTok read conversation_id invalid');
      }
      endpoint = endpoint.replace(
        '{conversation_id}',
        encodeURIComponent(conversationId),
      );
    } else if (conversationId !== undefined) {
      throw new Error('TikTok read conversation_id not allowed for operation');
    }
    const result = await this.client.request({
      endpoint,
      method: 'GET',
      query: safeQuery(operation, query),
      source: dataset,
      storeRaw: false,
      returnRawBytes: true,
    });
    if (
      !Buffer.isBuffer(result.rawBytes) ||
      !result.payload ||
      typeof result.payload !== 'object'
    ) {
      throw new Error('TikTok read response bytes missing');
    }
    return {
      endpoint,
      rawBytes: result.rawBytes,
      payload: result.payload,
      httpStatus: result.httpStatus,
    };
  }
}

export const TIKTOK_READ_OPERATIONS = Object.freeze(
  Object.fromEntries(Object.entries(OPERATIONS).map(([key, value]) => [
    key,
    Object.freeze({ endpoint: value.endpoint }),
  ])),
);
