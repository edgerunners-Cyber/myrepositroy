import crypto from 'node:crypto';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Streams that may use absence-from-a-complete-run as deletion evidence.
 *
 * Opt-in is deliberate: incremental feeds, rolling report windows, partial
 * pagination and backfill/history-gap runs must never mark an entity absent.
 * A stream is listed here only after its collector records every entity it
 * observed for an authoritative full run.
 */
export const AUTHORITATIVE_FULL_SNAPSHOT_STREAMS = Object.freeze({
  'shop.sg.products': Object.freeze({
    recordKeyColumns: ['shop_id', 'product_id'],
  }),
  'shop.sg.skus': Object.freeze({
    recordKeyColumns: ['shop_id', 'product_id', 'sku_id'],
  }),
  'shop.sg.inventory': Object.freeze({
    recordKeyColumns: ['shop_id', 'product_id', 'sku_id', 'warehouse_id'],
  }),
});

export function supportsAuthoritativeFullSnapshot(streamKey) {
  return Object.hasOwn(AUTHORITATIVE_FULL_SNAPSHOT_STREAMS, streamKey);
}

export function authoritativeRecordKey(streamKey, record) {
  const definition = AUTHORITATIVE_FULL_SNAPSHOT_STREAMS[streamKey];
  if (!definition) {
    throw new Error(`Stream is not enrolled for full-snapshot reconciliation: ${streamKey}`);
  }
  const parts = definition.recordKeyColumns.map((column) => {
    const value = record[column];
    if (value === null || value === undefined || value === '') {
      throw new Error(`Missing full-snapshot key column ${column} for ${streamKey}`);
    }
    return String(value);
  });
  const entity = {};
  for (const column of definition.recordKeyColumns) {
    entity[column] = record[column];
  }
  return { recordKey: parts.join('|'), entity };
}

export function buildSnapshotEventKey({
  streamKey,
  recordKey,
  previousHash,
  currentHash,
  firstSeenAt,
  runId,
  classification,
}) {
  return sha256(
    `${streamKey}|${recordKey}|${previousHash}|${currentHash}|` +
    `${toIso(firstSeenAt)}|${runId}|${classification}`,
  );
}

function mergeSnapshotEntity(previousEntity, incomingEntity) {
  const previous =
    previousEntity && typeof previousEntity === 'object' && !Array.isArray(previousEntity)
      ? previousEntity
      : {};
  const incoming =
    incomingEntity && typeof incomingEntity === 'object' && !Array.isArray(incomingEntity)
      ? incomingEntity
      : {};
  return { ...previous, ...incoming };
}

/**
 * Pure reconciliation function.
 *
 * `states` are rows from ops.change_record_state (with entity_present);
 * `observed` is the complete set of entities observed by one authoritative
 * run. A record disappears only when it was present and is not in observed.
 */
