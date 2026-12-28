BEGIN;

-- Presence is separate from historical hashes. A record can disappear from an
-- authoritative full catalog snapshot without deleting its observed history.
ALTER TABLE ops.change_record_state
    ADD COLUMN IF NOT EXISTS entity_present boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS absent_since timestamptz,
    ADD COLUMN IF NOT EXISTS absent_run_id uuid;

CREATE INDEX IF NOT EXISTS change_record_state_presence_idx
    ON ops.change_record_state (stream_key, entity_present, updated_at DESC);

-- Only collectors that observed every entity of a complete, successful full
-- run write here. Failed, partial, incremental and history-gap runs never
-- create a completed row and therefore can never justify a deletion.
CREATE TABLE IF NOT EXISTS ops.full_snapshot_run (
    stream_key text NOT NULL,
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    status text NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
    observed_count integer NOT NULL DEFAULT 0 CHECK (observed_count >= 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    reconciled_at timestamptz,
    reconciled_event_count integer NOT NULL DEFAULT 0 CHECK (reconciled_event_count >= 0),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (stream_key, run_id)
);

CREATE INDEX IF NOT EXISTS full_snapshot_run_pending_idx
    ON ops.full_snapshot_run (stream_key, status, completed_at DESC)
    WHERE status = 'completed' AND reconciled_at IS NULL;

CREATE TABLE IF NOT EXISTS ops.full_snapshot_record (
    stream_key text NOT NULL,
    run_id uuid NOT NULL,
    record_key text NOT NULL,
    entity jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text REFERENCES meta.source_object(sha256),
    observed_at timestamptz NOT NULL,
    PRIMARY KEY (stream_key, run_id, record_key),
    FOREIGN KEY (stream_key, run_id)
        REFERENCES ops.full_snapshot_run(stream_key, run_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS full_snapshot_record_run_idx
    ON ops.full_snapshot_record (stream_key, run_id, record_key);

-- Explicit current-state projection: history remains in change_record_state,
-- while current business views can exclude entities proven absent.
CREATE OR REPLACE VIEW ops.change_record_current AS
SELECT stream_key, record_key, entity, record_hash, first_seen_at,
       last_run_id, source_object_sha256, updated_at
  FROM ops.change_record_state
 WHERE entity_present = true;

COMMENT ON TABLE ops.full_snapshot_run IS
    'Authoritative complete full-run acknowledgements for deletion-safe current-state reconciliation';
COMMENT ON TABLE ops.full_snapshot_record IS
    'Per-run observed entity keys from complete full snapshots; not an official payload copy';
COMMENT ON VIEW ops.change_record_current IS
    'Current effective records only; history and absence evidence stay in ops.change_record_state';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '045_full_snapshot_reconciliation',
    'Deletion-safe authoritative full snapshot presence and lifecycle state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
