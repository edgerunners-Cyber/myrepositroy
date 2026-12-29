BEGIN;

-- The same immutable encrypted object may be fetched again at another time,
-- by another operation, or by another WMS account. The encrypted file path is
-- content-addressed and already verified against its SHA-256; meta.source_object
-- owns the global path uniqueness. wms_raw.object keeps fetch-level references.
ALTER TABLE wms_raw.object
    DROP CONSTRAINT IF EXISTS object_storage_rel_path_key;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '059_wms_raw_shared_content_path',
    'Allow multiple raw fetch references to one immutable encrypted content path'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
