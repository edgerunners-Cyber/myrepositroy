import crypto from 'node:crypto';

const CONVERSATIONS_ENDPOINT = '/customer_service/202309/conversations';
const MESSAGES_ENDPOINT =
  '/customer_service/202309/conversations/{conversation_id}/messages';
const CONVERSATION_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 10;
const PLATFORM_ID_PATTERN = /^\d{1,30}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9._~-]{1,1000}$/;
const SHOP_CIPHER_PATTERN = /^[A-Za-z0-9._~-]{8,500}$/;
const EXPLICIT_ORDER_TYPES = new Set([
  'ORDER_CARD',
  'BUYER_ENTER_FROM_ORDER',
  'LOGISTICS_CARD',
  'RETURN_REFUND_CARD',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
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

function platformId(value, label) {
  if (typeof value !== 'string' || !PLATFORM_ID_PATTERN.test(value)) {
    throw new Error(`Customer-service ${label} invalid`);
  }
  return value;
}

function cursorOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !CURSOR_PATTERN.test(value)) {
    throw new Error('Customer-service pagination cursor invalid');
  }
  return value;
}

function textOrNull(value, maximumLength = 200) {
  if (value === null || value === undefined) return null;
  const normalized = String(value);
  if (!normalized || normalized.length > maximumLength) return null;
  return normalized;
}

function integerOrNull(value) {
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) && normalized >= 0
    ? normalized
    : null;
}

function epochDate(value) {
  const epoch = integerOrNull(value);
  if (epoch === null) return null;
  const date = new Date(epoch * 1000);
  return Number.isFinite(date.getTime()) ? date : null;
}

function directionForRole(role) {
  switch (role) {
    case 'BUYER':
      return 'buyer';
    case 'SHOP':
    case 'CUSTOMER_SERVICE':
    case 'ROBOT':
      return 'shop';
    case 'SYSTEM':
      return 'system';
    default:
      return 'unknown';
  }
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
    const candidateOrderId = parsed.order_id;
    if (
      orderId === null &&
      typeof candidateOrderId === 'string' &&
      PLATFORM_ID_PATTERN.test(candidateOrderId.trim())
    ) {
      orderId = candidateOrderId.trim();
    }
    if (messageType === 'LOGISTICS_CARD' && packageId === null) {
      const direct = parsed.package_id;
      const packages = Array.isArray(parsed.packages) ? parsed.packages : null;
      const candidates = packages
        ? packages
          .map((item) => item?.package_id)
          .filter(
            (item) => typeof item === 'string' && PLATFORM_ID_PATTERN.test(item),
          )
        : [];
      const candidate =
        typeof direct === 'string' && PLATFORM_ID_PATTERN.test(direct)
          ? direct
          : candidates.length === 1
            ? candidates[0]
            : null;
      if (candidate) packageId = candidate;
    }
  }
  return { orderId, packageId };
}

