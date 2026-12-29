BEGIN;

-- Keep item projections consistent with complete-snapshot change events.
-- A later active observation can restore an identity that was previously
-- retired by a full snapshot.
CREATE OR REPLACE VIEW wms.item_current_v1 AS
WITH latest_observation AS (
    SELECT DISTINCT ON (
        source_account_id,
        external_product_id,
        external_sku
    )
        observation_id,
        provider_code,
        source_account_id,
        item_id,
        external_product_id,
        external_sku,
        product_name,
        native_status,
        native_status_text,
        uom,
        weight,
        weight_unit,
        dimensions,
        record_hash,
        fetched_at,
        official_updated_at,
        run_id,
        source_endpoint,
        source_object_sha256,
        adapter_version,
        schema_version
    FROM wms.item_source_record
    ORDER BY
        source_account_id,
        external_product_id,
        external_sku,
        fetched_at DESC,
        observation_id DESC
)
SELECT latest_observation.*
FROM latest_observation
WHERE COALESCE((
    SELECT event.change_kind
    FROM wms.change_event event
    WHERE event.provider_code = latest_observation.provider_code
      AND event.source_account_id = latest_observation.source_account_id
      AND event.dataset = 'product'
      AND event.record_key =
          latest_observation.external_product_id || ':' ||
          latest_observation.external_sku
    ORDER BY event.fetched_at DESC, event.change_event_id DESC
    LIMIT 1
), 'retained') <> 'removed';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '064_wms_item_current_removal_state',
    'Hide retired item identities while retaining current active item rows'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
