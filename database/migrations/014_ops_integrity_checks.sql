BEGIN;

-- Cursor and result of A1 source-completeness checks. This is maintenance
-- metadata only; it does not copy or change official payloads.
CREATE TABLE IF NOT EXISTS ops.integrity_scan_state (
    stream_key text PRIMARY KEY REFERENCES ops.stream(stream_key),
    scanned_through timestamptz,
    last_checked_at timestamptz,
    last_full_checked_at timestamptz,
    last_ok boolean,
    finding_count integer NOT NULL DEFAULT 0 CHECK (finding_count >= 0),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- A source object is immutable and content-addressed by SHA-256. Cache the
-- last successful filesystem verification so routine A1 runs only re-read new
-- objects; full daily checks still re-verify unchanged objects.
CREATE TABLE IF NOT EXISTS ops.source_object_check (
    sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    checked_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('ok', 'error')),
    reason text,
    actual_sha256 text,
    actual_byte_size bigint CHECK (
        actual_byte_size IS NULL OR actual_byte_size >= 0
    ),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS source_object_check_recheck_idx
    ON ops.source_object_check (status, checked_at);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '014_ops_integrity_checks',
    'A1 source completeness cursors and immutable object verification cache'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
