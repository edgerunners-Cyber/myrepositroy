const EVENT_TYPE = /^[a-z][a-z0-9_.-]{2,119}$/u;
const DOMAIN = /^[a-z][a-z0-9_.-]{1,79}$/u;
const ENTITY_TYPE = /^[a-z][a-z0-9_.-]{1,79}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_.:-]{2,119}$/u;
const WORKER_ID = /^[A-Za-z0-9_.:-]{3,120}$/u;

export class AiEventError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'AiEventError';
    this.code = code;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedText(value, pattern, code, maximum) {
  const normalized = String(value ?? '').trim();
  if (
    !normalized
    || normalized.length > maximum
    || (pattern && !pattern.test(normalized))
  ) {
    throw new AiEventError(code);
  }
  return normalized;
}

export function checkedAiEvent(input) {
  if (!plainObject(input)) {
    throw new AiEventError('AI_EVENT_INVALID', 'AI event must be an object');
  }
  const payload = input.payload ?? {};
  if (!plainObject(payload)) {
    throw new AiEventError('AI_EVENT_PAYLOAD_INVALID', 'AI event payload must be an object');
  }
  const dedupeKey = checkedText(
    input.dedupeKey,
    null,
    'AI_EVENT_DEDUPE_INVALID',
    300,
  );
  if (dedupeKey.length < 8) {
    throw new AiEventError(
      'AI_EVENT_DEDUPE_INVALID',
      'AI event dedupe key must be at least 8 characters',
    );
  }
  return {
    eventType: checkedText(input.eventType, EVENT_TYPE, 'AI_EVENT_TYPE_INVALID', 120),
    domain: checkedText(input.domain, DOMAIN, 'AI_EVENT_DOMAIN_INVALID', 80),
    entityType: checkedText(input.entityType, ENTITY_TYPE, 'AI_EVENT_ENTITY_INVALID', 80),
    entityId: checkedText(input.entityId, null, 'AI_EVENT_ENTITY_INVALID', 200),
    dedupeKey,
    payload,
    availableAt: input.availableAt ?? null,
  };
}

export async function emitAiEvent(pool, input, client = pool) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('AI event bus requires PostgreSQL pool');
  }
  const event = checkedAiEvent(input);
  const inserted = await client.query(
    `INSERT INTO ai_platform.event (
       event_type, domain, entity_type, entity_id, dedupe_key,
       payload, available_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6::jsonb, COALESCE($7::timestamptz, now())
     )
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING event_id::text, status, created_at`,
    [
      event.eventType,
      event.domain,
      event.entityType,
      event.entityId,
      event.dedupeKey,
      JSON.stringify(event.payload),
      event.availableAt,
    ],
  );
  if (inserted.rowCount === 1) {
    const eventId = inserted.rows[0].event_id;
    await client.query(
      `SELECT pg_notify('ai_orchestrator', $1)`,
      [eventId],
    );
    return {
      emitted: true,
      eventId,
      status: inserted.rows[0].status,
    };
  }
  const existing = (await client.query(
    `SELECT event_id::text, status, created_at
       FROM ai_platform.event
      WHERE dedupe_key = $1`,
    [event.dedupeKey],
  )).rows[0];
  return {
    emitted: false,
    eventId: existing?.event_id ?? null,
    status: existing?.status ?? null,
  };
}

export async function claimNextAiEvent(
  pool,
  {
    workerId = 'ai-orchestrator',
    lockSeconds = 300,
    now = new Date(),
  } = {},
) {
  const worker = checkedText(
    workerId,
    WORKER_ID,
    'AI_WORKER_ID_INVALID',
    120,
  );
  if (
    !Number.isSafeInteger(lockSeconds)
    || lockSeconds < 30
    || lockSeconds > 3_600
  ) {
    throw new AiEventError('AI_EVENT_LOCK_INVALID');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query(
      `SELECT event_id::text, event_type, domain, entity_type, entity_id,
              dedupe_key, payload, attempts, created_at
         FROM ai_platform.event
        WHERE (
          status = 'pending' AND available_at <= $1::timestamptz
        ) OR (
          status = 'processing' AND lock_expires_at <= $1::timestamptz
        )
        ORDER BY available_at, event_id
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
      [now],
    )).rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }
    const locked = (await client.query(
      `UPDATE ai_platform.event
          SET status = 'processing',
              attempts = attempts + 1,
              locked_by = $2,
              lock_expires_at = $3::timestamptz
        WHERE event_id = $1
        RETURNING event_id::text, event_type, domain, entity_type,
                  entity_id, dedupe_key, payload, attempts`,
      [
        row.event_id,
        worker,
        new Date(now.getTime() + lockSeconds * 1_000),
      ],
    )).rows[0];
    await client.query('COMMIT');
    return locked;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function completeAiEvent(pool, eventId, now = new Date()) {
  const result = await pool.query(
    `UPDATE ai_platform.event
        SET status = 'succeeded',
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error_code = NULL,
            processed_at = $2
      WHERE event_id = $1
        AND status = 'processing'`,
    [eventId, now],
  );
  return result.rowCount === 1;
}

function safeErrorCode(value) {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/gu, '_')
    .slice(0, 120);
  return ERROR_CODE.test(normalized) ? normalized : 'AI_ORCHESTRATION_FAILED';
}

export async function failAiEvent(
  pool,
  { eventId, attempts, error, now = new Date(), maximumAttempts = 5 },
) {
  const attempt = Number(attempts);
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new AiEventError('AI_EVENT_ATTEMPT_INVALID');
  }
  const terminal = attempt >= maximumAttempts;
  const retryMinutes = Math.min(60, 2 ** Math.min(attempt, 5));
  const result = await pool.query(
    `UPDATE ai_platform.event
        SET status = $2,
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error_code = $3,
            available_at = $4::timestamptz,
            processed_at = CASE WHEN $2 = 'failed' THEN $5::timestamptz ELSE NULL END
      WHERE event_id = $1
        AND status = 'processing'`,
    [
      eventId,
      terminal ? 'failed' : 'pending',
      safeErrorCode(error),
      new Date(now.getTime() + retryMinutes * 60_000),
      now,
    ],
  );
  return {
    terminal,
    retryAt: terminal
      ? null
      : new Date(now.getTime() + retryMinutes * 60_000).toISOString(),
    updated: result.rowCount === 1,
  };
}
