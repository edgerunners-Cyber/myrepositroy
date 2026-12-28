import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { CollectionIngestionService } from '../lib/collection-ingestion.mjs';
import {
  CustomerServiceSyncCoordinator,
  TikTokCustomerServiceConnector,
} from '../connectors/tiktok/customer-service.mjs';
import {
  finalCollectionStatus,
  parseCollectorOptions,
  resolveSelectedAuthorizedShop,
  runCustomerServiceCollection,
  safeFailureEvidence,
} from '../scripts/collect-customer-service.mjs';

const SHOP_ID = '8647084055408379024';
const SHOP_CIPHER = 'TEST-CIPHER-ONLY';

function pageEnvelope(records, nextCursor, resource = {}) {
  return {
    records,
    resource,
    pagination: { nextCursor },
  };
}

function readResponse(payload, endpoint = '/customer_service/202309') {
  return {
    endpoint,
    payload,
    rawBytes: Buffer.from(JSON.stringify(payload)),
    httpStatus: 200,
  };
}

test('conversation request uses the audited standard page shape', async () => {
  const requests = [];
  const connector = new TikTokCustomerServiceConnector({
    readClient: {
      async requestPage(input) {
        requests.push(input);
        return readResponse({
          code: 0,
          data: {
            conversations: [{
              id: '123',
              participant_count: 2,
              create_time: 1_800_000_000,
            }],
            next_page_token: null,
          },
        });
      },
    },
    clock: () => new Date('2026-12-24T00:00:00Z'),
  });
  const page = await connector.fetchConversationsPage({
    shopId: SHOP_ID,
    shopCipher: SHOP_CIPHER,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].operationId, 'customer_service.conversations.list');
  assert.deepEqual(requests[0].query, {
    shop_cipher: SHOP_CIPHER,
    page_size: 20,
    locale: 'zh-CN',
    need_session_id: true,
    need_session_info: true,
  });
  assert.equal(page.envelope.records.length, 1);
  assert.equal(page.envelope.records[0].conversationId, '123');
});

test('forbidden conversation content is rejected before persistence', async () => {
  const rawBytes = Buffer.from(JSON.stringify({
    conversations: [{
      id: '123',
      participant_count: 2,
      content: 'must-never-enter-storage',
    }],
  }));
  const envelope = {
    schemaVersion: 'collection-envelope.v1',
    envelopeId: crypto.randomUUID(),
    connector: { id: 'tiktok-shop', version: 'v1' },
    source: { system: 'tiktok_shop', accountRef: SHOP_ID },
    operation: {
      id: 'customer_service.conversations.list',
      method: 'GET',
      endpoint: '/customer_service/202309',
    },
    dataset: 'tiktok.customer_service.conversations',
    resource: {},
    fetchedAt: '2026-12-28T00:00:00.000Z',
    response: {
      httpStatus: 200,
      apiCode: 0,
      apiMessage: null,
      requestId: null,
    },
    pagination: { pageNumber: 1, nextCursor: null },
    raw: {
      sha256: crypto.createHash('sha256').update(rawBytes).digest('hex'),
      byteLength: rawBytes.byteLength,
      contentType: 'application/json',
    },
    records: [{
      conversationId: '123',
      participantCount: 2,
      content: 'must-never-enter-storage',
    }],
  };
  const queries = [];
  let saveCalls = 0;
  const service = new CollectionIngestionService({
    pool: {
      async query(sql) {
        queries.push(sql);
        return { rows: [], rowCount: 1 };
      },
      async connect() {
        throw new Error('database write must not start');
      },
    },
    encryptedStore: {
      async save() {
        saveCalls += 1;
      },
    },
  });
  await assert.rejects(
    () => service.ingestPage(envelope, rawBytes),
    /sensitive field forbidden/,
  );
  assert.equal(saveCalls, 0);
  assert.equal(
    queries.some((sql) => sql.includes('meta.collection_page')),
    false,
  );
});