export function reconcileAuthoritativeSnapshot({
  streamKey,
  states,
  observed,
  runId,
  observedAt,
}) {
  if (!Array.isArray(observed) || observed.length === 0) {
    throw new Error('Authoritative full snapshot must contain at least one observed record');
  }
  const observedAtIso = toIso(observedAt);
  if (!runId || !observedAtIso) {
    throw new Error('Authoritative full snapshot requires runId and observedAt');
  }

  const stateByKey = new Map(states.map((row) => [row.record_key, row]));
  const observedByKey = new Map();
  for (const row of observed) {
    const recordKey = row.record_key ?? row.recordKey;
    if (!recordKey || !row.record_hash) {
      throw new Error('Observed full-snapshot record requires record_key and record_hash');
    }
    observedByKey.set(recordKey, {
      recordKey,
      entity: row.entity ?? {},
      recordHash: row.record_hash,
      sourceObjectSha256: row.source_object_sha256 ?? null,
    });
  }
  if (observedByKey.size === 0) {
    throw new Error('Authoritative full snapshot must contain at least one observed record');
  }

  const events = [];
  const stateUpdates = [];

  for (const [recordKey, incoming] of observedByKey.entries()) {
    const previous = stateByKey.get(recordKey);
    if (!previous) {
      // Normal first-seen handling belongs to the incremental hash scanner.
      // The authoritative reconciliation only handles presence transitions.
      continue;
    }
    if (previous.entity_present === false) {
      const entity = mergeSnapshotEntity(previous.entity, incoming.entity);
      events.push({
        eventKey: buildSnapshotEventKey({
          streamKey,
          recordKey,
          previousHash: previous.record_hash,
          currentHash: incoming.recordHash,
          firstSeenAt: observedAtIso,
          runId,
          classification: 'entity_reappeared',
        }),
        recordKey,
        entity,
        previousHash: previous.record_hash,
        currentHash: incoming.recordHash,
        previousFirstSeenAt: previous.first_seen_at,
        currentFirstSeenAt: observedAtIso,
        previousRunId: previous.last_run_id ?? null,
        currentRunId: runId,
        sourceObjectSha256: incoming.sourceObjectSha256,
        classification: 'entity_reappeared',
        details: {
          absent_since: toIso(previous.absent_since),
          absent_run_id: previous.absent_run_id ?? null,
          authoritative_run_id: runId,
        },
      });
      stateUpdates.push({
        recordKey,
        entity,
        recordHash: incoming.recordHash,
        firstSeenAt: previous.first_seen_at,
        lastRunId: previous.last_run_id ?? runId,
        sourceObjectSha256: incoming.sourceObjectSha256 ?? previous.source_object_sha256,
        entityPresent: true,
        absentSince: null,
        absentRunId: null,
      });
    }
  }

  for (const previous of states) {
    if (previous.entity_present === false) continue;
    if (observedByKey.has(previous.record_key)) continue;
    events.push({
      eventKey: buildSnapshotEventKey({
        streamKey,
        recordKey: previous.record_key,
        previousHash: previous.record_hash,
        currentHash: previous.record_hash,
        firstSeenAt: observedAtIso,
        runId,
        classification: 'entity_disappeared',
      }),
      recordKey: previous.record_key,
      entity: previous.entity ?? {},
      previousHash: previous.record_hash,
      currentHash: previous.record_hash,
      previousFirstSeenAt: previous.first_seen_at,
      currentFirstSeenAt: observedAtIso,
      previousRunId: previous.last_run_id ?? null,
      currentRunId: runId,
      sourceObjectSha256: previous.source_object_sha256 ?? null,
      classification: 'entity_disappeared',
      details: {
        reason: 'absent_from_authoritative_full_snapshot',
        authoritative_run_id: runId,
        observed_count: observedByKey.size,
      },
    });
    stateUpdates.push({
      recordKey: previous.record_key,
      entity: previous.entity ?? {},
      recordHash: previous.record_hash,
      firstSeenAt: previous.first_seen_at,
      lastRunId: previous.last_run_id ?? runId,
      sourceObjectSha256: previous.source_object_sha256 ?? null,
      entityPresent: false,
      absentSince: observedAtIso,
      absentRunId: runId,
    });
  }

  return { events, stateUpdates };
}

export async function beginFullSnapshotRun(client, { streamKeys, runId, metadata = {} }) {
  for (const streamKey of streamKeys) {
    if (!supportsAuthoritativeFullSnapshot(streamKey)) continue;
    await client.query(
      `INSERT INTO ops.full_snapshot_run (
         stream_key, run_id, status, metadata, updated_at
       ) VALUES ($1, $2::uuid, 'in_progress', $3::jsonb, now())
       ON CONFLICT (stream_key, run_id) DO NOTHING`,
      [streamKey, runId, JSON.stringify(metadata)],
    );
  }
}

