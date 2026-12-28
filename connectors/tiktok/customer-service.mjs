import crypto from 'node:crypto';
import { createCollectionEnvelope } from '../contracts/collection-envelope.mjs';

const CONVERSATION_DATASET = 'tiktok.customer_service.conversations';
const MESSAGE_DATASET = 'tiktok.customer_service.messages';
const CONVERSATION_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 10;
const PLATFORM_ID = /^\d{1,30}$/;
const CURSOR = /^[A-Za-z0-9._~-]{1,1000}$/;
const EXPLICIT_ORDER_TYPES = new Set([
  'ORDER_CARD',
  'BUYER_ENTER_FROM_ORDER',
  'LOGISTICS_CARD',
  'RETURN_REFUND_CARD',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function referenceOrNull(value, maximumLength = 200) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > maximumLength ||
    /[\u0000-\u001f]/.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function platformIdOrNull(value) {
  return typeof value === 'string' && PLATFORM_ID.test(value) ? value : null;
}

function integerOrNull(value) {
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) && normalized >= 0
    ? normalized
    : null;
}

function epochIsoOrNull(value) {
  const epoch = integerOrNull(value);
  if (epoch === null) return null;
  const date = new Date(epoch * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function cursorOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !CURSOR.test(value)) {
    throw new Error('Customer-service pagination cursor invalid');
  }
  return value;
}

function directionForRole(role) {
  if (role === 'BUYER') return 'buyer';
  if (['SHOP', 'CUSTOMER_SERVICE', 'ROBOT'].includes(role)) return 'shop';
  if (role === 'SYSTEM') return 'system';
  return 'unknown';
}

export function parseEncryptedContent(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value || value.length > 1_000_000) {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function extractExplicitOrderReferences(messageType, content, data) {
  if (!EXPLICIT_ORDER_TYPES.has(messageType)) {
    return { orderId: null, packageId: null };
  }
  let orderId = null;
  let packageId = null;
  for (const source of [content, data]) {
    const parsed = parseEncryptedContent(source);
    if (!parsed) continue;
    orderId ??= platformIdOrNull(parsed.order_id);
    if (messageType === 'LOGISTICS_CARD' && packageId === null) {
      const direct = platformIdOrNull(parsed.package_id);
      const candidates = Array.isArray(parsed.packages)
        ? parsed.packages
          .map((item) => platformIdOrNull(item?.package_id))
          .filter(Boolean)
        : [];
      packageId = direct ?? (candidates.length === 1 ? candidates[0] : null);
    }
  }
  return { orderId, packageId };
}

export function normalizeCustomerConversation(conversation) {
  const conversationId = platformIdOrNull(conversation?.id);
  if (!conversationId) return null;
  const latest = conversation.latest_message;
  return {
    conversationId,
    participantCount: integerOrNull(conversation.participant_count),
    canSendMessage:
      typeof conversation.can_send_message === 'boolean'
        ? conversation.can_send_message
        : null,
    unreadCount: integerOrNull(conversation.unread_count),
    currentSessionPhase: referenceOrNull(
      conversation.cur_session?.phase ?? conversation.current_session_phase,
      80,
    ),
    latestMessageId: platformIdOrNull(latest?.id),
    latestMessageType: referenceOrNull(latest?.type, 80),
    latestMessageAt: epochIsoOrNull(latest?.create_time),
    platformCreatedAt: epochIsoOrNull(conversation.create_time),
  };
}

export function normalizeCustomerMessage(message) {
  const platformMessageId = platformIdOrNull(message?.id);
  const messageAt = epochIsoOrNull(message?.create_time);
  if (!platformMessageId || !messageAt) return null;
  const messageType = referenceOrNull(message.type, 80) ?? 'OTHER';
  const senderRole = referenceOrNull(message.sender?.role, 64);
  const contentBytes = Buffer.from(canonicalJson({
    content: message.content ?? null,
    data: message.data ?? null,
    plaintext: message.plaintext ?? null,
  }));
  const references = extractExplicitOrderReferences(
    messageType,
    message.content,
    message.data,
  );
  return {
    platformMessageId,
    messageType,
    direction: directionForRole(senderRole),
    senderRole,
    messageAt,
    messageIndex: referenceOrNull(message.index, 100),
    isVisible:
      typeof message.is_visible === 'boolean' ? message.is_visible : null,
    explicitOrderId: references.orderId,
    explicitPackageId: references.packageId,
    contentSha256: sha256(contentBytes),
    contentLength: contentBytes.byteLength,
  };
}

function responseMetadata(payload, httpStatus) {
  const apiCode =
    Number.isInteger(payload?.code) ? payload.code : null;
  return {
    httpStatus,
    apiCode,
    apiMessage: typeof payload?.message === 'string' ? payload.message : null,
    requestId:
      typeof payload?.request_id === 'string' ? payload.request_id : null,
  };
}

export class TikTokCustomerServiceConnector {
  constructor({ readClient, clock = () => new Date() }) {
    if (!readClient || typeof readClient.requestPage !== 'function') {
      throw new Error('Customer-service connector requires read-only client');
    }
    this.readClient = readClient;
    this.clock = clock;
  }

  async fetchConversationsPage({
    shopId,
    shopCipher,
    locale = 'zh-CN',
    pageToken = null,
    pageNumber = 1,
  }) {
    const fetchedAt = new Date(this.clock()).toISOString();
    const response = await this.readClient.requestPage({
      operationId: 'customer_service.conversations.list',
      dataset: CONVERSATION_DATASET,
      query: {
        shop_cipher: shopCipher,
        page_size: CONVERSATION_PAGE_SIZE,
        locale,
        need_session_id: true,
        need_session_info: true,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const conversations = Array.isArray(response.payload?.data?.conversations)
      ? response.payload.data.conversations
      : [];
    const envelope = createCollectionEnvelope({
      connectorId: 'tiktok-shop',
      connectorVersion: '1.0.0',
      sourceSystem: 'tiktok_shop',
      accountRef: shopId,
      operationId: 'customer_service.conversations.list',
      endpoint: response.endpoint,
      dataset: CONVERSATION_DATASET,
      fetchedAt,
      ...responseMetadata(response.payload, response.httpStatus),
      pageNumber,
      nextCursor: cursorOrNull(response.payload?.data?.next_page_token),
      records: conversations
        .map((item) => normalizeCustomerConversation(item))
        .filter(Boolean),
      rawBytes: response.rawBytes,
    });
    return { envelope, rawBytes: response.rawBytes };
  }

  async fetchMessagesPage({
    shopId,
    shopCipher,
    conversationId,
    locale = 'zh-CN',
    pageToken = null,
    pageNumber = 1,
    needPlaintext = false,
  }) {
    const fetchedAt = new Date(this.clock()).toISOString();
    const response = await this.readClient.requestPage({
      operationId: 'customer_service.messages.list',
      conversationId,
      dataset: MESSAGE_DATASET,
      query: {
        shop_cipher: shopCipher,
        page_size: MESSAGE_PAGE_SIZE,
        locale,
        sort_order: 'DESC',
        sort_field: 'create_time',
        need_data: true,
        need_plaintext: needPlaintext === true,
        time_zone: 'UTC',
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const messages = Array.isArray(response.payload?.data?.messages)
      ? response.payload.data.messages
      : [];
    const envelope = createCollectionEnvelope({
      connectorId: 'tiktok-shop',
      connectorVersion: '1.0.0',
      sourceSystem: 'tiktok_shop',
      accountRef: shopId,
      operationId: 'customer_service.messages.list',
      endpoint: response.endpoint,
      dataset: MESSAGE_DATASET,
      resource: { conversationId },
      fetchedAt,
      ...responseMetadata(response.payload, response.httpStatus),
      pageNumber,
      nextCursor: cursorOrNull(response.payload?.data?.next_page_token),
      records: messages
        .map((item) => normalizeCustomerMessage(item))
        .filter(Boolean),
      rawBytes: response.rawBytes,
    });
    return { envelope, rawBytes: response.rawBytes };
  }
}

export class CustomerServiceSyncCoordinator {
  constructor({ connector, ingestion }) {
    this.connector = connector;
    this.ingestion = ingestion;
  }

  async syncMessages({
    shopId,
    shopCipher,
    conversationId,
    locale = 'zh-CN',
    maxPages = 200,
  }) {
    let pageToken = null;
    let pages = 0;
    let inserted = 0;
    let updated = 0;
    let invalid = 0;
    const seenTokens = new Set();
    while (pages < maxPages) {
      const page = await this.connector.fetchMessagesPage({
        shopId,
        shopCipher,
        conversationId,
        locale,
        pageToken,
        pageNumber: pages + 1,
      });
      const stored = await this.ingestion.ingestPage(page.envelope, page.rawBytes);
      pages += 1;
      if (stored.accepted === false) {
        throw new Error(
          `Customer-service message page rejected: ${stored.rejectionCode ?? 'unknown'}`,
        );
      }
      inserted += stored.inserted;
      updated += stored.updated;
      invalid += stored.invalid;
      if (stored.sawExisting) break;
      const next = page.envelope.pagination.nextCursor;
      if (!next) break;
      if (seenTokens.has(next)) {
        throw new Error('Customer-service message pagination repeated cursor');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    return { pages, inserted, updated, invalid };
  }

  async syncShop({
    shopId,
    shopCipher,
    locale = 'zh-CN',
    maxConversations = null,
    maxMessagePages = 200,
  }) {
    const summary = {
      shopId,
      conversationPages: 0,
      conversations: 0,
      messagePages: 0,
      messagesInserted: 0,
      messagesUpdated: 0,
      messagesInvalid: 0,
      failures: 0,
    };
    let pageToken = null;
    const seenTokens = new Set();
    while (true) {
      const page = await this.connector.fetchConversationsPage({
        shopId,
        shopCipher,
        locale,
        pageToken,
        pageNumber: summary.conversationPages + 1,
      });
      const stored = await this.ingestion.ingestPage(
        page.envelope,
        page.rawBytes,
      );
      if (stored.accepted === false) {
        throw new Error(
          `Customer-service conversation page rejected: ${stored.rejectionCode ?? 'unknown'}`,
        );
      }
      summary.conversationPages += 1;
      for (const conversation of page.envelope.records) {
        if (
          maxConversations !== null &&
          summary.conversations >= maxConversations
        ) {
          return summary;
        }
        summary.conversations += 1;
        try {
          const result = await this.syncMessages({
            shopId,
            shopCipher,
            conversationId: conversation.conversationId,
            locale,
            maxPages: maxMessagePages,
          });
          summary.messagePages += result.pages;
          summary.messagesInserted += result.inserted;
          summary.messagesUpdated += result.updated;
          summary.messagesInvalid += result.invalid;
          await this.ingestion.recordConversationSync({
            shopId,
            conversationId: conversation.conversationId,
            success: true,
          });
        } catch {
          summary.failures += 1;
          await this.ingestion.recordConversationSync({
            shopId,
            conversationId: conversation.conversationId,
            success: false,
            errorCode: 'customer_service_messages_sync_failed',
          });
        }
      }
      const next = page.envelope.pagination.nextCursor;
      if (!next) break;
      if (seenTokens.has(next)) {
        throw new Error('Customer-service conversation pagination repeated cursor');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    return summary;
  }
}