test('message request keeps plaintext disabled and uses DESC create_time', async () => {
  const requests = [];
  const connector = new TikTokCustomerServiceConnector({
    readClient: {
      async requestPage(input) {
        requests.push(input);
        return readResponse({
          code: 0,
          data: {
            messages: [{
              id: '456',
              type: 'TEXT',
              create_time: 1_800_000_000,
              sender: { role: 'BUYER' },
              content: JSON.stringify({ text: 'must-never-be-projected' }),
            }],
            next_page_token: null,
          },
        });
      },
    },
  });
  const page = await connector.fetchMessagesPage({
    shopId: SHOP_ID,
    shopCipher: SHOP_CIPHER,
    conversationId: '123',
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].query, {
    shop_cipher: SHOP_CIPHER,
    page_size: 10,
    locale: 'zh-CN',
    sort_order: 'DESC',
    sort_field: 'create_time',
    need_data: true,
    need_plaintext: false,
    time_zone: 'UTC',
  });
  assert.equal(
    Object.hasOwn(page.envelope.records[0], 'content'),
    false,
  );
  assert.equal(
    JSON.stringify(page.envelope.records).includes('must-never-be-projected'),
    false,
  );
});

test('incremental sync stops after the first page containing existing rows', async () => {
  let calls = 0;
  const coordinator = new CustomerServiceSyncCoordinator({
    connector: {
      async fetchMessagesPage() {
        calls += 1;
        return {
          envelope: pageEnvelope([], 'next-page'),
          rawBytes: Buffer.from('{}'),
        };
      },
    },
    ingestion: {
      async ingestPage() {
        return {
          accepted: true,
          inserted: 0,
          updated: 0,
          invalid: 0,
          sawExisting: true,
        };
      },
    },
  });
  const result = await coordinator.syncMessages({
    shopId: SHOP_ID,
    shopCipher: SHOP_CIPHER,
    conversationId: '123',
  });
  assert.equal(calls, 1);
  assert.equal(result.pages, 1);
});

test('message pagination rejects a repeated cursor', async () => {
  let calls = 0;
  const coordinator = new CustomerServiceSyncCoordinator({
    connector: {
      async fetchMessagesPage() {
        calls += 1;
        return {
          envelope: pageEnvelope([], 'same-cursor'),
          rawBytes: Buffer.from('{}'),
        };
      },
    },
    ingestion: {
      async ingestPage() {
        return {
          accepted: true,
          inserted: 0,
          updated: 0,
          invalid: 0,
          sawExisting: false,
        };
      },
    },
  });
  await assert.rejects(
    () => coordinator.syncMessages({
      shopId: SHOP_ID,
      shopCipher: SHOP_CIPHER,
      conversationId: '123',
    }),
    /repeated cursor/,
  );
  assert.equal(calls, 2);
});

test('one conversation failure is recorded and remains visible in summary', async () => {
  const syncCalls = [];
  const coordinator = new CustomerServiceSyncCoordinator({
    connector: {
      async fetchConversationsPage() {
        return {
          envelope: pageEnvelope([{ conversationId: '111' }, { conversationId: '222' }]),
          rawBytes: Buffer.from('{}'),
        };
      },
      async fetchMessagesPage({ conversationId }) {
        if (conversationId === '111') throw new Error('synthetic failure');
        return {
          envelope: pageEnvelope([], null, { conversationId }),
          rawBytes: Buffer.from('{}'),
        };
      },
    },
    ingestion: {
      async ingestPage() {
        return {
          accepted: true,
          inserted: 2,
          updated: 0,
          invalid: 0,
          sawExisting: false,
        };
      },
      async recordConversationSync(input) {
        syncCalls.push(input);
      },
    },
  });
  const summary = await coordinator.syncShop({
    shopId: SHOP_ID,
    shopCipher: SHOP_CIPHER,
  });
  assert.equal(summary.failures, 1);
  assert.equal(summary.conversations, 2);
  assert.equal(summary.messagesInserted, 2);
  assert.deepEqual(syncCalls, [
    {
      shopId: SHOP_ID,
      conversationId: '111',
      success: false,
      errorCode: 'customer_service_messages_sync_failed',
    },
    {
      shopId: SHOP_ID,
      conversationId: '222',
      success: true,
    },
  ]);
});

