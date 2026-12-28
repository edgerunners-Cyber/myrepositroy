const REDACTED_KEYS = new Set([
  'address',
  'address_detail',
  'address_line1',
  'address_line2',
  'address_line3',
  'address_line4',
  'buyer_avatar',
  'buyer_email',
  'buyer_message',
  'buyer_nickname',
  'buyer_user_id',
  'cpf',
  'cpf_name',
  'email',
  'first_name',
  'first_name_local_script',
  'full_address',
  'last_name',
  'last_name_local_script',
  'phone_number',
  'postal_code',
  'recipient_address',
  'seller_note',
  'tracking_number',
  'user_id',
]);

export function isRedactedKey(key) {
  return REDACTED_KEYS.has(key);
}

export function sanitizeOrderForCore(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeOrderForCore);
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (!REDACTED_KEYS.has(key)) {
        result[key] = sanitizeOrderForCore(item);
      }
    }
    return result;
  }
  return value;
}
