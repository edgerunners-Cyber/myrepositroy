import { isProviderRequestAllowed } from '../../wms-provider-contract.mjs';

const ALLOWED_QUERY = {
  'boostware.merchant.get': new Set(),
  'boostware.warehouse.list': new Set(),
  'boostware.product.search': new Set(['keyword', 'page', 'limit']),
  'boostware.product.get': new Set(),
  'boostware.asn.search': new Set(['keyword', 'page', 'limit']),
  'boostware.asn.get': new Set(),
  'boostware.order.search': new Set([
    'keyword',
    'page',
    'limit',
    'fromDate',
    'toDate',
  ]),
  'boostware.order.get': new Set(),
  'boostware.return.search': new Set(['keyword', 'page', 'limit']),
  'boostware.return.get': new Set(),
};

const QUERY_LIMIT_BY_OPERATION = {
  'boostware.product.search': 100,
  'boostware.asn.search': 10,
  'boostware.order.search': 100,
  'boostware.return.search': 100,
};

export class WmsRemoteError extends Error {
  constructor(message, {
    status = null,
    retryable = false,
    code = null,
    cause = null,
  } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WmsRemoteError';
    this.status = status;
    this.retryable = retryable;
    this.code = code;
  }
}

function operationFor(manifest, operationId) {
  return manifest.businessEndpoints.find(
    (endpoint) => endpoint.operationId === operationId,
  );
}

function pathMatchesTemplate(template, actual) {
  const expected = template.split('/').filter(Boolean);
  const received = actual.split('/').filter(Boolean);
  return (
    expected.length === received.length &&
    expected.every(
      (segment, index) =>
        /^\{[a-z][a-z0-9_]*\}$/.test(segment)
          ? received[index].length > 0
          : segment === received[index],
    )
  );
}

