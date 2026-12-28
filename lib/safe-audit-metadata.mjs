import { assertNoCredentialFields } from './control-plane-contracts.mjs';

const MAX_BYTES = 4_096;
const UNSAFE_TEXT =
  /@|https?:\/\/|(?:^|[^a-z0-9])(?:signature|token)\s*=|bearer\s+/i;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && (
      Object.getPrototypeOf(value) === Object.prototype
      || Object.getPrototypeOf(value) === null
    );
}

function assertJsonValue(value, path, seen) {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${path} must contain finite numbers only`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${path} contains a circular value`);
    seen.add(value);
    value.forEach((item, index) => {
      assertJsonValue(item, `${path}[${index}]`, seen);
    });
    seen.delete(value);
    return;
  }
  if (!plainObject(value)) {
    throw new Error(`${path} must contain JSON values only`);
  }
  if (seen.has(value)) throw new Error(`${path} contains a circular value`);
  seen.add(value);
  for (const [key, nested] of Object.entries(value)) {
    assertJsonValue(nested, `${path}.${key}`, seen);
  }
  seen.delete(value);
}

export function assertSafeAuditMetadata(
  value,
  label = 'Audit metadata',
) {
  if (!plainObject(value)) {
    throw new Error(`${label} must be an object`);
  }
  assertJsonValue(value, label, new WeakSet());
  assertNoCredentialFields(value, label);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error(`${label} must be JSON serializable`);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BYTES) {
    throw new Error(`${label} too large`);
  }
  if (UNSAFE_TEXT.test(serialized)) {
    throw new Error(`${label} contains unsafe text`);
  }
  return value;
}
