import crypto from 'node:crypto';

export const BOOSTWARE_WEBHOOK_SIGNATURE_HEADER =
  'X-OPEN-API-FULFILLMENT-HMAC-SHA256';

export const BOOSTWARE_WEBHOOK_EVENT_TYPES = Object.freeze([
  'STOCK_UPDATE',
  'ORDER_STATUS_UPDATE',
  'ASN_STATUS_UPDATE',
  'RETURN_STATUS_UPDATE',
  'ORDER_AWB_REQUEST',
  'LASTMILE_STATUS_UPDATE',
]);

const SUPPORTED_EVENTS = new Set(BOOSTWARE_WEBHOOK_EVENT_TYPES);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function validIdentifier(value, maxLength = 512) {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > maxLength ||
    CONTROL_CHARACTER_PATTERN.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function normalUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value)
    ? value.toLowerCase()
    : null;
}

export function computeBoostwareWebhookSignature(secretKey, rawBytes) {
  if (typeof secretKey !== 'string' || secretKey.length === 0) {
    throw new Error('WMS webhook secret key missing');
  }
  const payload = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes);
  const hex = crypto
    .createHmac('sha256', secretKey)
    .update(payload)
    .digest('hex');
  return Buffer.from(hex, 'ascii').toString('base64');
}

export function verifyBoostwareWebhookSignature({
  secretKey,
  rawBytes,
  signature,
}) {
  if (typeof signature !== 'string' || signature.length === 0) {
    return false;
  }
  let supplied;
  try {
    supplied = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  const expected = Buffer.from(
    computeBoostwareWebhookSignature(secretKey, rawBytes),
    'base64',
  );
  return (
    supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected)
  );
}

function parseSignedEvent(rawBytes) {
  let payload;
  try {
    payload = JSON.parse(
      Buffer.isBuffer(rawBytes)
        ? rawBytes.toString('utf8')
        : Buffer.from(rawBytes).toString('utf8'),
    );
  } catch {
    return {
      eventType: 'invalid',
      officialEventId: null,
      ignoredErrorCode: 'WMS_WEBHOOK_JSON_INVALID',
    };
  }
  if (!isPlainObject(payload)) {
    return {
      eventType: 'invalid',
      officialEventId: null,
      ignoredErrorCode: 'WMS_WEBHOOK_EVENT_INVALID',
    };
  }

  const eventType = SUPPORTED_EVENTS.has(payload.eventType)
    ? payload.eventType
    : 'unsupported';
  const officialEventId = normalUuid(payload.requestId);
  const baseValid =
    officialEventId !== null &&
    Number.isSafeInteger(payload.timestamp) &&
    typeof payload.merchantId === 'string' &&
    isPlainObject(payload.data);
  if (!baseValid) {
    return {
      eventType,
      officialEventId,
      ignoredErrorCode: 'WMS_WEBHOOK_EVENT_INVALID',
    };
  }
  if (eventType === 'unsupported') {
    return {
      eventType,
      officialEventId,
      ignoredErrorCode: 'WMS_WEBHOOK_EVENT_UNSUPPORTED',
    };
  }

  const requiredDataField = {
    STOCK_UPDATE: 'productId',
    ORDER_STATUS_UPDATE: 'orderId',
    ASN_STATUS_UPDATE: 'asnId',
    RETURN_STATUS_UPDATE: 'returnId',
    ORDER_AWB_REQUEST: 'orderId',
    LASTMILE_STATUS_UPDATE: 'shipmentPackageId',
  }[eventType];
  const requiredValue = validIdentifier(payload.data[requiredDataField]);
  if (requiredValue === null) {
    return {
      eventType,
      officialEventId,
      ignoredErrorCode: 'WMS_WEBHOOK_EVENT_INVALID',
    };
  }

  return {
    eventType,
    officialEventId,
    merchantId: payload.merchantId,
    data: payload.data,
    ignoredErrorCode: null,
  };
}