export async function recordFullSnapshotObservation(
  client,
  { streamKey, runId, entity, recordHash, sourceObjectSha256, observedAt },
) {
  const { recordKey } = authoritativeRecordKey(streamKey, entity);
  await client.query(
    `INSERT INTO ops.full_snapshot_record (
       stream_key, run_id, record_key, entity, record_hash,
       source_object_sha256, observed_at
     ) VALUES ($1, $2::uuid, $3, $4::jsonb, $5, $6, $7::timestamptz)
     ON CONFLICT (stream_key, run_id, record_key) DO UPDATE SET
       entity = EXCLUDED.entity,
       record_hash = EXCLUDED.record_hash,
       source_object_sha256 = EXCLUDED.source_object_sha256,
       observed_at = EXCLUDED.observed_at`,
    [
      streamKey,
      runId,
      recordKey,
      JSON.stringify(entity),
      recordHash,
      sourceObjectSha256,
      observedAt,
    ],
  );
  return recordKey;
}

/**
 * Mark a full run authoritative only after the collector itself succeeded and
 * every observed entity was recorded. Empty sets fail closed and never delete.
 */
export async function completeFullSnapshotRun(
  client,
  {
    streamKeys,
    runId,
    metadata = {},
    allowEmpty = false,
    incomplete = {},
  },
) {
  const results = [];
  for (const streamKey of streamKeys) {
    if (!supportsAuthoritativeFullSnapshot(streamKey)) continue;
    await beginFullSnapshotRun(client, { streamKeys: [streamKey], runId, metadata });
    const countResult = await client.query(
      `SELECT count(*)::integer AS observed_count
         FROM ops.full_snapshot_record
        WHERE stream_key = $1 AND run_id = $2::uuid`,
      [streamKey, runId],
    );
    const observedCount = Number(countResult.rows[0]?.observed_count ?? 0);
    const incompleteItems = Array.isArray(incomplete?.[streamKey])
      ? incomplete[streamKey]
      : [];
    const rejectionCodes = [];
    let identityRejectedCount = 0;
    for (const item of incompleteItems) {
      if (typeof item === 'string') {
        rejectionCodes.push(item);
        identityRejectedCount += 1;
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const count = Number(item.count ?? 1);
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error(`Invalid full-snapshot rejection count for ${streamKey}`);
      }
      if (item.code) rejectionCodes.push(String(item.code));
      identityRejectedCount += count;
    }
    const failureReasons = [];
    if (observedCount === 0 && allowEmpty !== true) {
      failureReasons.push('authoritative_snapshot_empty_or_not_fully_recorded');
    }
    if (identityRejectedCount > 0) {
      failureReasons.push('identity_rejected_records_present');
    }
    const complete = failureReasons.length === 0;
    await client.query(
      `UPDATE ops.full_snapshot_run
          SET status = $3,
              observed_count = $4,
              completed_at = CASE WHEN $3 = 'completed' THEN now() ELSE completed_at END,
              metadata = metadata || $5::jsonb,
              updated_at = now()
        WHERE stream_key = $1 AND run_id = $2::uuid`,
      [
        streamKey,
        runId,
        complete ? 'completed' : 'failed',
        observedCount,
        JSON.stringify({
          ...metadata,
          failure_reason: complete ? null : failureReasons.join(','),
          identity_rejected_count: identityRejectedCount,
          identity_rejection_codes: rejectionCodes,
        }),
      ],
    );
    results.push({
      streamKey,
      observedCount,
      complete,
      identityRejectedCount,
      failureReasons,
    });
  }
  return results;
}

/**
 * Atomically finalize a collector's authoritative snapshot.
 *
 * Any identity rejection or incomplete stream fails every enrolled stream so
 * no partial run can later justify entity disappearance.
 */
