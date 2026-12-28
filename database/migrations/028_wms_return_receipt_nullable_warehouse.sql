BEGIN;

-- Official GRR entries may omit warehouse metadata. Preserve NULL instead of
-- inventing an external warehouse identifier.
ALTER TABLE wms.return_receipt_line_observation
    ALTER COLUMN external_warehouse_id DROP NOT NULL;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '028_wms_return_receipt_nullable_warehouse',
    'Allow missing official warehouse metadata on WMS return receipt lines'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
