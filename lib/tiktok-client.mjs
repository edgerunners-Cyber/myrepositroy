import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { storeResponseObject } from './object-store.mjs';
import {
  getAppCredentials,
  getValidToken,
  getValidTokenForAccount,
} from '../scripts/token-manager.mjs';

const baseUrl = 'https://open-api.tiktokglobalshop.com';
const retryHttpStatuses = new Set([429, 500, 502, 503, 504]);
const retryApiCodes = new Set([102000, 102001, 103000, 103001, 103002, 103003]);
const rateLimitApiCodes = new Set([36009002]);
const invalidTokenCodes = new Set([105000, 105001]);
const refreshWindowMs = 24 * 60 * 60 * 1000;
const minimumRequestIntervalMs = 220;
const maximumRateLimitIntervalMs = 1_000;
const rateLimitRecoverySuccesses = 25;
const maximumSingleRetryWaitMs = 30_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRateLimitResponse(httpStatus, apiCode) {
  return Number(httpStatus) === 429 || rateLimitApiCodes.has(Number(apiCode));
}

function isRetryableResponse(httpStatus, apiCode) {
  return (
    retryHttpStatuses.has(Number(httpStatus)) ||
    retryApiCodes.has(Number(apiCode)) ||
    isRateLimitResponse(httpStatus, apiCode)
  );
}

function signRequest({ path, query, appSecret, body = '' }) {
  const keys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  let base = path;
  for (const key of keys) {
    base += `${key}${query[key]}`;
  }
  base += body;
  const input = `${appSecret}${base}${appSecret}`;
  return crypto.createHmac('sha256', appSecret).update(input).digest('hex');
}

function safeMessage(value) {
  return String(value ?? '').slice(0, 500);
}

function safeBody(body) {
  if (body === undefined) {
    return undefined;
  }
  return body;
}

function parseRetryAfter(value, nowMs = Date.now()) {
  const normalized = String(value ?? '').trim();
  if (!normalized) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(normalized)) {
    return Math.ceil(Number(normalized) * 1000);
  }
  const retryAt = Date.parse(normalized);
  if (!Number.isFinite(retryAt)) {
    return null;
  }
  return Math.max(0, retryAt - nowMs);
}

function jitteredBackoff({
  attempt,
  baseMs = 750,
  maximumMs = 15_000,
  random = Math.random,
}) {
  const exponential = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), maximumMs);
  const jitter = Math.min(1, Math.max(0, Number(random())));
  return Math.ceil(exponential * (0.5 + jitter * 0.5));
}

export class TikTokShopClient {
  constructor({
    region = 'SG',
    defaultVersion,
    retries = 4,
    tokenLocation = 'header',
    minimumIntervalMs = minimumRequestIntervalMs,
    shopId = null,
    accountId = null,
  } = {}) {
    this.region = String(region).toUpperCase();
    if (shopId !== null && !/^\d{6,30}$/.test(String(shopId))) {
      throw new Error('TikTok shop id invalid');
    }
    this.shopId = shopId === null ? null : String(shopId);
    if (
      accountId !== null
      && !new RegExp(`^${this.region}(?::\\d{6,30})?$`).test(
        String(accountId),
      )
    ) {
      throw new Error('TikTok token account invalid');
    }
    this.accountId = accountId === null ? null : String(accountId);
    this.defaultVersion = defaultVersion;
    this.retries = retries;
    this.tokenLocation = tokenLocation;
    this.minimumIntervalMs = minimumIntervalMs;
    this.initialMinimumIntervalMs = minimumIntervalMs;
    this.credentials = getAppCredentials();
    this.token = null;
    this.expiresAtMs = 0;
    this.tokenPromise = null;
    this.lastRequestStartedAt = 0;
    this.nextRequestAt = 0;
    this.rateLimitRecoverySuccesses = 0;
    this.stats = {
      retries: 0,
      rateLimitRetries: 0,
      transportRetries: 0,
      tokenRefreshRetries: 0,
      retryAfterHonored: 0,
      rateLimitRecoveries: 0,
    };
  }

