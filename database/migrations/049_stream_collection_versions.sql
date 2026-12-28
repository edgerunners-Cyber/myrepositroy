BEGIN;

-- Customer-service A1 streams read append-only collection metadata through the
-- same generic version scanner as snapshot streams. Keep the registry
-- constraint aligned with the scanner's explicit supported source kinds.
ALTER TABLE ops.stream
    DROP CONSTRAINT IF EXISTS stream_source_kind_check;

ALTER TABLE ops.stream
    ADD CONSTRAINT stream_source_kind_check
    CHECK (source_kind IN (
        'snapshot_versions',
        'ads_index',
        'collection_versions'
    ));

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '049_stream_collection_versions',
    'Allow append-only customer-service metadata streams in A1 stream registry'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
