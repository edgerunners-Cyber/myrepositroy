import crypto from 'node:crypto';

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPERATION_ID = /^[a-z][a-z0-9_.-]{1,100}$/;
const DATASET = /^[a-z][a-z0-9_.-]{1,120}$/;
const SYSTEM = /^[a-z][a-z0-9_]{1,62}$/;
const ENDPOINT = /^\/[A-Za-z0-9_./{}-]{1,500}$/;
const CURSOR = /^[A-Za-z0-9._~-]{1,1000}$/;
const SENSITIVE_KEY =
  /^(?:buyer|recipient|customer)(?:Name|Number|Phone|Email|Address|Message|Text)$|^(?:content|plaintext|nickname|phone|email|address|token|secret|password|cookie|authorization)$/i;

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeString(value, maximum, label, nullable = false) {
  if (value === null && nullable) return;
  if (
    typeof value !== 'string' ||
    value.length > maximum ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error(`Collection envelope ${label} invalid`);
  }
}

function assertNoSensitiveFields(value, path = 'records') {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoSensitiveFields(value[index], `${path}[${index}]`);
    }
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key) || key.startsWith('_')) {
      throw new Error(`Collection envelope sensitive field forbidden: ${path}.${key}`);
    }
    assertNoSensitiveFields(nested, `${path}.${key}`);
  }
}

function assertExactKeys(record, allowed, label) {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`Collection envelope ${label} field forbidden: ${key}`);
    }
  }
}

function validateConversationRecord(record) {
  const allowed = new Set([
    'conversationId',
    'participantCount',
    'canSendMessage',
    'unreadCount',
    'currentSessionPhase',
    'latestMessageId',
    'latestMessageType',
    'latestMessageAt',
    'platformCreatedAt',
  ]);
  assertExactKeys(record, allowed, 'conversation');
  if (typeof record.conversationId !== 'string' || !/^\d{1,30}$/.test(record.conversationId)) {
    throw new Error('Collection envelope conversation id invalid');
  }
  for (const key of ['participantCount', 'unreadCount']) {
    if (
      record[key] !== null &&
      record[key] !== undefined &&
      (!Number.isSafeInteger(record[key]) || record[key] < 0)
    ) {
      throw new Error(`Collection envelope ${key} invalid`);
    }
  }
  for (const key of ['latestMessageId']) {
    if (record[key] !== null && record[key] !== undefined && !/^\d{1,30}$/.test(record[key])) {
      throw new Error(`Collection envelope ${key} invalid`);
    }
  }
  for (const key of ['latestMessageAt', 'platformCreatedAt']) {
    if (
      record[key] !== null &&
      record[key] !== undefined &&
      !Number.isFinite(Date.parse(record[key]))
    ) {
      throw new Error(`Collection envelope ${key} invalid`);
    }
  }
}

function validateMessageRecord(record) {
  const allowed = new Set([
    'platformMessageId',
    'messageType',
    'direction',
    'senderRole',
    'messageAt',
    'messageIndex',
    'isVisible',
    'explicitOrderId',
    'explicitPackageId',
    'contentSha256',
    'contentLength',
  ]);
  assertExactKeys(record, allowed, 'message');
  for (const key of ['platformMessageId', 'explicitOrderId', 'explicitPackageId']) {
    if (
      record[key] !== null &&
      record[key] !== undefined &&
      !/^\d{1,30}$/.test(record[key])
    ) {
      throw new Error(`Collection envelope ${key} invalid`);
    }
  }
  if (!['buyer', 'shop', 'system', 'unknown'].includes(record.direction)) {
    throw new Error('Collection envelope message direction invalid');
  }
  if (
    record.contentSha256 !== null &&
    record.contentSha256 !== undefined &&
    !SHA256.test(record.contentSha256)
  ) {
    throw new Error('Collection envelope content hash invalid');
  }
  if (!Number.isFinite(Date.parse(record.messageAt))) {
    throw new Error('Collection envelope messageAt invalid');
  }
}

export function createCollectionEnvelope({
  connectorId,
  connectorVersion,
  sourceSystem,
  accountRef,
  operationId,
  endpoint,
  dataset,
  resource = {},
  fetchedAt,
  httpStatus,
  apiCode = null,
  apiMessage = null,
  requestId = null,
  pageNumber = 1,
  nextCursor = null,
  records = [],
  rawBytes,
  envelopeId = crypto.randomUUID(),
}) {
  const raw = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes ?? []);
  const envelope = {
    schemaVersion: 'collection-envelope.v1',
    envelopeId,
    connector: { id: connectorId, version: connectorVersion },
    source: { system: sourceSystem, accountRef: String(accountRef ?? '') },
    operation: { id: operationId, method: 'GET', endpoint },
    dataset,
    resource,
    fetchedAt,
    response: {
      httpStatus,
      apiCode,
      apiMessage: apiMessage === null ? null : String(apiMessage).slice(0, 500),
      requestId: requestId === null ? null : String(requestId).slice(0, 200),
    },
    pagination: { pageNumber, nextCursor },
    raw: {
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
      byteLength: raw.byteLength,
      contentType: 'application/json',
    },
    records,
  };
  validateCollectionEnvelope(envelope, raw);
  return envelope;
}