  async getToken(force = false) {
    if (
      !force &&
      this.token &&
      this.expiresAtMs - Date.now() > refreshWindowMs
    ) {
      return this.token;
    }
    if (!this.tokenPromise) {
      this.tokenPromise = (
        this.accountId === null
          ? getValidToken(
            this.region,
            this.shopId === null
              ? { force }
              : { force, shopId: this.shopId },
          )
          : getValidTokenForAccount(this.accountId, { force })
      )
        .then((result) => {
          this.token = result.token.access_token;
          this.expiresAtMs = Date.parse(result.expiresAtUtc);
          return this.token;
        })
        .finally(() => {
          this.tokenPromise = null;
        });
    }
    return this.tokenPromise;
  }

  async throttle() {
    const now = performance.now();
    const scheduledAt = Math.max(now, this.nextRequestAt);
    this.nextRequestAt = scheduledAt + this.minimumIntervalMs;
    const remaining = scheduledAt - now;
    if (remaining > 0) await wait(remaining);
    this.lastRequestStartedAt = performance.now();
  }

  async request({
    endpoint,
    method = 'GET',
    query = {},
    body,
    version = this.defaultVersion,
    runId,
    source,
    storeRaw = true,
    returnRawBytes = false,
  }) {
    const normalizedMethod = String(method).toUpperCase();
    if (!['GET', 'POST'].includes(normalizedMethod)) {
      throw new Error(`Unsupported read method: ${normalizedMethod}`);
    }
    const outboundBody = safeBody(body);
    const serializedBody =
      outboundBody === undefined ? '' : JSON.stringify(outboundBody);
    let forceRefresh = false;

    for (let attempt = 1; attempt <= this.retries + 1; attempt += 1) {
      const accessToken =
        this.tokenLocation === 'none'
          ? null
          : await this.getToken(forceRefresh);
      forceRefresh = false;
      const timestamp = Math.floor(Date.now() / 1000);
      const signedQuery = {};
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
          signedQuery[key] = String(value);
        }
      }
      signedQuery.app_key = this.credentials.appKey;
      signedQuery.timestamp = String(timestamp);
      if (version !== undefined && version !== null) {
        signedQuery.version = String(version);
      }
      signedQuery.sign = signRequest({
        path: endpoint,
        query: signedQuery,
        appSecret: this.credentials.appSecret,
        body: serializedBody,
      });
      if (this.tokenLocation === 'query') {
        signedQuery.access_token = accessToken;
      }

      const url = new URL(endpoint, baseUrl);
      for (const [key, value] of Object.entries(signedQuery)) {
        url.searchParams.set(key, value);
      }

      const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      if (this.tokenLocation === 'header') {
        headers['x-tts-access-token'] = accessToken;
      }
      const requestOptions = {
        method: normalizedMethod,
        headers,
        signal: AbortSignal.timeout(60_000),
      };
      if (outboundBody !== undefined) {
        requestOptions.body = serializedBody;
      }

      await this.throttle();
      const startedAt = performance.now();
      const fetchedAtUtc = new Date().toISOString();
      let response;
      let bytes;
      let payload;
      try {
        response = await fetch(url, requestOptions);
        bytes = Buffer.from(await response.arrayBuffer());
        try {
          payload = JSON.parse(bytes.toString('utf8'));
        } catch {
          payload = null;
        }
      } catch (error) {
        if (attempt > this.retries) {
          throw new Error(
            `${normalizedMethod} ${endpoint}: transport=${error?.name || 'request_failed'}`,
          );
        }
        this.stats.retries += 1;
        this.stats.transportRetries += 1;
        await wait(jitteredBackoff({
          attempt,
          baseMs: 600,
        }));
        continue;
      }

