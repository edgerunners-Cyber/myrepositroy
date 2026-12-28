export const TRACKING_TERMINAL_PACKAGE_STATUSES = [
  'COMPLETED',
  'CANCELLED',
];

function timestampSeconds(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (value instanceof Date) {
    const milliseconds = value.getTime();
    return Number.isFinite(milliseconds)
      ? Math.floor(milliseconds / 1000)
      : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    return Math.floor(value > 1_000_000_000_000 ? value / 1000 : value);
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return Math.floor(
      numeric > 1_000_000_000_000 ? numeric / 1000 : numeric,
    );
  }
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    ? Math.floor(milliseconds / 1000)
    : null;
}

export function trackingRefreshReason({
  collectionStatus,
  lastAttemptAt,
  lastSuccessAt,
  packageFingerprint,
  lastPackageFingerprint,
  packageActive,
  now,
  refreshActiveSeconds,
  refreshTerminalSeconds,
  failedRetrySeconds,
}) {
  const nowEpoch = timestampSeconds(now);
  const attemptEpoch = timestampSeconds(lastAttemptAt);
  const successEpoch = timestampSeconds(lastSuccessAt);
  if (nowEpoch === null) {
    throw new Error('now must be a valid timestamp');
  }
  if (!collectionStatus) {
    return 'uncollected';
  }
  if (collectionStatus === 'failed') {
    return attemptEpoch === null ||
      nowEpoch - attemptEpoch >= failedRetrySeconds
      ? 'failed_retry'
      : null;
  }
  if (collectionStatus === 'unsupported') {
    return packageFingerprint !== null &&
      packageFingerprint !== lastPackageFingerprint
      ? 'unsupported_package_changed'
      : null;
  }
  if (!['succeeded', 'empty'].includes(collectionStatus)) {
    return null;
  }
  if (
    packageFingerprint !== null &&
    packageFingerprint !== lastPackageFingerprint
  ) {
    return 'package_changed';
  }
  if (successEpoch === null) {
    return packageActive === false ? 'terminal_refresh' : 'active_refresh';
  }
  const interval = packageActive === false
    ? refreshTerminalSeconds
    : refreshActiveSeconds;
  if (nowEpoch - successEpoch < interval) {
    return null;
  }
  return packageActive === false
    ? 'terminal_refresh'
    : 'active_refresh';
}

export function parseTrackingCollectorOptions(argv = []) {
  const values = new Map();
  for (const argument of argv) {
    if (!argument.startsWith('--') || !argument.includes('=')) {
      throw new Error(`Unsupported collector argument: ${argument}`);
    }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator);
    values.set(name, argument.slice(separator + 1));
  }
  const allowed = new Set([
    'limit',
    'interval-ms',
    'concurrency',
    'refresh-active-hours',
    'refresh-terminal-hours',
    'failed-retry-minutes',
  ]);
  const unknown = [...values.keys()].filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new Error(`Unsupported collector arguments: ${unknown.join(', ')}`);
  }
  const integer = (name, fallback, { minimum, maximum = Number.MAX_SAFE_INTEGER }) => {
    const raw = values.get(name);
    if (raw === undefined) {
      return fallback;
    }
    const number = Number(raw);
    if (
      !Number.isSafeInteger(number) ||
      number < minimum ||
      number > maximum
    ) {
      throw new Error(
        `--${name} must be an integer from ${minimum} to ${maximum}`,
      );
    }
    return number;
  };
  const limitRaw = values.get('limit');
  let limit = null;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error('--limit must be a positive integer');
    }
  }
  const intervalMs = Number(values.get('interval-ms') ?? '25');
  if (!Number.isFinite(intervalMs) || intervalMs < 20) {
    throw new Error('--interval-ms must be at least 20');
  }
  return {
    limit,
    intervalMs,
    concurrency: integer('concurrency', 32, { minimum: 1, maximum: 32 }),
    refreshActiveSeconds: integer(
      'refresh-active-hours',
      6,
      { minimum: 1 },
    ) * 3600,
    refreshTerminalSeconds: integer(
      'refresh-terminal-hours',
      168,
      { minimum: 1 },
    ) * 3600,
    failedRetrySeconds: integer(
      'failed-retry-minutes',
      60,
      { minimum: 1 },
    ) * 60,
  };
}
