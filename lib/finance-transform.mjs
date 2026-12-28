const sensitiveFinanceKey =
  /(bank.?account|account.?number|iban|swift.?code|access.?token|app.?secret|password)/i;

export function sanitizeFinancePayload(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFinancePayload(item));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (sensitiveFinanceKey.test(key)) {
      continue;
    }
    result[key] = sanitizeFinancePayload(item);
  }
  return result;
}