export function validateCollectionEnvelope(envelope, rawBytes) {
  if (!plainObject(envelope) || envelope.schemaVersion !== 'collection-envelope.v1') {
    throw new Error('Collection envelope schema version invalid');
  }
  const expectedKeys = new Set([
    'schemaVersion',
    'envelopeId',
    'connector',
    'source',
    'operation',
    'dataset',
    'resource',
    'fetchedAt',
    'response',
    'pagination',
    'raw',
    'records',
  ]);
  for (const key of Object.keys(envelope)) {
    if (!expectedKeys.has(key)) {
      throw new Error(`Collection envelope field forbidden: ${key}`);
    }
  }
  if (typeof envelope.envelopeId !== 'string' || !UUID.test(envelope.envelopeId)) {
    throw new Error('Collection envelope id invalid');
  }
  if (
    !plainObject(envelope.connector) ||
    typeof envelope.connector.id !== 'string' ||
    typeof envelope.connector.version !== 'string'
  ) {
    throw new Error('Collection envelope connector invalid');
  }
  if (
    !plainObject(envelope.source) ||
    typeof envelope.source.system !== 'string' ||
    !SYSTEM.test(envelope.source.system) ||
    typeof envelope.source.accountRef !== 'string' ||
    !/^\d{1,30}$/.test(envelope.source.accountRef)
  ) {
    throw new Error('Collection envelope source invalid');
  }
  if (
    !plainObject(envelope.operation) ||
    typeof envelope.operation.id !== 'string' ||
    !OPERATION_ID.test(envelope.operation.id) ||
    envelope.operation.method !== 'GET' ||
    typeof envelope.operation.endpoint !== 'string' ||
    !ENDPOINT.test(envelope.operation.endpoint)
  ) {
    throw new Error('Collection envelope operation invalid or not read-only');
  }
  if (typeof envelope.dataset !== 'string' || !DATASET.test(envelope.dataset)) {
    throw new Error('Collection envelope dataset invalid');
  }
  if (
    !plainObject(envelope.resource) ||
    Object.keys(envelope.resource).some((key) => key !== 'conversationId')
  ) {
    throw new Error('Collection envelope resource invalid');
  }
  if (!Number.isFinite(Date.parse(envelope.fetchedAt))) {
    throw new Error('Collection envelope fetchedAt invalid');
  }
  if (
    !plainObject(envelope.response) ||
    !Number.isInteger(envelope.response.httpStatus) ||
    envelope.response.httpStatus < 100 ||
    envelope.response.httpStatus > 599 ||
    (envelope.response.apiCode !== null &&
      !Number.isInteger(envelope.response.apiCode))
  ) {
    throw new Error('Collection envelope response invalid');
  }
  safeString(envelope.response.apiMessage, 500, 'apiMessage', true);
  safeString(envelope.response.requestId, 200, 'requestId', true);
  if (
    !plainObject(envelope.pagination) ||
    !Number.isSafeInteger(envelope.pagination.pageNumber) ||
    envelope.pagination.pageNumber < 1 ||
    (
      envelope.pagination.nextCursor !== null &&
      (
        typeof envelope.pagination.nextCursor !== 'string' ||
        !CURSOR.test(envelope.pagination.nextCursor)
      )
    )
  ) {
    throw new Error('Collection envelope pagination invalid');
  }
  const raw = Buffer.isBuffer(rawBytes) ? rawBytes : null;
  if (!raw) {
    throw new Error('Collection envelope raw response bytes required');
  }
  if (
    !plainObject(envelope.raw) ||
    typeof envelope.raw.sha256 !== 'string' ||
    !SHA256.test(envelope.raw.sha256) ||
    envelope.raw.byteLength !== raw.byteLength ||
    envelope.raw.contentType !== 'application/json' ||
    crypto.createHash('sha256').update(raw).digest('hex') !== envelope.raw.sha256
  ) {
    throw new Error('Collection envelope raw response binding invalid');
  }
  if (!Array.isArray(envelope.records) || envelope.records.length > 10_000) {
    throw new Error('Collection envelope records invalid');
  }
  assertNoSensitiveFields(envelope.records);
  for (const record of envelope.records) {
    if (!plainObject(record)) {
      throw new Error('Collection envelope record invalid');
    }
    if (envelope.dataset === 'tiktok.customer_service.conversations') {
      validateConversationRecord(record);
    } else if (envelope.dataset === 'tiktok.customer_service.messages') {
      validateMessageRecord(record);
    } else {
      throw new Error('Collection envelope dataset has no record contract');
    }
  }
  return envelope;
}
