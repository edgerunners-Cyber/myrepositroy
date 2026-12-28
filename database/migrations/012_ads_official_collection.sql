BEGIN;

CREATE SCHEMA IF NOT EXISTS ads;

-- Read-only TikTok Ads data is archived first as immutable official payloads.
-- JSONB rows are an index over the original response object, not a replacement
-- for it. Field names, enums, dates, currencies, and nulls stay unchanged.
CREATE TABLE IF NOT EXISTS ads.official_tool_run (
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    tool_name text NOT NULL,
    status text NOT NULL CHECK (status IN ('succeeded', 'empty', 'skipped', 'error')),
    request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    response_count integer NOT NULL DEFAULT 0 CHECK (response_count >= 0),
    row_count integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    last_api_code bigint,
    last_api_message text,
    latest_fetched_at timestamptz,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (run_id, tool_name)
);

CREATE TABLE IF NOT EXISTS ads.official_record_version (
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    tool_name text NOT NULL,
    record_type text NOT NULL,
    record_key text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    fetched_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (
        run_id,
        tool_name,
        record_type,
        record_key,
        record_hash
    )
);

CREATE INDEX IF NOT EXISTS official_record_tool_idx
    ON ads.official_record_version (tool_name, fetched_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '012_ads_official_collection',
    'Official read-only TikTok Ads payload index and per-tool collection coverage'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
