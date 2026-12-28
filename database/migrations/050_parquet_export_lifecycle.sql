BEGIN;

-- Verified Parquet exports are immutable release artifacts. The filesystem
-- latest.json pointer decides which verified export is active; this table keeps
-- the append-oriented audit trail and lets retention retirement be traced.
CREATE TABLE IF NOT EXISTS ops.parquet_export_registration (
    export_id text PRIMARY KEY CHECK (export_id ~ '^current-[0-9]{8}T[0-9]{6,12}Z$'),
    shop_id text NOT NULL,
    region text NOT NULL,
    relative_path text NOT NULL UNIQUE,
    generated_at timestamptz NOT NULL,
    verified_at timestamptz NOT NULL,
    registered_at timestamptz NOT NULL,
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    verification_sha256 text NOT NULL CHECK (verification_sha256 ~ '^[0-9a-f]{64}$'),
    table_count integer NOT NULL CHECK (table_count >= 0),
    row_count bigint NOT NULL CHECK (row_count >= 0),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    retention_until timestamptz NOT NULL,
    retired_at timestamptz,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (retired_at IS NULL OR retired_at >= registered_at)
);

CREATE INDEX IF NOT EXISTS parquet_export_registration_generated_idx
    ON ops.parquet_export_registration (generated_at DESC);

CREATE INDEX IF NOT EXISTS parquet_export_registration_retention_idx
    ON ops.parquet_export_registration (retired_at, retention_until)
    WHERE retired_at IS NULL;

COMMENT ON TABLE ops.parquet_export_registration IS
    'Verified immutable Parquet release registrations and retention retirement evidence; no business payloads.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '050_parquet_export_lifecycle',
    'Verified Parquet export registration, immutable release metadata and retention audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
