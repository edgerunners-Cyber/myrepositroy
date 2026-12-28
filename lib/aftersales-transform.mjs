const restrictedKey =
  /(?:^|_)(?:address|tracking_number|tracking_id|tracking_no|buyer_id|buyer_ids|buyer_username|buyer_nickname|buyer_name|buyer_email|buyer_phone|recipient_name|recipient_phone|phone_number|email|bank_account|account_number|iban|swift_code|access_token|refresh_token|app_secret|password)$/i;

export function isAfterSalesRestrictedKey(key) {
  return restrictedKey.test(String(key));
}

export function sanitizeAfterSalesPayload(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAfterSalesPayload(item));
  }
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [key, item] of Object.entries(value)) {
      if (!isAfterSalesRestrictedKey(key)) {
        clean[key] = sanitizeAfterSalesPayload(item);
      }
    }
    return clean;
  }
  return value;
}

export function firstObject(value) {
  return Array.isArray(value) && value[0] && typeof value[0] === 'object'
    ? value[0]
    : {};
}
