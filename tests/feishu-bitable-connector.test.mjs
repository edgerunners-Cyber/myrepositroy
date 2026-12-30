import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FeishuBitableConnector,
  feishuRecordSnapshotSha256,
} from '../workflow-platform/feishu-bitable-connector.mjs';

function connector(fetchImpl, overrides = {}) {
  return new FeishuBitableConnector({
    appToken: 'app-token-12345',
    tableId: 'tblWorkflow',
    accessTokenProvider: async () => 'tenant-token-value',
    fetchImpl,
    sleepImpl: async () => {},
    ...overrides,
  });
}

test('Feishu connector reads all pages and preserves record identity', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('page_token=next')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [{
              record_id: 'rec-002',
              fields: { 'Shop Code': 'CNSGCBCPLLCV', Workflow: 'auto_listing' },
              last_modified_time: 2,
            }],
          },
        })),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => Buffer.from(JSON.stringify({
        code: 0,
        data: {
          has_more: true,
          page_token: 'next',
          items: [{
            record_id: 'rec-001',
            fields: { 'Shop Code': 'CNSGCBCPLLCV', Workflow: 'auto_listing' },
            last_modified_time: 1,
          }],
        },
      })),
    };
  };
  const records = await connector(fakeFetch).listRecords();
  assert.deepEqual(records.map((item) => item.recordId), ['rec-001', 'rec-002']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.authorization, 'Bearer tenant-token-value');
  assert.equal(
    calls[1].url.includes('page_token=next'),
    true,
  );
  assert.notEqual(
    feishuRecordSnapshotSha256(records[0]),
    feishuRecordSnapshotSha256(records[1]),
  );
});

test('Feishu record hash changes when fields or revision change', () => {
  const base = {
    recordId: 'rec-001',
    fields: { A: 1, B: 2 },
    lastModifiedTime: 10,
  };
  assert.equal(
    feishuRecordSnapshotSha256(base),
    feishuRecordSnapshotSha256({
      recordId: 'rec-001',
      fields: { B: 2, A: 1 },
      lastModifiedTime: 10,
    }),
  );
  assert.notEqual(
    feishuRecordSnapshotSha256(base),
    feishuRecordSnapshotSha256({ ...base, lastModifiedTime: 11 }),
  );
});

test('Feishu write updates by record id and never retries unknown write outcome', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 503,
      headers: new Headers(),
      arrayBuffer: async () => Buffer.from('{}'),
    };
  };
  await assert.rejects(
    () => connector(fakeFetch).updateRecord('rec-001', { 'Request State': 'queued' }),
    /FEISHU_WRITE_OUTCOME_UNKNOWN/u,
  );
  assert.equal(calls, 1);
});

test('Feishu write rejects credential fields', async () => {
  await assert.rejects(
    () => connector(async () => {
      throw new Error('network must not run');
    }).updateRecord('rec-001', {
      access_token: 'must-not-write',
    }),
    /write field forbidden/u,
  );
});

test('Feishu reads refresh token once after an unauthorized response', async () => {
  let tokens = 0;
  let requests = 0;
  const fakeFetch = async () => {
    requests += 1;
    if (requests === 1) {
      return {
        ok: false,
        status: 401,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify({
          code: 99991663,
          msg: 'invalid token',
        })),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => Buffer.from(JSON.stringify({
        code: 0,
        data: { has_more: false, items: [] },
      })),
    };
  };
  const records = await connector(fakeFetch, {
    accessTokenProvider: async () => {
      tokens += 1;
      return `tenant-token-${tokens}`;
    },
  }).listRecords();
  assert.deepEqual(records, []);
  assert.equal(tokens, 2);
  assert.equal(requests, 2);
});
