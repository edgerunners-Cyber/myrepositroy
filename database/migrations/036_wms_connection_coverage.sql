BEGIN;

ALTER TABLE wms.outbound_order_observation
    ADD COLUMN IF NOT EXISTS marketplace text,
    ADD COLUMN IF NOT EXISTS order_number text;

ALTER TABLE wms.shipment_package_observation
    ADD COLUMN IF NOT EXISTS marketplace_package_id text;

CREATE OR REPLACE VIEW wms.outbound_order_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_order_id)
       observation_id,
       provider_code,
       source_account_id,
       external_order_id,
       external_warehouse_id,
       native_status,
       native_status_text,
       official_status_category,
       placed_at,
       shipped_at,
       cancelled_at,
       official_created_at,
       official_updated_at,
       record_hash,
       fetched_at,
       run_id,
       source_endpoint,
       source_object_sha256,
       adapter_version,
       schema_version,
       marketplace,
       order_number
FROM wms.outbound_order_observation
ORDER BY
    source_account_id,
    external_order_id,
    fetched_at DESC,
    observation_id DESC;

CREATE OR REPLACE VIEW wms.shipment_package_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_package_id)
       observation_id,
       provider_code,
       source_account_id,
       external_package_id,
       external_order_id,
       external_warehouse_id,
       carrier_code,
       carrier_name,
       tracking_number,
       native_status,
       native_status_text,
       official_status_category,
       packed_at,
       shipped_at,
       delivered_at,
       official_updated_at,
       record_hash,
       fetched_at,
       run_id,
       source_endpoint,
       source_object_sha256,
       adapter_version,
       schema_version,
       marketplace_package_id
FROM wms.shipment_package_observation
ORDER BY
    source_account_id,
    external_package_id,
    fetched_at DESC,
    observation_id DESC;

CREATE UNIQUE INDEX IF NOT EXISTS wms_channel_catalog_wms_proposed_idx
    ON wms.channel_catalog_mapping (
        provider_code, source_account_id, external_product_id,
        external_sku, mapping_role
    )
    WHERE status = 'proposed'
      AND mapping_role = 'primary';

CREATE UNIQUE INDEX IF NOT EXISTS wms_external_record_link_proposed_idx
    ON wms.external_record_link (
        left_domain, left_record_type, left_record_key,
        right_domain, right_record_type, right_record_key
    )
    WHERE status = 'proposed';

ALTER TABLE wms.maintenance_run
    ADD COLUMN IF NOT EXISTS mapping_summary jsonb
        NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN wms.outbound_order_observation.marketplace IS
    'Official WMS channel marketplace; never inferred from another field.';
COMMENT ON COLUMN wms.outbound_order_observation.order_number IS
    'Channel order number preserved by WMS; exact candidate key for TikTok order_id.';
COMMENT ON COLUMN wms.shipment_package_observation.marketplace_package_id IS
    'Marketplace package identifier; exact candidate key only, never tracking data.';
COMMENT ON COLUMN wms.maintenance_run.mapping_summary IS
    'Counts-only WMS connection coverage and candidate outcome summary.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '036_wms_connection_coverage',
    'Preserve exact channel identifiers and support WMS connection coverage audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
