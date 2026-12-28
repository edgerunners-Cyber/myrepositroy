import crypto from 'node:crypto';
import { validateCollectionEnvelope } from '../connectors/contracts/collection-envelope.mjs';
import { validateCollectionPayload } from './collection-payload-policy.mjs';

const CONVERSATIONS_DATASET = 'tiktok.customer_service.conversations';
const MESSAGES_DATASET = 'tiktok.customer_service.messages';
const REGION = /^[A-Z]{2}$/;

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

function isoOrNull(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeCurrentConversation(row) {
  return {
    participant_count: row.participant_count,
    can_send_message: row.can_send_message,
    unread_count: row.unread_count,
    current_session_phase: row.current_session_phase,
    latest_message_id: row.latest_message_id,
    latest_message_type: row.latest_message_type,
    latest_message_at: isoOrNull(row.latest_message_at),
    platform_created_at: isoOrNull(row.platform_created_at),
  };
}

function normalizeIncomingConversation(record) {
  return {
    participant_count: record.participantCount ?? null,
    can_send_message: record.canSendMessage ?? null,
    unread_count: record.unreadCount ?? null,
    current_session_phase: record.currentSessionPhase ?? null,
    latest_message_id: record.latestMessageId ?? null,
    latest_message_type: record.latestMessageType ?? null,
    latest_message_at: record.latestMessageAt ?? null,
    platform_created_at: record.platformCreatedAt ?? null,
  };
}

function normalizeCurrentMessage(row) {
  return {
    message_type: row.message_type,
    direction: row.direction,
    sender_role: row.sender_role,
    message_at: isoOrNull(row.message_at),
    message_index: row.message_index,
    is_visible: row.is_visible,
    explicit_order_id: row.explicit_order_id,
    explicit_package_id: row.explicit_package_id,
    content_sha256: row.content_sha256,
    content_length: row.content_length,
  };
}

function normalizeIncomingMessage(record) {
  return {
    message_type: record.messageType,
    direction: record.direction,
    sender_role: record.senderRole ?? null,
    message_at: record.messageAt,
    message_index: record.messageIndex ?? null,
    is_visible: record.isVisible ?? null,
    explicit_order_id: record.explicitOrderId ?? null,
    explicit_package_id: record.explicitPackageId ?? null,
    content_sha256: record.contentSha256 ?? null,
    content_length: record.contentLength ?? null,
  };
}

function changedFields(before, after) {
  return Object.keys(after).filter(
    (key) => canonicalJson(before[key] ?? null) !== canonicalJson(after[key] ?? null),
  );
}

function objectHash(value) {
  return sha256(Buffer.from(canonicalJson(value)));
}

function validateRunInput({ region, command }) {
  if (typeof region !== 'string' || !REGION.test(region)) {
    throw new Error('Collection ingestion region invalid');
  }
  if (
    typeof command !== 'string' ||
    !command ||
    command.length > 200 ||
    /[\u0000-\u001f]/.test(command)
  ) {
    throw new Error('Collection ingestion command invalid');
  }
}

function sourceRefFor(envelope) {
  const resource = envelope.resource.conversationId
    ? `conversation-${envelope.resource.conversationId}`
    : 'global';
  return `${envelope.operation.id}:${resource}:page-${envelope.pagination.pageNumber}:raw-${envelope.raw.sha256}`;
}

function rejectionCodeFor(envelope) {
  if (envelope.response.httpStatus < 200 || envelope.response.httpStatus >= 300) {
    return 'http_status_not_success';
  }
  if (envelope.response.apiCode !== null && envelope.response.apiCode !== 0) {
    return 'api_code_not_success';
  }
  return null;
}

function validateNormalizedCollectionRecords(envelope) {
  const normalize =
    envelope.dataset === CONVERSATIONS_DATASET
      ? normalizeIncomingConversation
      : normalizeIncomingMessage;
  for (const record of envelope.records) {
    const result = validateCollectionPayload(envelope.dataset, normalize(record));
    if (!result.ok) {
      throw new Error(
        `Collection payload forbidden before persistence: ${result.codes.join(',')}`,
      );
    }
  }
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
      // Preserve the original ingestion error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export class CollectionIngestionService {
  constructor({
    pool,
    encryptedStore,
    clock = () => new Date(),
    defaultRegion = 'SG',
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Collection ingestion requires PostgreSQL pool');
    }
    if (!encryptedStore || typeof encryptedStore.save !== 'function') {
      throw new Error('Collection ingestion requires core encrypted payload store');
    }
    if (!REGION.test(defaultRegion)) {
      throw new Error('Collection ingestion default region invalid');
    }
    this.pool = pool;
    this.encryptedStore = encryptedStore;
    this.clock = clock;
    this.defaultRegion = defaultRegion;
  }

  async beginRun({
    command = 'collection.standard',
    region = this.defaultRegion,
    metadata = {},
  } = {}) {
    validateRunInput({ region, command });
    const runId = crypto.randomUUID();
    await this.pool.query(
      `INSERT INTO meta.ingestion_run (
           run_id, region, command, status, started_at, metadata
       )
       VALUES ($1, $2, $3, 'running', $4, $5::jsonb)`,
      [runId, region, command, new Date(this.clock()).toISOString(), metadata],
    );
    return runId;
  }

  async finishRun(runId, {
    status = 'succeeded',
    errorMessage = null,
    metadata = null,
  } = {}) {
    if (!['succeeded', 'failed', 'partial'].includes(status)) {
      throw new Error('Collection ingestion final status invalid');
    }
    await this.pool.query(
      `UPDATE meta.ingestion_run
          SET status = $2,
              completed_at = now(),
              error_message = $3,
              metadata = CASE
                  WHEN $4::jsonb IS NULL THEN metadata
                  ELSE metadata || $4::jsonb
              END
        WHERE run_id = $1`,
      [runId, status, errorMessage, metadata],
    );
  }

  async ingestPage(envelope, rawBytes, {
    command = `collection.${envelope?.connector?.id ?? 'unknown'}`,
    region = this.defaultRegion,
    runId = null,
    metadata = {},
  } = {}) {
    let validated;
    try {
      validated = validateCollectionEnvelope(envelope, rawBytes);
      validateRunInput({ region, command });
      validateNormalizedCollectionRecords(validated);
    } catch (error) {
      const rejectedRunId = await this.beginRun({
        command: 'collection.rejected',
        region: REGION.test(region) ? region : this.defaultRegion,
        metadata: { rejectedBeforePersistence: true },
      });
      await this.finishRun(rejectedRunId, {
        status: 'failed',
        errorMessage: String(error?.message ?? error).slice(0, 500),
      });
      throw error;
    }

    const ownsRun = runId === null;
    const activeRunId = runId ?? await this.beginRun({
      command,
      region,
      metadata,
    });
    const rejectionCode = rejectionCodeFor(validated);

    try {
      const result = await inTransaction(this.pool, async (client) => {
        const sourceDomain = 'tiktok_customer_service';
        const saved = await this.encryptedStore.save(client, {
          sourceDomain,
          sourceAccountRef: validated.source.accountRef,
          dataset: validated.dataset,
          operationId: validated.operation.id,
          sourceRef: sourceRefFor(validated),
          fetchedAt: validated.fetchedAt,
          bytes: rawBytes,
        });
        const page = {
          recordsReceived: validated.records.length,
          recordsInserted: 0,
          recordsUpdated: 0,
          recordsUnchanged: 0,
          recordsInvalid: 0,
          sawExisting: false,
        };

        if (rejectionCode === null) {
          if (validated.dataset === CONVERSATIONS_DATASET) {
            await this.persistConversations(
              client,
              activeRunId,
              validated,
              saved.payloadId,
              saved.payloadSha256,
              validated.fetchedAt,
              page,
            );
          } else if (validated.dataset === MESSAGES_DATASET) {
            await this.persistMessages(
              client,
              activeRunId,
              validated,
              saved.payloadId,
              saved.payloadSha256,
              validated.fetchedAt,
              page,
            );
          } else {
            throw new Error('Collection funnel dataset is unsupported');
          }
        }

        await client.query(
          `INSERT INTO meta.collection_page (
               envelope_id, run_id, connector_id, connector_version,
               source_system, source_account_ref, operation_id, endpoint,
               dataset, resource, fetched_at, http_status, api_code,
               api_message_sha256, request_id, page_number,
               next_cursor_sha256, raw_sha256, raw_byte_length, payload_id,
               records_received, records_inserted, records_updated,
               records_unchanged, records_invalid, status, rejection_code
           )
           VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11,
               $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22,
               $23, $24, $25, $26, $27
           )`,
          [
            validated.envelopeId,
            activeRunId,
            validated.connector.id,
            validated.connector.version,
            validated.source.system,
            validated.source.accountRef,
            validated.operation.id,
            validated.operation.endpoint,
            validated.dataset,
            validated.resource,
            validated.fetchedAt,
            validated.response.httpStatus,
            validated.response.apiCode,
            validated.response.apiMessage === null
              ? null
              : sha256(Buffer.from(validated.response.apiMessage)),
            validated.response.requestId,
            validated.pagination.pageNumber,
            validated.pagination.nextCursor === null
              ? null
              : sha256(Buffer.from(validated.pagination.nextCursor)),
            validated.raw.sha256,
            validated.raw.byteLength,
            saved.payloadId,
            page.recordsReceived,
            page.recordsInserted,
            page.recordsUpdated,
            page.recordsUnchanged,
            page.recordsInvalid,
            rejectionCode === null ? 'accepted' : 'rejected',
            rejectionCode,
          ],
        );

        return {
          accepted: rejectionCode === null,
          rejectionCode,
          payloadId: saved.payloadId,
          inserted: page.recordsInserted,
          updated: page.recordsUpdated,
          unchanged: page.recordsUnchanged,
          invalid: page.recordsInvalid,
          sawExisting: page.sawExisting,
        };
      });

      if (ownsRun) {
        await this.finishRun(activeRunId, {
          status: result.accepted ? 'succeeded' : 'failed',
          errorMessage: result.rejectionCode,
        });
      }
      return result;
    } catch (error) {
      await this.finishRun(activeRunId, {
        status: 'failed',
        errorMessage: String(error?.message ?? error).slice(0, 500),
      });
      throw error;
    }
  }

  async recordChange(client, {
    runId,
    envelopeId,
    dataset,
    sourceAccountRef,
    entityKey,
    changeType,
    fields,
    beforeHash,
    afterHash,
  }) {
    await client.query(
      `INSERT INTO meta.collection_change_event (
           run_id, envelope_id, dataset, source_account_ref, entity_key,
           change_type, changed_fields, before_sha256, after_sha256
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9)`,
      [
        runId,
        envelopeId,
        dataset,
        sourceAccountRef,
        entityKey,
        changeType,
        fields,
        beforeHash,
        afterHash,
      ],
    );
  }

  async persistConversationVersion(
    client,
    {
      shopId,
      conversationId,
      incoming,
      recordHashValue,
      sourceObjectSha256,
      runId,
      fetchedAt,
    },
  ) {
    const latest = await client.query(
      `SELECT record_hash
         FROM core.customer_conversation_snapshot
        WHERE shop_id = $1
          AND conversation_id = $2
        ORDER BY snapshot_id DESC
        LIMIT 1`,
      [shopId, conversationId],
    );
    if (latest.rows[0]?.record_hash === recordHashValue) return false;

    await client.query(
      `INSERT INTO core.customer_conversation_snapshot (
           shop_id, conversation_id, participant_count, can_send_message,
           unread_count, current_session_phase, latest_message_id,
           latest_message_type, latest_message_at, platform_created_at,
           payload, record_hash, source_object_sha256, run_id, fetched_at
       )
       VALUES (
           $1, $2, $3, $4,
           $5, $6, $7,
           $8, $9, $10,
           $11::jsonb, $12, $13, $14, $15
       )`,
      [
        shopId,
        conversationId,
        incoming.participant_count,
        incoming.can_send_message,
        incoming.unread_count,
        incoming.current_session_phase,
        incoming.latest_message_id,
        incoming.latest_message_type,
        incoming.latest_message_at,
        incoming.platform_created_at,
        JSON.stringify(incoming),
        recordHashValue,
        sourceObjectSha256,
        runId,
        fetchedAt,
      ],
    );
    return true;
  }

  async persistMessageVersion(
    client,
    {
      shopId,
      conversationId,
      platformMessageId,
      incoming,
      recordHashValue,
      sourceObjectSha256,
      runId,
      fetchedAt,
    },
  ) {
    const latest = await client.query(
      `SELECT record_hash
         FROM core.customer_message_snapshot
        WHERE shop_id = $1
          AND conversation_id = $2
          AND platform_message_id = $3
        ORDER BY snapshot_id DESC
        LIMIT 1`,
      [shopId, conversationId, platformMessageId],
    );
    if (latest.rows[0]?.record_hash === recordHashValue) return false;

    await client.query(
      `INSERT INTO core.customer_message_snapshot (
           shop_id, conversation_id, platform_message_id, message_type,
           direction, sender_role, message_at, message_index, is_visible,
           explicit_order_id, explicit_package_id, content_sha256,
           content_length, payload, record_hash, source_object_sha256,
           run_id, fetched_at
       )
       VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14::jsonb, $15, $16,
           $17, $18
       )`,
      [
        shopId,
        conversationId,
        platformMessageId,
        incoming.message_type,
        incoming.direction,
        incoming.sender_role,
        incoming.message_at,
        incoming.message_index,
        incoming.is_visible,
        incoming.explicit_order_id,
        incoming.explicit_package_id,
        incoming.content_sha256,
        incoming.content_length,
        JSON.stringify(incoming),
        recordHashValue,
        sourceObjectSha256,
        runId,
        fetchedAt,
      ],
    );
    return true;
  }

  async persistConversations(
    client,
    runId,
    envelope,
    payloadId,
    sourceObjectSha256,
    fetchedAt,
    page,
  ) {
    const shopId = envelope.source.accountRef;
    for (const record of envelope.records) {
      const incoming = normalizeIncomingConversation(record);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`customer_service:conversation:${shopId}:${record.conversationId}`],
      );
      const currentResult = await client.query(
        `SELECT participant_count, can_send_message, unread_count,
                current_session_phase, latest_message_id,
                latest_message_type, latest_message_at, platform_created_at
           FROM core.customer_conversation
          WHERE shop_id = $1 AND conversation_id = $2`,
        [shopId, record.conversationId],
      );
      const current = currentResult.rows[0]
        ? normalizeCurrentConversation(currentResult.rows[0])
        : null;
      incoming.platform_created_at =
        incoming.platform_created_at ?? current?.platform_created_at ?? null;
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
          record.conversationId,
          incoming.participant_count,
          incoming.can_send_message,
          incoming.unread_count,
          incoming.current_session_phase,
          incoming.latest_message_id,
          incoming.latest_message_type,
          incoming.latest_message_at,
          incoming.platform_created_at,
          payloadId,
        ],
      );

      const entityKey = `conversation:${record.conversationId}`;
      const afterHash = objectHash(incoming);
      await this.persistConversationVersion(client, {
        shopId,
        conversationId: record.conversationId,
        incoming,
        recordHashValue: afterHash,
        sourceObjectSha256,
        runId,
        fetchedAt,
      });
      if (!current) {
        page.recordsInserted += 1;
        await this.recordChange(client, {
          runId,
          envelopeId: envelope.envelopeId,
          dataset: envelope.dataset,
          sourceAccountRef: shopId,
          entityKey,
          changeType: 'inserted',
          fields: Object.keys(incoming),
          beforeHash: null,
          afterHash,
        });
      } else {
        const fields = changedFields(current, incoming);
        if (fields.length === 0) {
          page.recordsUnchanged += 1;
        } else {
          page.recordsUpdated += 1;
          await this.recordChange(client, {
            runId,
            envelopeId: envelope.envelopeId,
            dataset: envelope.dataset,
            sourceAccountRef: shopId,
            entityKey,
            changeType: 'updated',
            fields,
            beforeHash: objectHash(current),
            afterHash,
          });
        }
      }
    }
  }

  async persistMessages(
    client,
    runId,
    envelope,
    payloadId,
    sourceObjectSha256,
    fetchedAt,
    page,
  ) {
    const shopId = envelope.source.accountRef;
    const conversationId = envelope.resource.conversationId;
    const conversation = await client.query(
      `SELECT 1
         FROM core.customer_conversation
        WHERE shop_id = $1 AND conversation_id = $2`,
      [shopId, conversationId],
    );
    if (conversation.rowCount !== 1) {
      throw new Error('Collection message conversation is not registered');
    }

    for (const record of envelope.records) {
      const incoming = normalizeIncomingMessage(record);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [
          `customer_service:message:${shopId}:${conversationId}:` +
            record.platformMessageId,
        ],
      );
      const currentResult = await client.query(
        `SELECT message_type, direction, sender_role, message_at,
                message_index, is_visible, explicit_order_id,
                explicit_package_id, content_sha256, content_length
           FROM core.customer_message
          WHERE shop_id = $1
            AND conversation_id = $2
            AND platform_message_id = $3`,
        [shopId, conversationId, record.platformMessageId],
      );
      const current = currentResult.rows[0]
        ? normalizeCurrentMessage(currentResult.rows[0])
        : null;
      if (current) page.sawExisting = true;

      await client.query(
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
             last_synced_at = now()`,
        [
          crypto.randomUUID(),
          shopId,
          conversationId,
          record.platformMessageId,
          incoming.message_type,
          incoming.direction,
          incoming.sender_role,
          incoming.message_at,
          incoming.message_index,
          incoming.is_visible,
          incoming.explicit_order_id,
          incoming.explicit_package_id,
          incoming.content_sha256,
          incoming.content_length,
          payloadId,
        ],
      );

      const entityKey =
        `message:${conversationId}:${record.platformMessageId}`;
      const afterHash = objectHash(incoming);
      await this.persistMessageVersion(client, {
        shopId,
        conversationId,
        platformMessageId: record.platformMessageId,
        incoming,
        recordHashValue: afterHash,
        sourceObjectSha256,
        runId,
        fetchedAt,
      });
      if (!current) {
        page.recordsInserted += 1;
        await this.recordChange(client, {
          runId,
          envelopeId: envelope.envelopeId,
          dataset: envelope.dataset,
          sourceAccountRef: shopId,
          entityKey,
          changeType: 'inserted',
          fields: Object.keys(incoming),
          beforeHash: null,
          afterHash,
        });
      } else {
        const fields = changedFields(current, incoming);
        if (fields.length === 0) {
          page.recordsUnchanged += 1;
        } else {
          page.recordsUpdated += 1;
          await this.recordChange(client, {
            runId,
            envelopeId: envelope.envelopeId,
            dataset: envelope.dataset,
            sourceAccountRef: shopId,
            entityKey,
            changeType: 'updated',
            fields,
            beforeHash: objectHash(current),
            afterHash,
          });
        }
      }
    }
  }

  async recordConversationSync({
    shopId,
    conversationId,
    success,
    errorCode = null,
  }) {
    if (success) {
      await this.pool.query(
        `INSERT INTO core.customer_service_sync_state (
             shop_id, conversation_id, last_success_at,
             last_attempt_at, last_error_code, consecutive_failures
         )
         VALUES ($1, $2, now(), now(), NULL, 0)
         ON CONFLICT (shop_id, conversation_id) DO UPDATE SET
             last_success_at = now(),
             last_attempt_at = now(),
             last_error_code = NULL,
             consecutive_failures = 0`,
        [shopId, conversationId],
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
}
