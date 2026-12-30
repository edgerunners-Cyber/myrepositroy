import crypto from 'node:crypto';

const APP_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const TABLE_ID = /^[A-Za-z0-9_-]{3,128}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{3,128}$/;
const FIELD_NAME = /^[A-Za-z0-9_\u3400-\u9fff -]{1,120}$/;
const FORBIDDEN_FIELD =
  /^(?:access[\s_-]?token|refresh[\s_-]?token|token|app[\s_-]?secret|customer[\s_-]?secret|api[\s_-]?key|secret|password|cookie|authorization|credential|credentials)$/i;
const MAXIMUM_RESPONSE_BYTES = 16 * 1024 * 1024;

function checked(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Feishu Bitable ${label} invalid`);
  }
  return value;
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function safeRecordItem(item) {
  if (
    !plainObject(item)
    || typeof item.record_id !== 'string'
    || !RECORD_ID.test(item.record_id)
    || !plainObject(item.fields)
  ) {
    throw new Error('Feishu Bitable record invalid');
  }
  return {
    recordId: item.record_id,
    fields: item.fields,
    createdTime: Number.isFinite(item.created_time) ? item.created_time : null,
    lastModifiedTime: Number.isFinite(item.last_modified_time)
      ? item.last_modified_time
      : null,
  };
}

function assertSafeWriteFields(fields) {
  if (!plainObject(fields) || Object.keys(fields).length === 0) {
    throw new Error('Feishu Bitable write fields invalid');
  }
  for (const [name, value] of Object.entries(fields)) {
    if (!FIELD_NAME.test(name) || FORBIDDEN_FIELD.test(name)) {
      throw new Error(`Feishu Bitable write field forbidden: ${name}`);
    }
    if (value === undefined || typeof value === 'bigint') {
      throw new Error(`Feishu Bitable write value unsupported: ${name}`);
    }
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(response, attempt) {
  const header = response?.headers?.get?.('retry-after');
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  return Math.min(500 * 2 ** attempt, 8_000);
}

export function feishuRecordSnapshotSha256(record) {
  const normalized = {
    record_id: checked(record?.recordId, RECORD_ID, 'record id'),
    fields: record?.fields,
    last_modified_time: Number.isFinite(record?.lastModifiedTime)
      ? record.lastModifiedTime
      : null,
  };
  const canonical = JSON.stringify(normalized, (_, value) => {
    if (!plainObject(value)) return value;
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, value[key]]),
    );
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class FeishuBitableConnector {
  constructor({
    appToken,
    tableId,
    accessTokenProvider,
    baseUrl = 'https://open.feishu.cn',
    fetchImpl = fetch,
    timeoutMs = 20_000,
    maximumAttempts = 3,
    sleepImpl = sleep,
  } = {}) {
    this.appToken = checked(appToken, APP_TOKEN, 'app token');
    this.tableId = checked(tableId, TABLE_ID, 'table id');
    if (typeof accessTokenProvider !== 'function') {
      throw new Error('Feishu Bitable access token provider required');
    }
    this.accessTokenProvider = accessTokenProvider;
    const parsedBase = new URL(baseUrl);
    if (parsedBase.protocol !== 'https:') {
      throw new Error('Feishu Bitable base URL must use HTTPS');
    }
    this.baseUrl = parsedBase.origin;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maximumAttempts = maximumAttempts;
    this.sleepImpl = sleepImpl;
  }

  recordsUrl() {
    return `${this.baseUrl}/open-apis/bitable/v1/apps/${
      encodeURIComponent(this.appToken)
    }/tables/${encodeURIComponent(this.tableId)}/records`;
  }

  async requestJson(url, options, { retryRead = true } = {}) {
    let attempt = 0;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response;
      let bytes;
      try {
        response = await this.fetchImpl(url, {
          ...options,
          redirect: 'error',
          signal: controller.signal,
        });
        bytes = Buffer.from(await response.arrayBuffer());
      } catch {
        if (retryRead && attempt + 1 < this.maximumAttempts) {
          attempt += 1;
          await this.sleepImpl(Math.min(500 * 2 ** (attempt - 1), 8_000));
          continue;
        }
        throw new Error(retryRead
          ? 'Feishu Bitable read failed'
          : 'FEISHU_WRITE_OUTCOME_UNKNOWN');
      } finally {
        clearTimeout(timer);
      }
      if (bytes.byteLength > MAXIMUM_RESPONSE_BYTES) {
        throw new Error('Feishu Bitable response too large');
      }
      if (
        retryRead
        && (response.status === 429 || response.status >= 500)
        && attempt + 1 < this.maximumAttempts
      ) {
        attempt += 1;
        await this.sleepImpl(retryDelay(response, attempt - 1));
        continue;
      }
      let json;
      try {
        json = bytes.byteLength > 0
          ? JSON.parse(bytes.toString('utf8'))
          : null;
      } catch {
        throw new Error(retryRead
          ? 'Feishu Bitable response is not JSON'
          : 'FEISHU_WRITE_OUTCOME_UNKNOWN');
      }
      if (!response.ok || json?.code !== 0) {
        if (!retryRead && (response.status >= 500 || response.status === 408)) {
          throw new Error('FEISHU_WRITE_OUTCOME_UNKNOWN');
        }
        throw new Error(`Feishu Bitable request rejected: HTTP ${response.status}`);
      }
      return json;
    }
  }

  async listRecords({ viewId = null, filter = null, pageSize = 500 } = {}) {
    if (
      !Number.isSafeInteger(pageSize)
      || pageSize < 1
      || pageSize > 500
    ) {
      throw new Error('Feishu Bitable page size invalid');
    }
    if (viewId !== null) checked(viewId, TABLE_ID, 'view id');
    if (filter !== null && typeof filter !== 'string') {
      throw new Error('Feishu Bitable filter invalid');
    }
    const records = [];
    let pageToken = null;
    let page = 0;
    for (;;) {
      page += 1;
      if (page > 1000) throw new Error('Feishu Bitable pagination limit exceeded');
      const token = await this.accessTokenProvider();
      if (typeof token !== 'string' || token.length < 8) {
        throw new Error('Feishu Bitable access token invalid');
      }
      const url = new URL(this.recordsUrl());
      url.searchParams.set('page_size', String(pageSize));
      if (pageToken) url.searchParams.set('page_token', pageToken);
      if (viewId) url.searchParams.set('view_id', viewId);
      if (filter) url.searchParams.set('filter', filter);
      let json;
      try {
        json = await this.requestJson(url, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
        });
      } catch (error) {
        if (/HTTP 401/u.test(error?.message ?? '')) {
          const refreshed = await this.accessTokenProvider();
          if (typeof refreshed !== 'string' || refreshed.length < 8) {
            throw new Error('Feishu Bitable access token refresh failed');
          }
          json = await this.requestJson(url, {
            method: 'GET',
            headers: {
              authorization: `Bearer ${refreshed}`,
              accept: 'application/json',
            },
          });
        } else {
          throw error;
        }
      }
      const data = json?.data;
      const items = Array.isArray(data?.items) ? data.items : [];
      records.push(...items.map(safeRecordItem));
      if (data?.has_more !== true) break;
      if (typeof data.page_token !== 'string' || !data.page_token) {
        throw new Error('Feishu Bitable continuation token missing');
      }
      pageToken = data.page_token;
    }
    return records;
  }

  async updateRecord(recordId, fields) {
    checked(recordId, RECORD_ID, 'record id');
    assertSafeWriteFields(fields);
    const token = await this.accessTokenProvider();
    if (typeof token !== 'string' || token.length < 8) {
      throw new Error('Feishu Bitable access token invalid');
    }
    const url = `${this.recordsUrl()}/${encodeURIComponent(recordId)}`;
    const json = await this.requestJson(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ fields }),
    }, { retryRead: false });
    return {
      recordId: String(json?.data?.record?.record_id ?? recordId),
      updated: true,
      automaticRetry: false,
    };
  }
}
