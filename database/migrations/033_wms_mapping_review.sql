BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS wms_channel_catalog_primary_active_idx
    ON wms.channel_catalog_mapping (
        shop_id, tiktok_product_id, tiktok_sku_id,
        provider_code, source_account_id, mapping_role
    )
    WHERE status IN ('proposed', 'approved')
      AND mapping_role = 'primary';

CREATE TABLE IF NOT EXISTS wms.review_event (
    review_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_type text NOT NULL CHECK (
        entity_type IN (
            'sku_mapping',
            'warehouse_mapping',
            'inventory_authority',
            'external_record_link'
        )
    ),
    entity_id bigint NOT NULL CHECK (entity_id > 0),
    decision text NOT NULL CHECK (
        decision IN ('approved', 'rejected', 'retired')
    ),
    reviewed_by text NOT NULL CHECK (length(btrim(reviewed_by)) > 0),
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
    reviewed_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wms_review_event_entity_idx
    ON wms.review_event (entity_type, entity_id, reviewed_at DESC);

CREATE OR REPLACE FUNCTION wms.reject_review_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'wms review events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS wms_review_event_append_only
    ON wms.review_event;
CREATE TRIGGER wms_review_event_append_only
    BEFORE UPDATE OR DELETE ON wms.review_event
    FOR EACH ROW EXECUTE FUNCTION wms.reject_review_event_mutation();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '033_wms_mapping_review',
    'Enforce single active SKU proposal and append-only WMS review evidence'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
