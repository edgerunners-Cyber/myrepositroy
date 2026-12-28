BEGIN;

CREATE SCHEMA IF NOT EXISTS ops;

-- Maintenance control plane. This schema never stores official payload copies
-- and never changes raw or cleaned official data.
CREATE TABLE IF NOT EXISTS ops.stream (
    stream_key text PRIMARY KEY,
    domain text NOT NULL CHECK (domain IN ('shop', 'ads')),
    provider text NOT NULL,
    account_ref text NOT NULL,
    region text,
    dataset text NOT NULL,
    source_relation text NOT NULL,
    source_kind text NOT NULL CHECK (source_kind IN ('snapshot_versions', 'ads_index')),
    key_columns text[] NOT NULL,
    hash_column text NOT NULL,
    observed_at_column text NOT NULL DEFAULT 'fetched_at',
    ingest_watermark_column text NOT NULL,
    schedule_minutes integer NOT NULL CHECK (schedule_minutes >= 15),
    sla_minutes integer NOT NULL CHECK (sla_minutes >= 15),
    lookback_days integer CHECK (lookback_days IS NULL OR lookback_days >= 0),
    collector_script text,
    collector_command text,
    collector_args jsonb NOT NULL DEFAULT '[]'::jsonb,
    enabled boolean NOT NULL DEFAULT true,
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops.stream_status (
    stream_key text PRIMARY KEY REFERENCES ops.stream(stream_key),
    checked_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('fresh', 'late', 'stale', 'never', 'failed')),
    last_observed_at timestamptz,
    age_seconds bigint CHECK (age_seconds IS NULL OR age_seconds >= 0),
    sla_seconds bigint NOT NULL CHECK (sla_seconds >= 0),
    row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    latest_run_id uuid,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stream_status_status_idx
    ON ops.stream_status (status, checked_at DESC);

-- A scan cursor advances only after a stream has been processed successfully.
-- The first scan establishes state without turning all history into "changes".
CREATE TABLE IF NOT EXISTS ops.change_scan_state (
    stream_key text PRIMARY KEY REFERENCES ops.stream(stream_key),
    baseline_completed boolean NOT NULL DEFAULT false,
    scanned_through timestamptz,
    last_scan_started_at timestamptz,
    last_scan_completed_at timestamptz,
    last_inserted_events integer NOT NULL DEFAULT 0 CHECK (last_inserted_events >= 0),
    last_error text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Latest observed official version for each stable record key. This is compact
-- change-detection state, not an official payload copy.
CREATE TABLE IF NOT EXISTS ops.change_record_state (
    stream_key text NOT NULL REFERENCES ops.stream(stream_key),
    record_key text NOT NULL,
    entity jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    first_seen_at timestamptz NOT NULL,
    last_run_id uuid NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (stream_key, record_key)
);

CREATE INDEX IF NOT EXISTS change_record_state_updated_idx
    ON ops.change_record_state (stream_key, updated_at DESC);

-- Hash transition ledger. It records evidence of a changed official version,
-- not an interpretation of the business meaning of that change.
CREATE TABLE IF NOT EXISTS ops.change_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_key text NOT NULL UNIQUE,
    stream_key text NOT NULL REFERENCES ops.stream(stream_key),
    record_key text NOT NULL,
    entity jsonb NOT NULL DEFAULT '{}'::jsonb,
    previous_hash text NOT NULL,
    current_hash text NOT NULL,
    previous_first_seen_at timestamptz NOT NULL,
    current_first_seen_at timestamptz NOT NULL,
    previous_run_id uuid,
    current_run_id uuid,
    source_object_sha256 text,
    classification text NOT NULL DEFAULT 'hash_changed',
    review_status text NOT NULL DEFAULT 'recorded'
        CHECK (review_status IN ('recorded', 'reviewed', 'explained', 'ignored')),
    detected_at timestamptz NOT NULL DEFAULT now(),
    details jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS change_event_stream_seen_idx
    ON ops.change_event (stream_key, current_first_seen_at DESC);
CREATE INDEX IF NOT EXISTS change_event_detected_idx
    ON ops.change_event (detected_at DESC);

CREATE TABLE IF NOT EXISTS ops.work_order (
    work_order_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    dedupe_key text NOT NULL UNIQUE,
    severity text NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
    category text NOT NULL CHECK (
        category IN (
            'freshness',
            'run_failure',
            'quality_issue',
            'integrity',
            'schema_drift',
            'decision'
        )
    ),
    stream_key text REFERENCES ops.stream(stream_key),
    title text NOT NULL,
    summary text NOT NULL,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'acknowledged', 'waiting_decision', 'resolved', 'closed')),
    owner text NOT NULL DEFAULT 'maintenance-agent',
    detected_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    occurrence_count integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
    resolved_at timestamptz,
    resolution text
);

CREATE INDEX IF NOT EXISTS work_order_open_idx
    ON ops.work_order (status, severity, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS work_order_stream_idx
    ON ops.work_order (stream_key, status);

CREATE TABLE IF NOT EXISTS ops.maintenance_run (
    maintenance_run_id uuid PRIMARY KEY,
    trigger_source text NOT NULL DEFAULT 'manual',
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_message text
);

CREATE INDEX IF NOT EXISTS maintenance_run_started_idx
    ON ops.maintenance_run (started_at DESC);

-- The Ads index has an arrival clock for incremental maintenance. It is
-- operational metadata and is not part of any official TikTok payload.
ALTER TABLE ads.official_record_version
    ADD COLUMN IF NOT EXISTS indexed_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS official_record_tool_indexed_idx
    ON ads.official_record_version (tool_name, indexed_at);

-- Change detection starts from rows newly arrived in the derived/index layers,
-- so these indexes keep routine maintenance bounded by the scan window.
CREATE INDEX IF NOT EXISTS product_snapshot_maintenance_idx
    ON core.product_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS product_sku_snapshot_maintenance_idx
    ON core.product_sku_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS product_inventory_snapshot_maintenance_idx
    ON core.product_inventory_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS order_snapshot_maintenance_idx
    ON core.order_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS order_line_item_snapshot_maintenance_idx
    ON core.order_line_item_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS fulfillment_package_snapshot_maintenance_idx
    ON core.fulfillment_package_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS order_tracking_snapshot_maintenance_idx
    ON core.order_tracking_snapshot (shop_id, created_at);
CREATE INDEX IF NOT EXISTS return_snapshot_maintenance_idx
    ON core.return_snapshot (shop_id, created_at);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '013_ops_maintenance_core',
    'A1 maintenance control plane: stream registry, freshness, change events, work orders'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
