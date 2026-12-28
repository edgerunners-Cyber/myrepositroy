const COLLECTION_EXPECTED_DATASETS = Object.freeze({
  'shop.sg.customer_conversations': 'tiktok.customer_service.conversations',
  'shop.sg.customer_messages': 'tiktok.customer_service.messages',
});

const COLLECTION_PAYLOAD_FIELDS = Object.freeze({
  'tiktok.customer_service.conversations': new Set([
    'participant_count',
    'can_send_message',
    'unread_count',
    'current_session_phase',
    'latest_message_id',
    'latest_message_type',
    'latest_message_at',
    'platform_created_at',
  ]),
  'tiktok.customer_service.messages': new Set([
    'message_type',
    'direction',
    'sender_role',
    'message_at',
    'message_index',
    'is_visible',
    'explicit_order_id',
    'explicit_package_id',
    'content_sha256',
    'content_length',
  ]),
});

const FORBIDDEN_COLLECTION_PAYLOAD_KEYS = new Set([
  'content',
  'text',
  'body',
  'plaintext',
  'message',
  'buymessage',
  'buyermessage',
  'sellermessage',
  'attachments',
  'attachment',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'authorization',
  'password',
  'phone',
  'phonenumber',
  'email',
  'address',
  'nickname',
  'name',
]);

function expectedCollectionDataset(streamKeyOrDataset) {
  return COLLECTION_EXPECTED_DATASETS[streamKeyOrDataset] ??
    (Object.values(COLLECTION_EXPECTED_DATASETS).includes(streamKeyOrDataset)
      ? streamKeyOrDataset
      : null);
}

function normalizedPayloadKey(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isPlainPayloadObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function collectForbiddenPayloadKeys(value, codes, forbiddenCode) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectForbiddenPayloadKeys(item, codes, forbiddenCode);
    }
    return;
  }
  if (!isPlainPayloadObject(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_COLLECTION_PAYLOAD_KEYS.has(normalizedPayloadKey(key))) {
      codes.add(forbiddenCode);
    }
    collectForbiddenPayloadKeys(nested, codes, forbiddenCode);
  }
}

export function validateCollectionPayload(streamKeyOrDataset, payload) {
  const dataset = expectedCollectionDataset(streamKeyOrDataset);
  if (!dataset) {
    throw new Error('Unsupported customer-service collection dataset');
  }
  const allowed = COLLECTION_PAYLOAD_FIELDS[dataset];
  const forbiddenCode =
    dataset === 'tiktok.customer_service.conversations'
      ? 'collection_metadata_field_forbidden'
      : 'collection_message_content_forbidden';
  const codes = new Set();
  if (!isPlainPayloadObject(payload)) {
    codes.add(forbiddenCode);
    return { ok: false, codes: [...codes] };
  }
  for (const [key, value] of Object.entries(payload)) {
    if (!allowed.has(key)) {
      codes.add(forbiddenCode);
    }
    if (FORBIDDEN_COLLECTION_PAYLOAD_KEYS.has(normalizedPayloadKey(key))) {
      codes.add(forbiddenCode);
    }
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      codes.add(forbiddenCode);
      collectForbiddenPayloadKeys(value, codes, forbiddenCode);
    }
  }
  return { ok: codes.size === 0, codes: [...codes].sort() };
}