export function classifyVerifiedWebhookAction({
  eventType,
  data,
  resolvedOrderId = null,
}) {
  if (eventType === 'STOCK_UPDATE') {
    return {
      actionCode: 'refresh_product_detail',
      dataset: 'product',
      externalRecordId: validIdentifier(data.productId),
    };
  }
  if (eventType === 'ORDER_STATUS_UPDATE') {
    return {
      actionCode: 'refresh_order_detail',
      dataset: 'outbound_order',
      externalRecordId: validIdentifier(data.orderId),
    };
  }
  if (eventType === 'ASN_STATUS_UPDATE') {
    return {
      actionCode: 'refresh_asn_detail',
      dataset: 'asn',
      externalRecordId: validIdentifier(data.asnId),
    };
  }
  if (eventType === 'RETURN_STATUS_UPDATE') {
    return {
      actionCode: 'refresh_return_detail',
      dataset: 'return_order',
      externalRecordId: validIdentifier(data.returnId),
    };
  }
  if (eventType === 'ORDER_AWB_REQUEST') {
    return {
      actionCode: 'record_manual_exception_only',
      dataset: 'outbound_order',
      externalRecordId: validIdentifier(data.orderId),
    };
  }
  if (eventType === 'LASTMILE_STATUS_UPDATE') {
    const orderId = validIdentifier(resolvedOrderId);
    if (orderId !== null) {
      return {
        actionCode: 'refresh_order_detail',
        dataset: 'outbound_order',
        externalRecordId: orderId,
      };
    }
    return {
      actionCode: 'record_manual_exception_only',
      dataset: 'shipment_package',
      externalRecordId: validIdentifier(data.shipmentPackageId),
    };
  }
  return null;
}

function receiptFromRow(row, duplicate = false) {
  const responseStatus = Number(row.response_status);
  return {
    delivery_id: String(row.delivery_id),
    accepted: responseStatus >= 200 && responseStatus < 300,
    duplicate,
    event_type: row.event_type,
    processing_status: row.processing_status,
    response_status: responseStatus,
    error_code: row.error_code ?? null,
    action_code: row.action_code ?? null,
  };
}

export class WmsWebhookService {
  constructor({
    pool,
    vault = null,
    secretKey = null,
    clock = () => new Date(),
  } = {}) {
    if (!pool) {
      throw new Error('WMS webhook service requires PostgreSQL pool');
    }
    this.pool = pool;
    this.vault = vault;
    this.secretKey = secretKey;
    this.clock = clock;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  webhookSecret() {
    if (typeof this.secretKey === 'string' && this.secretKey.length > 0) {
      return this.secretKey;
    }
    const secret = this.vault?.getSecret?.('secret-key');
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new Error('WMS webhook secret key not registered');
    }
    return secret;
  }

  async selectedSourceAccount(sourceAccountId = null) {
    const requested =
      sourceAccountId === null ? null : normalUuid(sourceAccountId);
    if (sourceAccountId !== null && requested === null) {
      throw new Error('WMS sourceAccountId must be a UUID');
    }
    const result = requested
      ? await this.pool.query(
          `SELECT source_account_id::text, external_tenant_id
             FROM wms.source_account
            WHERE provider_code = 'boostware'
              AND enabled = true
              AND source_account_id = $1::uuid
            LIMIT 1`,
          [requested],
        )
      : await this.pool.query(
          `SELECT source_account_id::text, external_tenant_id
             FROM wms.source_account
            WHERE provider_code = 'boostware'
              AND enabled = true
            ORDER BY created_at
            LIMIT 1`,
        );
    if (!result.rows[0]) {
      throw new Error('Enabled Boostware source account not registered');
    }
    return result.rows[0];
  }

  async receive({
    rawBytes,
    signature,
    sourceAccountId = null,
  }) {
    const payloadBytes = Buffer.isBuffer(rawBytes)
      ? rawBytes
      : Buffer.from(rawBytes ?? []);
    const sourceAccount =
      await this.selectedSourceAccount(sourceAccountId);
    const payloadSha256 = crypto
      .createHash('sha256')
      .update(payloadBytes)
      .digest('hex');
    const signatureValid = verifyBoostwareWebhookSignature({
      secretKey: this.webhookSecret(),
      rawBytes: payloadBytes,
      signature,
    });

    if (!signatureValid) {
      return this.recordRejected({
        sourceAccountId: sourceAccount.source_account_id,
        payloadSha256,
      });
    }

    const parsed = parseSignedEvent(payloadBytes);
    let ignoredErrorCode = parsed.ignoredErrorCode;
    if (
      ignoredErrorCode === null &&
      parsed.merchantId !== sourceAccount.external_tenant_id
    ) {
      ignoredErrorCode = 'WMS_WEBHOOK_MERCHANT_MISMATCH';
    }

    return this.recordVerified({
      sourceAccountId: sourceAccount.source_account_id,
      payloadSha256,
      parsed,
      ignoredErrorCode,
    });
  }