export async function finalizeAuthoritativeFullSnapshot(
  client,
  {
    streamKeys,
    runId,
    metadata = {},
    identityFailureCount = 0,
  },
) {
  const enrolledStreams = streamKeys.filter((streamKey) =>
    supportsAuthoritativeFullSnapshot(streamKey),
  );
  if (!Number.isSafeInteger(identityFailureCount) || identityFailureCount < 0) {
    throw new Error('identityFailureCount must be a non-negative safe integer');
  }
  if (identityFailureCount > 0) {
    await markFullSnapshotRunFailed(client, {
      streamKeys: enrolledStreams,
      runId,
      reason: 'authoritative_snapshot_identity_incomplete',
    });
    return {
      complete: false,
      failureReason: 'authoritative_snapshot_identity_incomplete',
      identityFailureCount,
      acknowledgements: [],
    };
  }

  const acknowledgements = await completeFullSnapshotRun(client, {
    streamKeys: enrolledStreams,
    runId,
    metadata,
  });
  const incomplete = acknowledgements.filter((result) => !result.complete);
  if (incomplete.length > 0) {
    await markFullSnapshotRunFailed(client, {
      streamKeys: enrolledStreams,
      runId,
      reason: 'authoritative_snapshot_incomplete_fail_closed',
    });
    return {
      complete: false,
      failureReason: 'authoritative_snapshot_incomplete_fail_closed',
      identityFailureCount: 0,
      acknowledgements,
      incompleteStreams: incomplete.map((result) => result.streamKey),
    };
  }
  return {
    complete: true,
    failureReason: null,
    identityFailureCount: 0,
    acknowledgements,
  };
}

export async function markFullSnapshotRunFailed(client, { streamKeys, runId, reason }) {
  for (const streamKey of streamKeys) {
    if (!supportsAuthoritativeFullSnapshot(streamKey)) continue;
    await beginFullSnapshotRun(client, { streamKeys: [streamKey], runId });
    await client.query(
      `UPDATE ops.full_snapshot_run
          SET status = 'failed',
              completed_at = NULL,
              metadata = metadata || $3::jsonb,
              updated_at = now()
        WHERE stream_key = $1 AND run_id = $2::uuid`,
      [streamKey, runId, JSON.stringify({ failure_reason: reason ?? 'collector_failed' })],
    );
  }
}

function normaliseObservedRow(row) {
  return {
    record_key: row.record_key,
    entity: row.entity ?? {},
    record_hash: row.record_hash,
    source_object_sha256: row.source_object_sha256 ?? null,
  };
}

/**
 * DB-facing reconciliation used by A1 maintenance. It only consumes completed
 * authoritative full runs and never treats a partial/failed run as deletion.
 */