      const durationMs = Math.round(performance.now() - startedAt);
      const apiCode = payload?.code ?? null;
      let stored = null;
      if (storeRaw) {
        stored = storeResponseObject({
          bytes,
          endpoint,
          method: normalizedMethod,
          query: signedQuery,
          body: outboundBody,
          httpStatus: response.status,
          apiCode,
          apiMessage: safeMessage(payload?.message),
          requestId: payload?.request_id ?? response.headers.get('x-tts-request-id'),
          fetchedAtUtc,
          durationMs,
          attempt,
          runId,
          region: this.region,
          shopId: query.shop_id ?? null,
          source,
        });
      }

      if (invalidTokenCodes.has(apiCode) && attempt <= this.retries) {
        forceRefresh = true;
        this.stats.retries += 1;
        this.stats.tokenRefreshRetries += 1;
        await wait(300);
        continue;
      }

      if (isRetryableResponse(response.status, apiCode) && attempt <= this.retries) {
        const retryAfterMs = parseRetryAfter(
          response.headers.get('retry-after'),
        );
        if (
          retryAfterMs !== null &&
          retryAfterMs > maximumSingleRetryWaitMs
        ) {
          const error = new Error(
            `${normalizedMethod} ${endpoint}: http=${response.status} code=${apiCode ?? 'none'} retry_after_ms=${retryAfterMs}`,
          );
          error.httpStatus = response.status;
          error.apiCode = apiCode;
          error.retryAfterMs = retryAfterMs;
          error.storedObject = stored;
          this.nextRequestAt = Math.max(
            this.nextRequestAt,
            performance.now() + retryAfterMs,
          );
          throw error;
        }
        const delay = retryAfterMs !== null
          ? retryAfterMs
          : jitteredBackoff({ attempt });
        const throttled = isRateLimitResponse(response.status, apiCode);
        this.stats.retries += 1;
        if (retryAfterMs !== null) {
          this.stats.retryAfterHonored += 1;
        }
        if (throttled) {
          this.stats.rateLimitRetries += 1;
          this.rateLimitRecoverySuccesses = 0;
          this.minimumIntervalMs = Math.min(
            maximumRateLimitIntervalMs,
            Math.ceil(this.minimumIntervalMs * 1.5),
          );
        }
        this.nextRequestAt = Math.max(
          this.nextRequestAt,
          performance.now() + delay,
        );
        await wait(delay);
        continue;
      }

      if (!response.ok || apiCode !== 0) {
        const error = new Error(
          `${normalizedMethod} ${endpoint}: http=${response.status} code=${apiCode ?? 'none'} message=${safeMessage(payload?.message) || 'non-JSON or empty response'} request_id=${payload?.request_id ?? 'none'}`,
        );
        error.httpStatus = response.status;
        error.apiCode = apiCode;
        error.requestId = payload?.request_id ?? null;
        error.storedObject = stored;
        throw error;
      }

      if (this.minimumIntervalMs > this.initialMinimumIntervalMs) {
        this.rateLimitRecoverySuccesses += 1;
        if (this.rateLimitRecoverySuccesses >= rateLimitRecoverySuccesses) {
          this.minimumIntervalMs = Math.max(
            this.initialMinimumIntervalMs,
            Math.floor(this.minimumIntervalMs * 0.9),
          );
          this.rateLimitRecoverySuccesses = 0;
          this.stats.rateLimitRecoveries += 1;
        }
      }

      return {
        payload,
        rawBytes: returnRawBytes ? bytes : undefined,
        storedObject: stored,
        httpStatus: response.status,
        durationMs,
      };
    }

    throw new Error(`${normalizedMethod} ${endpoint}: retry limit reached`);
  }
}

export const _private = {
  signRequest,
  parseRetryAfter,
  jitteredBackoff,
  rateLimitApiCodes,
  retryHttpStatuses,
  isRateLimitResponse,
  isRetryableResponse,
};