export function buildOperationPath(manifest, operationId, parameters = {}) {
  const endpoint = operationFor(manifest, operationId);
  if (!endpoint) {
    throw new Error('WMS operation not in manifest');
  }
  const names = [...endpoint.path.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map(
    (match) => match[1],
  );
  const allowed = new Set(names);
  for (const key of Object.keys(parameters)) {
    if (!allowed.has(key)) {
      throw new Error(`WMS path parameter forbidden: ${key}`);
    }
    if (
      typeof parameters[key] !== 'string' ||
      !parameters[key].trim() ||
      parameters[key].length > 200 ||
      parameters[key].includes('/') ||
      parameters[key].includes('\\') ||
      parameters[key].includes('..')
    ) {
      throw new Error(`WMS path parameter invalid: ${key}`);
    }
  }
  const path = endpoint.path.replace(
    /\{([a-z][a-z0-9_]*)\}/g,
    (_, name) => {
      if (!Object.hasOwn(parameters, name)) {
        throw new Error(`WMS path parameter missing: ${name}`);
      }
      return encodeURIComponent(parameters[name]);
    },
  );
  if (path.includes('?') || path.includes('#')) {
    throw new Error('WMS operation path forbidden');
  }
  return path;
}

export function validateQuery(operationId, query = {}) {
  const allowed = ALLOWED_QUERY[operationId];
  if (!allowed) {
    throw new Error('WMS operation has no query policy');
  }
  const limitMaximum = QUERY_LIMIT_BY_OPERATION[operationId] ?? 100;
  const entries = Object.entries(query);
  for (const [key, value] of entries) {
    if (!allowed.has(key)) {
      throw new Error(`WMS query parameter forbidden: ${key}`);
    }
    if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
      throw new Error(`WMS query parameter must be scalar: ${key}`);
    }
    if (key === 'page') {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error('WMS page must be a positive integer');
      }
    } else if (key === 'limit') {
      if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > limitMaximum
      ) {
        throw new Error(
          `WMS limit must be between 1 and ${limitMaximum}`,
        );
      }
    } else if (value !== null && value !== undefined && String(value).length > 200) {
      throw new Error(`WMS query parameter too long: ${key}`);
    }
  }
  return Object.fromEntries(
    entries
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .map(([key, value]) => [key, String(value)]),
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WmsConcurrencyGate {
  constructor(maximum) {
    this.maximum = maximum;
    this.active = 0;
    this.waiters = [];
  }

  async run(work) {
    if (this.active >= this.maximum) {
      await new Promise((resolve) => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await work();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

function retryAfterMs(value, nowMs) {
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.min(date - nowMs, 60_000));
}

export function createFetchTokenTransport({
  manifest,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  maximumResponseBytes = 1_048_576,
  clock = () => Date.now(),
  sleepImpl = sleep,
}) {
  return async ({ path: tokenPath, body }) => {
    if (
      !['/token/connect', '/token/refresh-token'].includes(tokenPath) ||
      !isProviderRequestAllowed(manifest, {
        purpose: 'authentication',
        method: 'POST',
        path: tokenPath,
      })
    ) {
      throw new Error('WMS token endpoint forbidden');
    }
    const maximumRetries = manifest.rateLimit.maximumRetryAttempts;
    let attempt = 0;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(
          `${manifest.service.baseUrl}${tokenPath}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
            redirect: 'error',
          },
        );
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength > maximumResponseBytes) {
          throw new WmsRemoteError('WMS token response too large');
        }
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          const error = new WmsRemoteError(
            `WMS token request failed: HTTP ${response.status}`,
            {
              status: response.status,
              retryable,
              code: retryable ? 'WMS_RETRYABLE_HTTP' : 'WMS_AUTH_REJECTED',
            },
          );
          if (retryable && attempt < maximumRetries) {
            const header = response.headers.get(
              manifest.rateLimit.retryAfterHeader,
            );
            const delay =
              retryAfterMs(header, clock()) ??
              Math.min(250 * 2 ** attempt, 8_000);
            attempt += 1;
            await sleepImpl(delay);
            continue;
          }
          throw error;
        }
        let parsed;
        try {
          parsed = JSON.parse(bytes.toString('utf8'));
        } catch (error) {
          throw new WmsRemoteError('WMS token response is not valid JSON', {
            code: 'WMS_INVALID_JSON',
            cause: error,
          });
        }
        const payload =
          parsed?.data && typeof parsed.data === 'object'
            ? parsed.data
            : parsed;
        if (!payload?.accessToken) {
          throw new WmsRemoteError(
            'WMS token response missing accessToken',
            { code: 'WMS_INVALID_TOKEN_RESPONSE' },
          );
        }
        return payload;
      } catch (error) {
        if (error?.name === 'AbortError') {
          const timeoutError = new WmsRemoteError('WMS token request timeout', {
            retryable: true,
            code: 'WMS_TIMEOUT',
            cause: error,
          });
          if (attempt < maximumRetries) {
            attempt += 1;
            await sleepImpl(Math.min(250 * 2 ** attempt, 8_000));
            continue;
          }
          throw timeoutError;
        }
        if (
          error instanceof WmsRemoteError &&
          !(error.retryable && attempt < maximumRetries)
        ) {
          throw error;
        }
        if (error instanceof WmsRemoteError) {
          attempt += 1;
          await sleepImpl(Math.min(250 * 2 ** attempt, 8_000));
          continue;
        }
        const networkError = new WmsRemoteError(
          'WMS token request failed',
          {
            retryable: true,
            code: 'WMS_NETWORK_ERROR',
            cause: error,
          },
        );
        if (attempt < maximumRetries) {
          attempt += 1;
          await sleepImpl(Math.min(250 * 2 ** attempt, 8_000));
          continue;
        }
        throw networkError;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

export class WmsHttpClient {
  constructor({
    manifest,
    tokenManager,
    fetchImpl = fetch,
    clock = () => Date.now(),
    sleepImpl = sleep,
    timeoutMs = 15_000,
    maximumResponseBytes = 10_485_760,
  }) {
    this.manifest = manifest;
    this.tokenManager = tokenManager;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.sleep = sleepImpl;
    this.timeoutMs = timeoutMs;
    this.maximumResponseBytes = maximumResponseBytes;
    this.gate = new WmsConcurrencyGate(manifest.rateLimit.maxConcurrency);
  }

  async requestBusiness({
    method = 'GET',
    operationId,
    path: suppliedPath,
    parameters = {},
    query = {},
  }) {
    const endpoint = operationFor(this.manifest, operationId);
    if (!endpoint) {
      throw new Error('WMS operation not in manifest');
    }
    let path;
    if (suppliedPath !== undefined && Object.keys(parameters).length > 0) {
      throw new Error('WMS path and parameters cannot both be supplied');
    }
    if (suppliedPath !== undefined) {
      if (!pathMatchesTemplate(endpoint.path, suppliedPath)) {
        throw new Error('WMS path does not match operation');
      }
      path = suppliedPath;
    } else {
      path = buildOperationPath(this.manifest, operationId, parameters);
    }
    if (
      String(method).toUpperCase() !== 'GET' ||
      endpoint.method !== 'GET' ||
      !isProviderRequestAllowed(this.manifest, {
        purpose: 'business',
        method,
        path,
      })
    ) {
      throw new Error('WMS business request forbidden');
    }
    const safeQuery = validateQuery(operationId, query);
    const url = new URL(`${this.manifest.service.baseUrl}${path}`);
    for (const [key, value] of Object.entries(safeQuery)) {
      url.searchParams.set(key, value);
    }

    let token = await this.tokenManager.getAccessToken();
    let unauthorizedRetried = false;
    let retries = 0;
    for (;;) {
      let result;
      try {
        result = await this.gate.run(async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          try {
            let response;
            try {
              response = await this.fetchImpl(url, {
                method: 'GET',
                headers: {
                  authorization: `Bearer ${token}`,
                  accept: 'application/json',
                },
                signal: controller.signal,
                redirect: 'error',
              });
            } catch (error) {
              if (error?.name === 'AbortError') {
                throw new WmsRemoteError('WMS request timeout', {
                  retryable: true,
                  code: 'WMS_TIMEOUT',
                  cause: error,
                });
              }
              throw new WmsRemoteError('WMS request failed', {
                retryable: true,
                code: 'WMS_NETWORK_ERROR',
                cause: error,
              });
            }
            const declaredLength = Number(
              response.headers.get('content-length'),
            );
            if (
              Number.isFinite(declaredLength) &&
              declaredLength > this.maximumResponseBytes
            ) {
              throw new WmsRemoteError(
                'WMS response exceeds configured limit',
                { status: response.status, code: 'WMS_RESPONSE_TOO_LARGE' },
              );
            }
            let bytes;
            try {
              bytes = Buffer.from(await response.arrayBuffer());
            } catch (error) {
              if (error?.name === 'AbortError') {
                throw new WmsRemoteError('WMS request timeout', {
                  retryable: true,
                  code: 'WMS_TIMEOUT',
                  cause: error,
                });
              }
              throw new WmsRemoteError('WMS response read failed', {
                retryable: true,
                code: 'WMS_NETWORK_ERROR',
                cause: error,
              });
            }
            if (bytes.byteLength > this.maximumResponseBytes) {
              throw new WmsRemoteError(
                'WMS response exceeds configured limit',
                { status: response.status, code: 'WMS_RESPONSE_TOO_LARGE' },
              );
            }
            return { response, bytes };
          } finally {
            clearTimeout(timer);
          }
        });
      } catch (error) {
        if (
          error instanceof WmsRemoteError &&
          error.retryable &&
          retries < this.manifest.rateLimit.maximumRetryAttempts
        ) {
          retries += 1;
          await this.sleep(Math.min(250 * 2 ** (retries - 1), 8_000));
          continue;
        }
        throw error;
      }
      const { response, bytes } = result;
      if (response.status === 401 && !unauthorizedRetried) {
        unauthorizedRetried = true;
        token = await this.tokenManager.forceRefresh();
        continue;
      }
      if (
        (response.status === 429 || response.status >= 500) &&
        retries < this.manifest.rateLimit.maximumRetryAttempts
      ) {
        const retryHeader =
          response.headers.get(this.manifest.rateLimit.retryAfterHeader);
        const delay =
          retryAfterMs(retryHeader, this.clock()) ??
          Math.min(250 * 2 ** retries, 8_000);
        retries += 1;
        await this.sleep(delay);
        continue;
      }
      let json = null;
      if (bytes.byteLength > 0) {
        try {
          json = JSON.parse(bytes.toString('utf8'));
        } catch (error) {
          if (response.ok) {
            throw new WmsRemoteError('WMS response is not valid JSON', {
              status: response.status,
              code: 'WMS_INVALID_JSON',
              cause: error,
            });
          }
        }
      }
      if (!response.ok) {
        throw new WmsRemoteError(
          `WMS request failed: HTTP ${response.status}`,
          {
            status: response.status,
            retryable: response.status === 429 || response.status >= 500,
            code: response.status === 401 ? 'WMS_UNAUTHORIZED' : 'WMS_HTTP_ERROR',
          },
        );
      }
      return {
        bytes,
        json,
        status: response.status,
        operationId,
        sourceEndpoint: `boostware:${operationId}`,
        fetchedAt: new Date(this.clock()).toISOString(),
      };
    }
  }

}
