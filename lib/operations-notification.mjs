import { CoreDpapiCredentialVault } from './core/dpapi-credential-vault.mjs';

const SAFE_TOKEN = /^[a-z0-9][a-z0-9_.:-]{0,119}$/i;
const SAFE_LABEL = /^[a-z0-9][a-z0-9_.-]{0,119}$/i;
const SEVERITY_RANK = Object.freeze({
  ok: 0,
  warning: 1,
  critical: 2,
});

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeToken(value, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return SAFE_TOKEN.test(trimmed) ? trimmed.slice(0, 120) : fallback;
}

function safeLabel(value, index) {
  if (typeof value === 'string') {
    const normalized = value
      .trim()
      .replaceAll('\\', '/')
      .split('/')
      .pop()
      .replace(/\.json$/i, '')
      .replace(/[^a-z0-9_.-]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120);
    if (SAFE_LABEL.test(normalized)) return normalized;
  }
  return `source-${index + 1}`;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sourceTimestamp(document) {
  for (const key of ['generated_at', 'checked_at', 'checked_at_utc']) {
    const value = document[key];
    if (typeof value !== 'string') continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function checkCounts(checks) {
  if (!plainObject(checks)) {
    return { passed: null, total: null };
  }
  const values = Object.values(checks);
  if (values.length === 0) {
    return { passed: 0, total: 0 };
  }
  return {
    passed: values.filter((value) => value === true).length,
    total: values.length,
  };
}

function classifySeverity(document, { status, declaredBlockerCount }) {
  if (document.ok === false) return 'critical';
  if (
    status !== 'unknown'
    && /(not_ready|failed|failure|critical|blocked)/i.test(status)
  ) {
    return 'critical';
  }
  if (
    declaredBlockerCount > 0
    || /(warning|degraded|partial|declared_blockers)/i.test(status)
  ) {
    return 'warning';
  }
  if (
    document.ok === true
    || /(^ok$|passed|ready|healthy|succeeded|dry_run)/i.test(status)
  ) {
    return 'ok';
  }
  return 'warning';
}

export function deriveOperationalSnapshot(
  document,
  label = `source-${Date.now()}`,
) {
  if (!plainObject(document)) {
    throw new Error('Operations notification input must be a JSON object');
  }
  const status = safeToken(document.status ?? document.mode);
  const checks = checkCounts(document.checks);
  const declaredBlockers = Array.isArray(document.declared_blockers)
    ? document.declared_blockers.length
    : 0;
  return {
    label: safeLabel(label, 0),
    severity: classifySeverity(document, {
      status,
      declaredBlockerCount: declaredBlockers,
    }),
    ok: typeof document.ok === 'boolean' ? document.ok : null,
    status,
    generated_at: sourceTimestamp(document),
    checks_passed: checks.passed,
    checks_total: checks.total,
    declared_blockers: declaredBlockers,
    external_writes: nonNegativeInteger(document.external_writes),
  };
}

function highestSeverity(snapshots) {
  return snapshots.reduce((current, snapshot) => (
    SEVERITY_RANK[snapshot.severity] > SEVERITY_RANK[current]
      ? snapshot.severity
      : current
  ), 'ok');
}

function snapshotLine(snapshot) {
  const details = [];
  if (snapshot.status !== 'unknown') details.push(`status=${snapshot.status}`);
  if (snapshot.checks_total !== null) {
    details.push(`checks=${snapshot.checks_passed}/${snapshot.checks_total}`);
  }
  if (snapshot.declared_blockers > 0) {
    details.push(`declared_blockers=${snapshot.declared_blockers}`);
  }
  if (snapshot.external_writes !== null) {
    details.push(`external_writes=${snapshot.external_writes}`);
  }
  return `${snapshot.label}: ${snapshot.severity.toUpperCase()}${
    details.length > 0 ? ` ${details.join(' ')}` : ''
  }`;
}

export function buildOperationsNotification(
  snapshots,
  {
    now = new Date(),
    maximumSources = 20,
    maximumCharacters = 1800,
  } = {},
) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new Error('At least one operational snapshot is required');
  }
  const normalized = snapshots.slice(0, maximumSources).map((snapshot, index) => ({
    ...snapshot,
    label: safeLabel(snapshot.label, index),
  }));
  const severity = highestSeverity(normalized);
  const timestamp = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Notification time is invalid');
  }
  const countBySeverity = {
    ok: normalized.filter((item) => item.severity === 'ok').length,
    warning: normalized.filter((item) => item.severity === 'warning').length,
    critical: normalized.filter((item) => item.severity === 'critical').length,
  };
  const header = [
    `[TikTok Shop 系统运维][${severity.toUpperCase()}]`,
    `时间: ${timestamp.toISOString()}`,
    `来源: ${normalized.length}; ok=${countBySeverity.ok}, warning=${countBySeverity.warning}, critical=${countBySeverity.critical}`,
  ];
  const omitted = snapshots.length > normalized.length
    ? [`其余 ${snapshots.length - normalized.length} 个来源已省略`]
    : [];
  const text = [...header, ...normalized.map(snapshotLine), ...omitted]
    .join('\n')
    .slice(0, maximumCharacters);
  return {
    schema_version: 1,
    severity,
    title: `TikTok Shop 系统运维：${severity}`,
    text,
    source_count: snapshots.length,
    included_source_count: normalized.length,
    counts: countBySeverity,
    generated_at: timestamp.toISOString(),
  };
}

export function createWebhookSender({
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Webhook sender requires fetch');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    throw new Error('Webhook timeout must be between 100 and 60000 ms');
  }
  return async function sendWebhook(webhookUrl, notification) {
    let url;
    try {
      url = new URL(webhookUrl);
    } catch {
      throw new Error('WEBHOOK_CONFIGURATION_INVALID');
    }
    if (!['https:', 'http:'].includes(url.protocol)) {
      throw new Error('WEBHOOK_CONFIGURATION_INVALID');
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: notification.title,
          severity: notification.severity,
          text: notification.text,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error('WEBHOOK_DELIVERY_FAILED');
    }
    if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
      throw new Error('WEBHOOK_DELIVERY_REJECTED');
    }
    await response.body?.cancel?.().catch(() => {});
    return {
      delivered: true,
      http_status: response.status,
      automatic_retry: false,
    };
  };
}

export function resolveOperationsWebhook({
  environment = process.env,
  secretName = 'operations-webhook',
  vault = new CoreDpapiCredentialVault(),
} = {}) {
  const environmentValue = environment.TIKTOK_SHOP_OPERATIONS_WEBHOOK;
  if (typeof environmentValue === 'string' && environmentValue.trim().length > 0) {
    return {
      configured: true,
      source: 'environment',
      webhook_url: environmentValue.trim(),
    };
  }
  if (vault.has(secretName)) {
    const value = vault.getSecret(secretName);
    if (typeof value === 'string' && value.trim().length > 0) {
      return {
        configured: true,
        source: 'dpapi_vault',
        webhook_url: value.trim(),
      };
    }
  }
  return {
    configured: false,
    source: 'none',
    webhook_url: null,
  };
}
