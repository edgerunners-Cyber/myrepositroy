BEGIN;

-- The official warehouse payload can omit its display name. Missing source
-- values remain NULL and are not replaced with a guessed label.
ALTER TABLE wms.warehouse_source_record
    ALTER COLUMN name DROP NOT NULL;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '029_wms_warehouse_name_nullable',
    'Allow missing official WMS warehouse names without substituting guessed values'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