test('a rejected message page throws instead of becoming a successful sync', async () => {
  const coordinator = new CustomerServiceSyncCoordinator({
    connector: {
      async fetchMessagesPage() {
        return {
          envelope: pageEnvelope([], null),
          rawBytes: Buffer.from('{}'),
        };
      },
    },
    ingestion: {
      async ingestPage() {
        return {
          accepted: false,
          rejectionCode: 'api_code_not_success',
          inserted: 0,
          updated: 0,
          invalid: 0,
          sawExisting: false,
        };
      },
    },
  });
  await assert.rejects(
    () => coordinator.syncMessages({
      shopId: SHOP_ID,
      shopCipher: SHOP_CIPHER,
      conversationId: '123',
    }),
    /page rejected: api_code_not_success/,
  );
});

test('collector options validate supported flags and keep SG as the default', () => {
  assert.deepEqual(parseCollectorOptions([]), {
    region: 'SG',
    shopId: null,
    maxConversations: null,
    maxMessagePages: 200,
  });
  assert.deepEqual(
    parseCollectorOptions([
      '--shop-id=8647084055408379024',
      '--max-conversations', '5',
      '--max-message-pages=12',
    ]),
    {
      region: 'SG',
      shopId: SHOP_ID,
      maxConversations: 5,
      maxMessagePages: 12,
    },
  );
  assert.throws(() => parseCollectorOptions(['--shop-id=bad']), /shop ID/);
  assert.throws(() => parseCollectorOptions(['--unknown=1']), /Unsupported/);
  assert.throws(
    () => parseCollectorOptions(['--max-message-pages=1', '--max-message-pages=2']),
    /Duplicate/,
  );
});

test('shop resolution refuses zero or multiple candidates', async () => {
  await assert.rejects(
    () => resolveSelectedAuthorizedShop({
      async query() {
        return { rowCount: 0, rows: [] };
      },
    }),
    /No matching/,
  );
  await assert.rejects(
    () => resolveSelectedAuthorizedShop({
      async query() {
        return {
          rowCount: 2,
          rows: [{ shop_id: '1' }, { shop_id: '2' }],
        };
      },
    }),
    /Multiple/,
  );
  const resolved = await resolveSelectedAuthorizedShop({
    async query(sql, params) {
      assert.match(sql, /selected/);
      assert.match(sql, /authorized/);
      assert.deepEqual(params, ['SG', SHOP_ID]);
      return {
        rowCount: 1,
        rows: [{ shop_id: SHOP_ID, shop_cipher: SHOP_CIPHER }],
      };
    },
  }, { shopId: SHOP_ID });
  assert.equal(resolved.shop_id, SHOP_ID);
});

test('status mapping is explicit for success, partial and failed runs', () => {
  assert.equal(finalCollectionStatus({ failures: 0 }), 'succeeded');
  assert.equal(finalCollectionStatus({ failures: 1 }), 'partial');
  assert.equal(finalCollectionStatus({ failures: 0 }, true), 'failed');
});

