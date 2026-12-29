BEGIN;

-- A complete snapshot may retire an identity and replace it with a corrected
-- identity. Keep the latest observation per identity, but do not expose an
-- identity whose latest change event is "removed".
CREATE OR REPLACE VIEW wms.inventory_balance_current_v1 AS
WITH latest_observation AS (
    SELECT DISTINCT ON (
        source_account_id,
        external_product_id,
        external_sku,
        external_warehouse_id
    )
        observation_id,
        provider_code,
        source_account_id,
        external_product_id,
        external_sku,
        external_warehouse_id,
        item_id,
        physical_warehouse_id,
        on_hand_quantity,
        allocated_quantity,
        quarantined_quantity,
        available_quantity,
        in_transit_quantity,
        measure_unit,
        native_status,
        quantity_semantics,
        record_hash,
        fetched_at,
        official_occurred_at,
        official_updated_at,
        run_id,
        source_endpoint,
        source_object_sha256,
        adapter_version,
        schema_version
    FROM wms.inventory_balance_observation
    ORDER BY
        source_account_id,
        external_product_id,
        external_sku,
        external_warehouse_id,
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
      AND event.dataset = 'inventory_balance'
      AND event.record_key =
          latest_observation.external_sku || ':' ||
          latest_observation.external_warehouse_id
    ORDER BY event.fetched_at DESC, event.change_event_id DESC
    LIMIT 1
), 'retained') <> 'removed';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '063_wms_inventory_current_removal_state',
    'Hide retired inventory identities while retaining current active balance rows'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
