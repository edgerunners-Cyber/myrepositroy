BEGIN;

ALTER TABLE wms.sync_stage
    ADD COLUMN IF NOT EXISTS source_endpoint text,
    ADD COLUMN IF NOT EXISTS source_object_sha256 text
        REFERENCES meta.source_object(sha256);

CREATE INDEX IF NOT EXISTS wms_sync_stage_source_object_idx
    ON wms.sync_stage (source_object_sha256)
    WHERE source_object_sha256 IS NOT NULL;

COMMENT ON COLUMN wms.sync_stage.source_endpoint IS
    'Official read endpoint or normalized operation that produced this staged record.';
COMMENT ON COLUMN wms.sync_stage.source_object_sha256 IS
    'SHA-256 of the encrypted raw response containing this staged record.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '032_wms_sync_stage_provenance',
    'Preserve page-level source endpoint and raw object hash through WMS staging'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