test('collector shares one run id, writes final status and strips unknown fields', async () => {
  const calls = [];
  const ingestion = {
    async beginRun(input) {
      calls.push(['begin', input]);
      return 'run-1';
    },
    async ingestPage(_envelope, _rawBytes, input) {
      calls.push(['page', input]);
      return {
        accepted: true,
        inserted: 0,
        updated: 0,
        invalid: 0,
        sawExisting: false,
      };
    },
    async recordConversationSync(input) {
      calls.push(['sync-state', input]);
    },
    async finishRun(runId, input) {
      calls.push(['finish', runId, input]);
    },
  };
  const result = await runCustomerServiceCollection({
    options: parseCollectorOptions([]),
    pool: {},
    shop: { shop_id: SHOP_ID, shop_cipher: SHOP_CIPHER },
    ingestion,
    connector: {
      async fetchConversationsPage() {
        return {
          envelope: pageEnvelope([], null),
          rawBytes: Buffer.from('{}'),
        };
      },
    },
  });
  assert.deepEqual(calls[0], [
    'begin',
    {
      command: 'customer_service.collect',
      region: 'SG',
      metadata: { shopId: SHOP_ID },
    },
  ]);
  assert.deepEqual(calls[1], [
    'page',
    {
      runId: 'run-1',
      region: 'SG',
      command: 'customer_service.collect',
      metadata: { shopId: SHOP_ID },
    },
  ]);
  assert.equal(calls[2][0], 'finish');
  assert.equal(calls[2][1], 'run-1');
  assert.equal(calls[2][2].status, 'succeeded');
  assert.deepEqual(result, {
    status: 'succeeded',
    shopId: SHOP_ID,
    conversationPages: 1,
    conversations: 0,
    messagePages: 0,
    messagesInserted: 0,
    messagesUpdated: 0,
    messagesInvalid: 0,
    failures: 0,
  });
});

test('collector projects only safe counters and marks conversation failures partial', async () => {
  const finishes = [];
  const result = await runCustomerServiceCollection({
    options: {
      region: 'SG',
      shopId: SHOP_ID,
      maxConversations: null,
      maxMessagePages: 200,
    },
    pool: {},
    shop: { shop_id: SHOP_ID, shop_cipher: SHOP_CIPHER },
    ingestion: {
      async beginRun() { return 'run-partial'; },
      async finishRun(_runId, input) { finishes.push(input); },
    },
    coordinator: {
      async syncShop() {
        return {
          shopId: SHOP_ID,
          conversationPages: 2,
          conversations: 3,
          messagePages: 4,
          messagesInserted: 5,
          messagesUpdated: 1,
          messagesInvalid: 1,
          failures: 1,
          customerText: 'private customer message',
          shopCipher: SHOP_CIPHER,
          accessToken: 'secret-token',
        };
      },
    },
  });
  assert.equal(result.status, 'partial');
  assert.equal(finishes[0].status, 'partial');
  assert.equal(JSON.stringify(result).includes('private customer'), false);
  assert.equal(JSON.stringify(result).includes(SHOP_CIPHER), false);
  assert.equal(JSON.stringify(result).includes('secret-token'), false);
});

test('collector marks an outer exception failed without leaking its message', async () => {
  const finishes = [];
  const result = await runCustomerServiceCollection({
    options: {
      region: 'SG',
      shopId: SHOP_ID,
      maxConversations: null,
      maxMessagePages: 200,
    },
    pool: {},
    shop: { shop_id: SHOP_ID, shop_cipher: SHOP_CIPHER },
    ingestion: {
      async beginRun() { return 'run-failed'; },
      async finishRun(_runId, input) { finishes.push(input); },
    },
    coordinator: {
      async syncShop() {
        const error = new Error(`sensitive ${SHOP_CIPHER} secret-token`);
        error.code = 'synthetic_failure';
        throw error;
      },
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(finishes[0].status, 'failed');
  assert.equal(finishes[0].errorMessage.includes(SHOP_CIPHER), false);
  assert.equal(finishes[0].errorMessage.includes('secret-token'), false);
  assert.equal(JSON.stringify(result).includes(SHOP_CIPHER), false);
});

test('failure evidence preserves only safe TikTok API status and a fingerprint', () => {
  const error = new Error(`sensitive ${SHOP_CIPHER} secret-token`);
  error.httpStatus = 403;
  error.apiCode = 105005;
  const evidence = safeFailureEvidence(error);
  assert.equal(evidence.code, 'TIKTOK_API_105005');
  assert.match(evidence.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(evidence).includes(SHOP_CIPHER), false);
  assert.equal(JSON.stringify(evidence).includes('secret-token'), false);
});
