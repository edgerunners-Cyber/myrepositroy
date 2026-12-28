import crypto from 'node:crypto';

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,79}$/;
const DEFAULT_FAILURE_CODE = 'PARQUET_OPERATION_FAILED';

export function safeFailureEvidence(
  error,
  fallbackCode = DEFAULT_FAILURE_CODE,
) {
  const candidate = typeof error?.code === 'string' ? error.code : null;
  const safeFallback = SAFE_ERROR_CODE.test(fallbackCode ?? '')
    ? fallbackCode
    : DEFAULT_FAILURE_CODE;
  return {
    code: candidate && SAFE_ERROR_CODE.test(candidate)
      ? candidate
      : safeFallback,
    fingerprint: crypto
      .createHash('sha256')
      .update(String(error?.message ?? error ?? ''))
      .digest('hex')
      .slice(0, 16),
  };
}

export function codedError(code, message) {
  if (!SAFE_ERROR_CODE.test(code ?? '')) {
    throw new Error('Safe failure code is invalid');
  }
  return Object.assign(new Error(message), { code });
}
