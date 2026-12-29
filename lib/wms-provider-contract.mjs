import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PROVIDER_CODE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const OPERATION_ID_PATTERN = /^[a-z][a-z0-9_.-]{2,127}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const SUPPORTED_TRANSPORTS = new Set(['rest', 'streamable_http_mcp']);
const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{2,127}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, label, errors) {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${label}: non-empty string required`);
    return false;
  }
  return true;
}

function validateEndpoint(endpoint, label, errors, { operationIdRequired = true } = {}) {
  if (!isPlainObject(endpoint)) {
    errors.push(`${label}: object required`);
    return;
  }
  if (operationIdRequired) {
    requireString(endpoint.operationId, `${label}.operationId`, errors);
  }
  if (
    typeof endpoint.operationId === 'string' &&
    !OPERATION_ID_PATTERN.test(endpoint.operationId)
  ) {
    errors.push(`${label}.operationId: invalid format`);
  }
  if (!ALLOWED_HTTP_METHODS.has(endpoint.method)) {
    errors.push(`${label}.method: unsupported method`);
  }
  if (requireString(endpoint.path, `${label}.path`, errors)) {
    if (
      !endpoint.path.startsWith('/') ||
      endpoint.path.includes('?') ||
      endpoint.path.includes('#') ||
      endpoint.path.includes('//') ||
      endpoint.path.includes('\\') ||
      endpoint.path.includes('..') ||
      /%2f/i.test(endpoint.path)
    ) {
      errors.push(`${label}.path: unsafe or non-path value`);
    }
    if (!/^(?:\/[A-Za-z0-9._-]+|\/\{[a-z][a-z0-9_]*\})+$/.test(endpoint.path)) {
      errors.push(`${label}.path: only literal segments and {parameter} allowed`);
    }
  }
}

function validateHttpsUrl(value, label, errors) {
  if (!requireString(value, label, errors)) {
    return;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    errors.push(`${label}: invalid URL`);
    return;
  }
  if (url.protocol !== 'https:') {
    errors.push(`${label}: HTTPS required`);
  }
  if (url.username || url.password || url.search || url.hash) {
    errors.push(`${label}: credentials, query and fragment forbidden`);
  }
}

export function validateProviderManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return ['manifest: object required'];
  }
  if (manifest.schemaVersion !== 1) {
    errors.push('schemaVersion: expected 1');
  }
  if (
    requireString(manifest.providerCode, 'providerCode', errors) &&
    !PROVIDER_CODE_PATTERN.test(manifest.providerCode)
  ) {
    errors.push('providerCode: invalid format');
  }
  requireString(manifest.adapterVersion, 'adapterVersion', errors);
  requireString(manifest.displayName, 'displayName', errors);

  if (!isPlainObject(manifest.service)) {
    errors.push('service: object required');
  } else {
    validateHttpsUrl(manifest.service.baseUrl, 'service.baseUrl', errors);
    if (manifest.service.readOnlyOnly !== true) {
      errors.push('service.readOnlyOnly: must be true');
    }
    const transport = manifest.service.transport ?? 'rest';
    if (!SUPPORTED_TRANSPORTS.has(transport)) {
      errors.push('service.transport: unsupported');
    }
    if (transport === 'streamable_http_mcp') {
      validateEndpoint({
        operationId: 'service.mcp',
        method: 'POST',
        path: manifest.service.mcpPath,
      }, 'service.mcpPath', errors);
    }
  }
  const transport = manifest.service?.transport ?? 'rest';

  const endpointIds = new Set();
  const businessEndpoints = Array.isArray(manifest.businessEndpoints)
    ? manifest.businessEndpoints
    : [];
  if (businessEndpoints.length === 0) {
    errors.push('businessEndpoints: at least one read endpoint required');
  }
  businessEndpoints.forEach((endpoint, index) => {
    validateEndpoint(endpoint, `businessEndpoints[${index}]`, errors);
    if (transport === 'streamable_http_mcp') {
      if (endpoint?.method !== 'POST') {
        errors.push(
          `businessEndpoints[${index}].method: POST required for MCP transport`,
        );
      }
      if (endpoint?.path !== manifest.service?.mcpPath) {
        errors.push(
          `businessEndpoints[${index}].path: must match service.mcpPath`,
        );
      }
      if (
        typeof endpoint?.toolName !== 'string'
        || !TOOL_NAME_PATTERN.test(endpoint.toolName)
      ) {
        errors.push(
          `businessEndpoints[${index}].toolName: valid MCP tool name required`,
        );
      }
    } else if (endpoint?.method !== 'GET') {
      errors.push(`businessEndpoints[${index}].method: only GET allowed`);
    }
    if (isPlainObject(endpoint) && endpoint.operationId) {
      if (endpointIds.has(endpoint.operationId)) {
        errors.push(`businessEndpoints[${index}].operationId: duplicate`);
      }
      endpointIds.add(endpoint.operationId);
    }
  });

  const prohibited = Array.isArray(manifest.prohibitedEndpoints)
    ? manifest.prohibitedEndpoints
    : [];
  prohibited.forEach((endpoint, index) => {
    validateEndpoint(endpoint, `prohibitedEndpoints[${index}]`, errors, {
      operationIdRequired: false,
    });
    requireString(
      endpoint?.reason,
      `prohibitedEndpoints[${index}].reason`,
      errors,
    );
  });

  for (const endpoint of businessEndpoints) {
    const conflict = prohibited.find(
      (item) =>
        item.method === endpoint.method &&
        item.path === endpoint.path,
    );
    if (conflict) {
      errors.push(
        `endpoint conflict: ${endpoint.method} ${endpoint.path} is allowed and prohibited`,
      );
    }
  }

  if (transport === 'streamable_http_mcp') {
    const readOnlyTools = Array.isArray(manifest.readOnlyTools)
      ? manifest.readOnlyTools
      : [];
    if (readOnlyTools.length === 0) {
      errors.push('readOnlyTools: at least one MCP tool required');
    }
    if (
      readOnlyTools.some(
        (tool) => typeof tool !== 'string' || !TOOL_NAME_PATTERN.test(tool),
      )
    ) {
      errors.push('readOnlyTools: tool name invalid');
    }
    if (new Set(readOnlyTools).size !== readOnlyTools.length) {
      errors.push('readOnlyTools: duplicate tool');
    }
    const prohibitedTools = Array.isArray(manifest.prohibitedTools)
      ? manifest.prohibitedTools
      : [];
    if (
      prohibitedTools.some(
        (tool) => typeof tool !== 'string' || !TOOL_NAME_PATTERN.test(tool),
      )
    ) {
      errors.push('prohibitedTools: tool name invalid');
    }
    if (new Set(prohibitedTools).size !== prohibitedTools.length) {
      errors.push('prohibitedTools: duplicate tool');
    }
    if (prohibitedTools.some((tool) => readOnlyTools.includes(tool))) {
      errors.push('readOnlyTools: overlaps prohibitedTools');
    }
    const readOnlyDirectTools = Array.isArray(manifest.readOnlyDirectTools)
      ? manifest.readOnlyDirectTools
      : [];
    if (
      readOnlyDirectTools.some(
        (tool) => typeof tool !== 'string' || !TOOL_NAME_PATTERN.test(tool),
      )
    ) {
      errors.push('readOnlyDirectTools: tool name invalid');
    }
    if (new Set(readOnlyDirectTools).size !== readOnlyDirectTools.length) {
      errors.push('readOnlyDirectTools: duplicate tool');
    }
    if (
      readOnlyDirectTools.some(
        (tool) =>
          readOnlyTools.includes(tool) || prohibitedTools.includes(tool),
      )
    ) {
      errors.push('readOnlyDirectTools: overlaps another tool list');
    }
    if (
      businessEndpoints.some(
        (endpoint) => !readOnlyTools.includes(endpoint?.toolName),
      )
    ) {
      errors.push('businessEndpoints.toolName: must be allowlisted');
    }
  }

  const datasets = isPlainObject(manifest.datasets)
    ? Object.entries(manifest.datasets)
    : [];
  if (datasets.length === 0) {
    errors.push('datasets: at least one dataset required');
  }
  for (const [dataset, definition] of datasets) {
    if (!isPlainObject(definition)) {
      errors.push(`datasets.${dataset}: object required`);
      continue;
    }
    if (!endpointIds.has(definition.listOperationId)) {
      errors.push(`datasets.${dataset}.listOperationId: unknown operation`);
    }
    if (
      definition.detailOperationId !== null &&
      definition.detailOperationId !== undefined &&
      !endpointIds.has(definition.detailOperationId)
    ) {
      errors.push(`datasets.${dataset}.detailOperationId: unknown operation`);
    }
    if (!['none', 'page', 'cursor'].includes(definition.paginationMode)) {
      errors.push(`datasets.${dataset}.paginationMode: unsupported`);
    }
    if (definition.paginationMode === 'page') {
      const pageLimit = definition.pageLimit;
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1) {
        errors.push(`datasets.${dataset}.pageLimit: positive integer required`);
      }
    }
  }

  if (isPlainObject(manifest.documentation)) {
    for (const key of ['documentationUrl', 'openApiUrl', 'changelogUrl']) {
      if (manifest.documentation[key] !== null) {
        validateHttpsUrl(
          manifest.documentation[key],
          `documentation.${key}`,
          errors,
        );
      }
    }
    if (
      manifest.documentation.documentSha256 !== null &&
      !SHA256_PATTERN.test(manifest.documentation.documentSha256)
    ) {
      errors.push('documentation.documentSha256: SHA-256 required');
    }
  } else {
    errors.push('documentation: object required');
  }

  const rateLimit = manifest.rateLimit;
  if (!isPlainObject(rateLimit)) {
    errors.push('rateLimit: object required');
  } else {
    for (const key of ['requestsPerMinute', 'maxConcurrency', 'maximumRetryAttempts']) {
      if (!Number.isSafeInteger(rateLimit[key]) || rateLimit[key] < 1) {
        errors.push(`rateLimit.${key}: positive integer required`);
      }
    }
  }

  if (!isPlainObject(manifest.webhooks)) {
    errors.push('webhooks: object required');
  } else {
    requireString(
      manifest.webhooks.signatureHeader,
      'webhooks.signatureHeader',
      errors,
    );
    if (
      !Number.isSafeInteger(manifest.webhooks.acknowledgeWithinSeconds) ||
      manifest.webhooks.acknowledgeWithinSeconds < 1 ||
      manifest.webhooks.acknowledgeWithinSeconds > 10
    ) {
      errors.push(
        'webhooks.acknowledgeWithinSeconds: integer from 1 to 10 required',
      );
    }
    const events = Array.isArray(manifest.webhooks.events)
      ? manifest.webhooks.events
      : [];
    if (new Set(events).size !== events.length) {
      errors.push('webhooks.events: duplicate event');
    }
  }
  return errors;
}

export function normalizeOperationPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new Error('Operation path must start with /');
  }
  if (
    value.includes('?') ||
    value.includes('#') ||
    value.includes('//') ||
    value.includes('\\') ||
    value.includes('..') ||
    /%2f|%5c/i.test(value)
  ) {
    throw new Error('Unsafe operation path');
  }
  return value;
}

function pathMatches(pattern, actual) {
  const expected = pattern.split('/').filter(Boolean);
  const received = actual.split('/').filter(Boolean);
  if (expected.length !== received.length) {
    return false;
  }
  return expected.every(
    (segment, index) =>
      (/^\{[a-z][a-z0-9_]*\}$/.test(segment)
        ? received[index].length > 0
        : segment === received[index]),
  );
}

export function isProviderRequestAllowed(
  manifest,
  { purpose, method, path: requestPath },
) {
  const normalizedMethod = String(method || '').toUpperCase();
  let normalizedPath;
  try {
    normalizedPath = normalizeOperationPath(requestPath);
  } catch {
    return false;
  }
  const collection =
    purpose === 'business'
      ? manifest.businessEndpoints
      : purpose === 'authentication'
        ? manifest.authentication?.tokenEndpoints
        : [];
  if (!Array.isArray(collection)) {
    return false;
  }
  const allowed = collection.some(
    (endpoint) =>
      endpoint.method === normalizedMethod &&
      pathMatches(endpoint.path, normalizedPath),
  );
  if (!allowed) {
    return false;
  }
  const prohibited = Array.isArray(manifest.prohibitedEndpoints)
    ? manifest.prohibitedEndpoints
    : [];
  return !prohibited.some(
    (endpoint) =>
      endpoint.method === normalizedMethod &&
      pathMatches(endpoint.path, normalizedPath),
  );
}

function normalizeCanonicalValue(value, seen) {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Canonical JSON does not allow non-finite numbers');
    }
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Canonical JSON does not allow invalid dates');
    }
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error('Canonical JSON does not allow cycles');
    }
    seen.add(value);
    const result = value.map((item) => normalizeCanonicalValue(item, seen));
    seen.delete(value);
    return result;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new Error('Canonical JSON does not allow cycles');
    }
    seen.add(value);
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) {
        throw new Error('Canonical JSON does not allow undefined values');
      }
      result[key] = normalizeCanonicalValue(value[key], seen);
    }
    seen.delete(value);
    return result;
  }
  throw new Error(`Unsupported canonical JSON value: ${typeof value}`);
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeCanonicalValue(value, new Set()));
}

export function stableHash(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function externalRecordKey({
  providerCode,
  sourceAccountId,
  dataset,
  externalId,
}) {
  for (const [label, value] of Object.entries({
    providerCode,
    sourceAccountId,
    dataset,
    externalId,
  })) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${label}: non-empty string required`);
    }
  }
  return JSON.stringify([
    providerCode,
    sourceAccountId,
    dataset,
    externalId,
  ]);
}

export function loadProviderManifests(providerRoot) {
  if (!fs.existsSync(providerRoot)) {
    return [];
  }
  return fs
    .readdirSync(providerRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => {
      const manifestPath = path.join(providerRoot, entry.name);
      return {
        manifestPath,
        manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
      };
    })
    .sort((left, right) => left.manifestPath.localeCompare(right.manifestPath));
}