  async recordRejected({ sourceAccountId, payloadSha256 }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO wms.webhook_delivery (
             provider_code, source_account_id, event_type,
             official_event_id, payload_sha256, signature_valid,
             received_at, response_status, processing_status,
             processed_at, error_code
         )
         VALUES (
             'boostware', $1::uuid, 'unknown',
             NULL, $2, false,
             $3, 401, 'rejected',
             $3, 'WMS_WEBHOOK_SIGNATURE_INVALID'
         )
         RETURNING delivery_id::text, event_type, processing_status,
                   response_status, error_code`,
        [sourceAccountId, payloadSha256, this.nowIso()],
      );
      await client.query('COMMIT');
      return receiptFromRow(inserted.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async resolvePackageOrder(client, sourceAccountId, packageId) {
    const result = await client.query(
      `SELECT external_order_id
         FROM wms.shipment_package_current_v1
        WHERE source_account_id = $1::uuid
          AND external_package_id = $2
        LIMIT 1`,
      [sourceAccountId, packageId],
    );
    return validIdentifier(result.rows[0]?.external_order_id);
  }

  async recordVerified({
    sourceAccountId,
    payloadSha256,
    parsed,
    ignoredErrorCode,
  }) {
    const now = this.nowIso();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let action = null;
      if (ignoredErrorCode === null) {
        let resolvedOrderId = null;
        if (parsed.eventType === 'LASTMILE_STATUS_UPDATE') {
          resolvedOrderId = await this.resolvePackageOrder(
            client,
            sourceAccountId,
            parsed.data.shipmentPackageId,
          );
        }
        action = classifyVerifiedWebhookAction({
          eventType: parsed.eventType,
          data: parsed.data,
          resolvedOrderId,
        });
        if (!action) {
          ignoredErrorCode = 'WMS_WEBHOOK_EVENT_UNSUPPORTED';
        }
      }

      const responseStatus = ignoredErrorCode === null ? 202 : 200;
      const processingStatus = ignoredErrorCode === null ? 'queued' : 'ignored';
      const inserted = await client.query(
        `INSERT INTO wms.webhook_delivery (
             provider_code, source_account_id, event_type,
             official_event_id, payload_sha256, signature_valid,
             received_at, response_status, processing_status,
             processed_at, error_code
         )
         VALUES (
             'boostware', $1::uuid, $2,
             $3, $4, true,
             $5, $6, $7,
             CASE WHEN $7 = 'ignored' THEN $5::timestamptz END, $8
         )
         ON CONFLICT (
             provider_code, source_account_id, event_type, official_event_id
         ) WHERE official_event_id IS NOT NULL DO NOTHING
         RETURNING delivery_id::text, event_type, processing_status,
                   response_status, error_code`,
        [
          sourceAccountId,
          parsed.eventType,
          parsed.officialEventId,
          payloadSha256,
          now,
          responseStatus,
          processingStatus,
          ignoredErrorCode,
        ],
      );

      if (inserted.rows.length === 0) {
        const existing = await client.query(
          `SELECT d.delivery_id::text, d.event_type, d.processing_status,
                  d.response_status, d.error_code, q.action_code
             FROM wms.webhook_delivery d
             LEFT JOIN wms.webhook_action_queue q
               ON q.delivery_id = d.delivery_id
            WHERE d.provider_code = 'boostware'
              AND d.source_account_id = $1::uuid
              AND d.event_type = $2
              AND d.official_event_id = $3
            LIMIT 1`,
          [sourceAccountId, parsed.eventType, parsed.officialEventId],
        );
        await client.query('COMMIT');
        return receiptFromRow(existing.rows[0], true);
      }

      const delivery = inserted.rows[0];
      if (action !== null) {
        await client.query(
          `INSERT INTO wms.webhook_action_queue (
               delivery_id, action_code, dataset, external_record_id
           )
           VALUES ($1::uuid, $2, $3, $4)`,
          [
            delivery.delivery_id,
            action.actionCode,
            action.dataset,
            action.externalRecordId,
          ],
        );
        delivery.action_code = action.actionCode;
      }
      await client.query('COMMIT');
      return receiptFromRow(delivery);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
