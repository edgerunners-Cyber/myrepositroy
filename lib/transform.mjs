import crypto from 'node:crypto';

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
  return `{${entries.join(',')}}`;
}

export function recordHash(value) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(value))
    .digest('hex');
}

export function epochSecondsToDate(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const date = new Date(numeric * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function decimalOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const text = String(value).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) {
    return null;
  }
  return text;
}

export function integerOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

export function booleanOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

export function textOrNull(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value);
}