export function normalizeCustomerMessage(message) {
  if (!message || typeof message !== 'object') return null;
  let platformMessageId;
  try {
    platformMessageId = platformId(message.id, 'messageId');
  } catch {
    return null;
  }
  const messageType = referenceOrNull(message.type, 80) ?? 'OTHER';
  const messageAt = epochDate(message.create_time);
  if (!platformMessageId || !messageAt) return null;
  const senderRole = referenceOrNull(message.sender?.role, 64);
  const content = message.content;
  const structuredData = message.data;
  const contentBytes = Buffer.from(JSON.stringify({
    content: content ?? null,
    data: structuredData ?? null,
    plaintext: message.plaintext ?? null,
  }));
  const references = extractExplicitOrderReferences(
    messageType,
    content,
    structuredData,
  );
  return {
    platformMessageId,
    messageType,
    direction: directionForRole(senderRole),
    senderRole,
    messageAt,
    messageIndex: referenceOrNull(message.index, 100),
    isVisible: typeof message.is_visible === 'boolean'
      ? message.is_visible
      : null,
    explicitOrderId: references.orderId,
    explicitPackageId: references.packageId,
    contentSha256: contentBytes ? sha256(contentBytes) : null,
    contentLength: contentBytes?.length ?? null,
  };
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original collection error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class CustomerServiceCollector {
  constructor({
    pool,
    client,
    encryptedStore,
    clock = () => new Date(),
  }) {
    this.pool = pool;
    this.client = client;
    this.encryptedStore = encryptedStore;
    this.clock = clock;
  }

  async requestPage({
    endpoint,
    query,
    dataset,
    operationId,
    sourceRef,
    shopId,
  }) {
    const fetchedAt = new Date(this.clock()).toISOString();
    const result = await this.client.request({
      endpoint,
      method: 'GET',
      query,
      source: dataset,
      storeRaw: false,
      returnRawBytes: true,
    });
    if (!Buffer.isBuffer(result.rawBytes)) {
      throw new Error('Customer-service collector did not receive raw response bytes');
    }
    const encrypted = await inTransaction(this.pool, (client) =>
      this.encryptedStore.save(client, {
        sourceDomain: 'tiktok_customer_service',
        sourceAccountRef: shopId,
        dataset,
        operationId,
        sourceRef,
        fetchedAt,
        bytes: result.rawBytes,
      }),
    );
    return {
      payload: result.payload,
      rawBytes: result.rawBytes,
      payloadId: encrypted.payloadId,
      httpStatus: result.httpStatus,
    };
  }

  async persistConversationPage(shopId, conversations, payloadId) {
    return inTransaction(this.pool, async (client) => {
      let stored = 0;
      for (const conversation of conversations) {
        let conversationId;
        try {
          conversationId = platformId(conversation?.id, 'conversationId');
        } catch {
          continue;
        }
        const latest = conversation.latest_message;
        await client.query(
          `INSERT INTO core.customer_conversation (
               shop_id, conversation_id, participant_count, can_send_message,
               unread_count, current_session_phase, latest_message_id,
               latest_message_type, latest_message_at, platform_created_at,
               source_payload_id, last_synced_at
           )
           VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now()
           )
           ON CONFLICT (shop_id, conversation_id) DO UPDATE SET
               participant_count = EXCLUDED.participant_count,
               can_send_message = EXCLUDED.can_send_message,
               unread_count = EXCLUDED.unread_count,
               current_session_phase = EXCLUDED.current_session_phase,
               latest_message_id = EXCLUDED.latest_message_id,
               latest_message_type = EXCLUDED.latest_message_type,
               latest_message_at = EXCLUDED.latest_message_at,
               platform_created_at = COALESCE(
                   EXCLUDED.platform_created_at,
                   core.customer_conversation.platform_created_at
               ),
               source_payload_id = EXCLUDED.source_payload_id,
               last_synced_at = now()`,
          [
            shopId,
            conversationId,
            integerOrNull(conversation.participant_count),
            typeof conversation.can_send_message === 'boolean'
              ? conversation.can_send_message
              : null,
            integerOrNull(conversation.unread_count),
            referenceOrNull(
              conversation.cur_session?.phase ??
                conversation.current_session_phase,
              80,
            ),
            referenceOrNull(latest?.id),
            referenceOrNull(latest?.type, 80),
            epochDate(latest?.create_time),
            epochDate(conversation.create_time),
            payloadId,
          ],
        );
        stored += 1;
      }
      return stored;
    });
  }

  async persistMessagePage({
    shopId,
    conversationId,
    messages,
    payloadId,
    stopOnExisting,
  }) {
    return inTransaction(this.pool, async (client) => {
      const normalized = messages
        .map((message) => normalizeCustomerMessage(message))
        .filter(Boolean);
      const platformIds = normalized.map((message) => message.platformMessageId);
      const existingResult = platformIds.length
        ? await client.query(
          `SELECT platform_message_id
             FROM core.customer_message
            WHERE shop_id = $1
              AND conversation_id = $2
              AND platform_message_id = ANY($3::text[])`,
          [shopId, conversationId, platformIds],
        )
        : { rows: [] };
      const existing = new Set(
        existingResult.rows.map((row) => row.platform_message_id),
      );
      const sawExisting = normalized.some((message) =>
        existing.has(message.platformMessageId));
      let inserted = 0;
      let updated = 0;
      for (const message of normalized) {
        const result = await client.query(
          `INSERT INTO core.customer_message (
               message_id, shop_id, conversation_id, platform_message_id,
               message_type, direction, sender_role, message_at,
               message_index, is_visible, explicit_order_id,
               explicit_package_id, content_sha256, content_length,
               source_payload_id, last_synced_at
           )
           VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               $13, $14, $15, now()
           )
           ON CONFLICT (shop_id, conversation_id, platform_message_id)
           DO UPDATE SET
               message_type = EXCLUDED.message_type,
               direction = EXCLUDED.direction,
               sender_role = EXCLUDED.sender_role,
               message_at = EXCLUDED.message_at,
               message_index = EXCLUDED.message_index,
               is_visible = EXCLUDED.is_visible,
               explicit_order_id = EXCLUDED.explicit_order_id,
               explicit_package_id = EXCLUDED.explicit_package_id,
               content_sha256 = EXCLUDED.content_sha256,
               content_length = EXCLUDED.content_length,
               source_payload_id = EXCLUDED.source_payload_id,
               last_synced_at = now()
           RETURNING message_id`,
          [
            crypto.randomUUID(),
            shopId,
            conversationId,
            message.platformMessageId,
            message.messageType,
            message.direction,
            message.senderRole,
            message.messageAt,
            message.messageIndex,
            message.isVisible,
            message.explicitOrderId,
            message.explicitPackageId,
            message.contentSha256,
            message.contentLength,
            payloadId,
          ],
        );
        if (existing.has(message.platformMessageId)) updated += 1;
        else {
          inserted += 1;
          existing.add(message.platformMessageId);
        }
      }
      return {
        inserted,
        updated,
        invalid: messages.length - normalized.length,
        stop: stopOnExisting && (normalized.length === 0 || sawExisting),
      };
    });
  }

  async syncMessages({
    shopId,
    shopCipher,
    conversationId,
    locale,
    stopOnExisting,
    maxPages,
  }) {
    let pageToken = null;
    let pages = 0;
    let inserted = 0;
    let updated = 0;
    let invalid = 0;
    let latestMessageAt = null;
    let latestPlatformMessageId = null;
    const seenTokens = new Set();
    while (pages < maxPages) {
      const pageMarker = pageToken ? `cursor-${pages + 1}` : 'first';
      const response = await this.requestPage({
        endpoint: MESSAGES_ENDPOINT.replace(
          '{conversation_id}',
          encodeURIComponent(conversationId),
        ),
        query: {
          shop_cipher: shopCipher,
          page_size: MESSAGE_PAGE_SIZE,
          locale,
          sort_order: 'DESC',
          sort_field: 'create_time',
          need_data: true,
          need_plaintext: false,
          time_zone: 'UTC',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        dataset: 'tiktok.customer_service.messages',
        operationId: 'customer_service.messages.list',
        sourceRef: `${conversationId}:${pageMarker}`,
        shopId,
      });
      pages += 1;
      const messages = Array.isArray(response.payload?.data?.messages)
        ? response.payload.data.messages
        : [];
      const persisted = await this.persistMessagePage({
        shopId,
        conversationId,
        messages,
        payloadId: response.payloadId,
        stopOnExisting,
      });
      inserted += persisted.inserted;
      updated += persisted.updated;
      invalid += persisted.invalid;
      for (const message of messages) {
        const normalized = normalizeCustomerMessage(message);
        if (
          normalized &&
          (
            latestMessageAt === null ||
            normalized.messageAt.getTime() > latestMessageAt.getTime()
          )
        ) {
          latestMessageAt = normalized.messageAt;
          latestPlatformMessageId = normalized.platformMessageId;
        }
      }
      if (persisted.stop) break;
      const next = cursorOrNull(response.payload?.data?.next_page_token);
      if (!next) break;
      if (seenTokens.has(next)) {
        throw new Error('Customer-service message pagination repeated cursor');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    return {
      pages,
      inserted,
      updated,
      invalid,
      latestMessageAt,
      latestPlatformMessageId,
    };
  }

  async syncConversation({
    shopId,
    shopCipher,
    conversationId,
    locale,
    maxMessagePages,
  }) {
    const current = await this.pool.query(
      `SELECT EXISTS (
           SELECT 1
             FROM core.customer_message
            WHERE shop_id = $1 AND conversation_id = $2
       ) AS has_messages`,
      [shopId, conversationId],
    );
    return this.syncMessages({
      shopId,
      shopCipher,
      conversationId,
      locale,
      stopOnExisting: current.rows[0]?.has_messages === true,
      maxPages: maxMessagePages,
    });
  }

  async recordConversationSync({
    shopId,
    conversationId,
    success,
    latestMessageAt = null,
    latestPlatformMessageId = null,
    errorCode = null,
  }) {
    if (success) {
      await this.pool.query(
        `INSERT INTO core.customer_service_sync_state (
             shop_id, conversation_id, latest_message_at,
             latest_platform_message_id, last_success_at,
             last_attempt_at, last_error_code, consecutive_failures
         )
         VALUES ($1, $2, $3, $4, now(), now(), NULL, 0)
         ON CONFLICT (shop_id, conversation_id) DO UPDATE SET
             latest_message_at = GREATEST(
                 core.customer_service_sync_state.latest_message_at,
                 EXCLUDED.latest_message_at
             ),
             latest_platform_message_id = CASE
                 WHEN EXCLUDED.latest_message_at >=
                      core.customer_service_sync_state.latest_message_at
                 THEN EXCLUDED.latest_platform_message_id
                 ELSE core.customer_service_sync_state.latest_platform_message_id
             END,
             last_success_at = now(),
             last_attempt_at = now(),
             last_error_code = NULL,
             consecutive_failures = 0`,
        [
          shopId,
          conversationId,
          latestMessageAt,
          latestPlatformMessageId,
        ],
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO core.customer_service_sync_state (
           shop_id, conversation_id, last_attempt_at,
           last_error_code, consecutive_failures
       )
       VALUES ($1, $2, now(), $3, 1)
       ON CONFLICT (shop_id, conversation_id) DO UPDATE SET
           last_attempt_at = now(),
           last_error_code = EXCLUDED.last_error_code,
           consecutive_failures =
               core.customer_service_sync_state.consecutive_failures + 1`,
      [shopId, conversationId, errorCode ?? 'sync_failed'],
    );
  }

  async syncShop({
    shopId,
    shopCipher,
    locale = 'zh-CN',
    maxConversations = null,
    maxMessagePages = 200,
  }) {
    platformId(shopId, 'shopId');
    if (
      typeof shopCipher !== 'string' ||
      !SHOP_CIPHER_PATTERN.test(shopCipher)
    ) {
      throw new Error('Customer-service shopCipher invalid');
    }
    if (!Number.isSafeInteger(maxMessagePages) || maxMessagePages < 1) {
      throw new Error('maxMessagePages must be a positive integer');
    }
    if (
      maxConversations !== null &&
      (!Number.isSafeInteger(maxConversations) || maxConversations < 1)
    ) {
      throw new Error('maxConversations must be a positive integer or null');
    }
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
      const pageNo = summary.conversationPages + 1;
      const response = await this.requestPage({
        endpoint: CONVERSATIONS_ENDPOINT,
        query: {
          shop_cipher: shopCipher,
          page_size: CONVERSATION_PAGE_SIZE,
          locale,
          need_session_id: true,
          need_session_info: true,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        dataset: 'tiktok.customer_service.conversations',
        operationId: 'customer_service.conversations.list',
        sourceRef: pageToken ? `page-${pageNo}` : 'first',
        shopId,
      });
      summary.conversationPages += 1;
      const conversations = Array.isArray(response.payload?.data?.conversations)
        ? response.payload.data.conversations
        : [];
      await this.persistConversationPage(
        shopId,
        conversations,
        response.payloadId,
      );
      for (const conversation of conversations) {
        let conversationId;
        try {
          conversationId = platformId(conversation?.id, 'conversationId');
        } catch {
          continue;
        }
        if (
          maxConversations !== null &&
          summary.conversations >= maxConversations
        ) {
          return summary;
        }
        summary.conversations += 1;
        try {
          const messages = await this.syncConversation({
            shopId,
            shopCipher,
            conversationId,
            locale,
            maxMessagePages,
          });
          summary.messagePages += messages.pages;
          summary.messagesInserted += messages.inserted;
          summary.messagesUpdated += messages.updated;
          summary.messagesInvalid += messages.invalid;
          await this.recordConversationSync({
            shopId,
            conversationId,
            success: true,
            latestMessageAt: messages.latestMessageAt,
            latestPlatformMessageId: messages.latestPlatformMessageId,
          });
        } catch {
          summary.failures += 1;
          await this.recordConversationSync({
            shopId,
            conversationId,
            success: false,
            errorCode: 'sync_messages_failed',
          });
        }
      }
      const next = cursorOrNull(response.payload?.data?.next_page_token);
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
