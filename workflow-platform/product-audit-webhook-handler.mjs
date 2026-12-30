import crypto from 'node:crypto';

const MAXIMUM_BODY_BYTES = 1024 * 1024;
const SIGNATURE = /^[0-9a-f]{64}$/;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function productId(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : value;
  return typeof text === 'string' && /^\d{1,30}$/.test(text) ? text : null;
}

function parseWebhookJson(text) {
  // The public schema sends product_id as an integer. Preserve 19-digit IDs
  // exactly instead of rounding them through a JavaScript number.
  const normalized = text.replace(
    /("product_id"\s*:\s*)(\d{1,30})(?=\s*[,}])/gu,
    '$1"$2"',
  );
  return JSON.parse(normalized);
}

export class ProductAuditWebhookHandler {
  constructor({
    service,
    appCredentialProvider,
  }) {
    if (!service || typeof service.recordProductAuditWebhook !== 'function') {
      throw new Error('Product audit webhook handler requires review service');
    }
    if (typeof appCredentialProvider !== 'function') {
      throw new Error('Product audit webhook handler requires app credentials');
    }
    this.service = service;
    this.appCredentialProvider = appCredentialProvider;
  }

  async verify({ rawBody, authorization }) {
    const body = Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from(String(rawBody ?? ''), 'utf8');
    if (!SIGNATURE.test(String(authorization ?? ''))) return null;
    const credentials = await this.appCredentialProvider();
    if (
      !plainObject(credentials)
      || typeof credentials.appKey !== 'string'
      || !credentials.appKey
      || typeof credentials.appSecret !== 'string'
      || credentials.appSecret.length < 8
    ) {
      throw new Error('PRODUCT_AUDIT_WEBHOOK_CREDENTIALS_INVALID');
    }
    const expected = crypto
      .createHmac('sha256', credentials.appSecret)
      .update(credentials.appKey, 'utf8')
      .update(body)
      .digest();
    const received = Buffer.from(authorization, 'hex');
    return received.length === expected.length
      && crypto.timingSafeEqual(received, expected)
      ? body
      : null;
  }

  async handle({ rawBody, authorization }) {
    let body;
    try {
      body = await this.verify({ rawBody, authorization });
    } catch {
      return { statusCode: 500, body: Buffer.alloc(0) };
    }
    if (!body) {
      return { statusCode: 401, body: Buffer.alloc(0) };
    }
    if (body.byteLength > MAXIMUM_BODY_BYTES) {
      return { statusCode: 400, body: Buffer.alloc(0) };
    }
    let payload;
    try {
      payload = parseWebhookJson(body.toString('utf8'));
    } catch {
      return { statusCode: 400, body: Buffer.alloc(0) };
    }
    const id = productId(payload?.data?.product_id);
    const status = payload?.data?.audit?.status;
    if (
      !plainObject(payload)
      || payload.type !== 37
      || typeof payload.shop_id !== 'string'
      || !/^\d{1,30}$/.test(payload.shop_id)
      || typeof payload.tts_notification_id !== 'string'
      || !/^[A-Za-z0-9_.:-]{3,200}$/.test(payload.tts_notification_id)
      || !Number.isSafeInteger(payload.timestamp)
      || payload.timestamp < 0
      || !id
      || !['NONE', 'AUDITING', 'FAILED', 'PRE_APPROVED', 'APPROVED']
        .includes(status)
    ) {
      return { statusCode: 400, body: Buffer.alloc(0) };
    }
    const updateTime = Number.isSafeInteger(payload?.data?.update_time)
      ? payload.data.update_time
      : null;
    let result;
    try {
      result = await this.service.recordProductAuditWebhook({
        notificationId: payload.tts_notification_id,
        eventType: payload.type,
        shopId: payload.shop_id,
        productId: id,
        auditStatus: status,
        updateTime,
      });
    } catch {
      return { statusCode: 500, body: Buffer.alloc(0) };
    }
    return {
      statusCode: 200,
      body: Buffer.alloc(0),
      result,
    };
  }
}