export async function reconcileAuthoritativeFullSnapshot(client, stream, upperBound) {
  if (!supportsAuthoritativeFullSnapshot(stream.streamKey)) {
    return { checked: false, events: 0, runId: null };
  }
  const runResult = await client.query(
    `SELECT snapshot.run_id::text AS run_id,
            snapshot.completed_at,
            snapshot.observed_count
       FROM ops.full_snapshot_run snapshot
       JOIN meta.ingestion_run ingestion_run
         ON ingestion_run.run_id = snapshot.run_id
        AND ingestion_run.status = 'succeeded'
      WHERE snapshot.stream_key = $1
        AND snapshot.status = 'completed'
        AND snapshot.reconciled_at IS NULL
        AND snapshot.completed_at <= $2::timestamptz
      ORDER BY snapshot.completed_at DESC, snapshot.run_id DESC
      LIMIT 1`,
    [stream.streamKey, upperBound],
  );
  const run = runResult.rows[0];
  if (!run) return { checked: true, events: 0, runId: null };

  const observedResult = await client.query(
    `SELECT record_key, entity, record_hash, source_object_sha256
       FROM ops.full_snapshot_record
      WHERE stream_key = $1 AND run_id = $2::uuid
      ORDER BY record_key`,
    [stream.streamKey, run.run_id],
  );
  const declaredObservedCount = Number(run.observed_count);
  if (
    !Number.isSafeInteger(declaredObservedCount) ||
    declaredObservedCount <= 0
  ) {
    const error = new Error(
      `Completed full snapshot ${stream.streamKey}/${run.run_id} has invalid observed_count`,
    );
    error.code = 'full_snapshot_observed_count_invalid';
    error.fullSnapshotRunId = run.run_id;
    throw error;
  }
  if (observedResult.rowCount !== declaredObservedCount) {
    const error = new Error(
      `Completed full snapshot ${stream.streamKey}/${run.run_id} declared ` +
      `${declaredObservedCount} observations but contains ${observedResult.rowCount}`,
    );
    error.code = 'full_snapshot_observed_count_mismatch';
    error.fullSnapshotRunId = run.run_id;
    error.declaredObservedCount = declaredObservedCount;
    error.actualObservedCount = observedResult.rowCount;
    throw error;
  }

  const statesResult = await client.query(
    `SELECT record_key, entity, record_hash, first_seen_at,
            last_run_id::text AS last_run_id, source_object_sha256,
            entity_present, absent_since, absent_run_id::text AS absent_run_id
       FROM ops.change_record_state
      WHERE stream_key = $1`,
    [stream.streamKey],
  );
  const { events, stateUpdates } = reconcileAuthoritativeSnapshot({
    streamKey: stream.streamKey,
    states: statesResult.rows,
    observed: observedResult.rows.map(normaliseObservedRow),
    runId: run.run_id,
    observedAt: run.completed_at,
  });

  for (const event of events) {
    await client.query(
      `INSERT INTO ops.change_event (
         event_key, stream_key, record_key, entity, previous_hash, current_hash,
         previous_first_seen_at, current_first_seen_at, previous_run_id,
         current_run_id, source_object_sha256, classification, details
       ) VALUES (
         $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::uuid, $10::uuid, $11,
         $12, $13::jsonb
       )
       ON CONFLICT (event_key) DO NOTHING`,
      [
        event.eventKey,
        stream.streamKey,
        event.recordKey,
        JSON.stringify(event.entity),
        event.previousHash,
        event.currentHash,
        event.previousFirstSeenAt,
        event.currentFirstSeenAt,
        event.previousRunId,
        event.currentRunId,
        event.sourceObjectSha256,
        event.classification,
        JSON.stringify(event.details ?? {}),
      ],
    );
  }

  for (const state of stateUpdates) {
    await client.query(
      `UPDATE ops.change_record_state
          SET entity = $3::jsonb,
              record_hash = $4,
              last_run_id = $5::uuid,
              source_object_sha256 = COALESCE($6, source_object_sha256),
              entity_present = $7,
              absent_since = $8::timestamptz,
              absent_run_id = $9::uuid,
              updated_at = now()
        WHERE stream_key = $1 AND record_key = $2`,
      [
        stream.streamKey,
        state.recordKey,
        JSON.stringify(state.entity),
        state.recordHash,
        state.lastRunId,
        state.sourceObjectSha256,
        state.entityPresent,
        state.absentSince,
        state.absentRunId,
      ],
    );
  }

  await client.query(
    `UPDATE ops.full_snapshot_run
        SET reconciled_at = now(),
            reconciled_event_count = $2,
            updated_at = now()
      WHERE stream_key = $1 AND run_id = $3::uuid`,
    [stream.streamKey, events.length, run.run_id],
  );
  // Older unreconciled runs are superseded by this newer authoritative set;
  // replaying them later could falsely resurrect an older entity set.
  await client.query(
    `UPDATE ops.full_snapshot_run
        SET reconciled_at = COALESCE(reconciled_at, now()),
            metadata = metadata || '{"superseded_by_newer_full_run":true}'::jsonb,
            updated_at = now()
      WHERE stream_key = $1
        AND status = 'completed'
        AND reconciled_at IS NULL
        AND completed_at < $2::timestamptz`,
    [stream.streamKey, run.completed_at],
  );

  return {
    checked: true,
    events: events.length,
    runId: run.run_id,
    disappeared: events.filter((event) => event.classification === 'entity_disappeared').length,
    reappeared: events.filter((event) => event.classification === 'entity_reappeared').length,
  };
}
