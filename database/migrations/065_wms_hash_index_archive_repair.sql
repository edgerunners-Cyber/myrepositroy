BEGIN;

ALTER TABLE wms.warehouse_source_record
    ADD COLUMN IF NOT EXISTS duplicate_archived_at timestamptz;
ALTER TABLE wms.item_source_record
    ADD COLUMN IF NOT EXISTS duplicate_archived_at timestamptz;
ALTER TABLE wms.inventory_balance_observation
    ADD COLUMN IF NOT EXISTS duplicate_archived_at timestamptz;
ALTER TABLE wms.inventory_lot_observation
    ADD COLUMN IF NOT EXISTS duplicate_archived_at timestamptz;

-- Preserve every historical observation. Only older exact duplicates are
-- marked archived so a partial uniqueness guarantee can be installed.
ALTER TABLE wms.warehouse_source_record
    DISABLE TRIGGER wms_warehouse_source_record_append_only;
ALTER TABLE wms.item_source_record
    DISABLE TRIGGER wms_item_source_record_append_only;
ALTER TABLE wms.inventory_balance_observation
    DISABLE TRIGGER wms_inventory_balance_observation_append_only;
ALTER TABLE wms.inventory_lot_observation
    DISABLE TRIGGER wms_inventory_lot_observation_append_only;

WITH ranked AS (
    SELECT observation_id,
           row_number() OVER (
               PARTITION BY source_account_id, external_warehouse_id, record_hash
               ORDER BY fetched_at DESC, observation_id DESC
           ) AS duplicate_rank
      FROM wms.warehouse_source_record
)
UPDATE wms.warehouse_source_record observation
   SET duplicate_archived_at = now()
  FROM ranked
 WHERE observation.observation_id = ranked.observation_id
   AND ranked.duplicate_rank > 1
   AND observation.duplicate_archived_at IS NULL;

WITH ranked AS (
    SELECT observation_id,
           row_number() OVER (
               PARTITION BY source_account_id, external_product_id,
                            external_sku, record_hash
               ORDER BY fetched_at DESC, observation_id DESC
           ) AS duplicate_rank
      FROM wms.item_source_record
)
UPDATE wms.item_source_record observation
   SET duplicate_archived_at = now()
  FROM ranked
 WHERE observation.observation_id = ranked.observation_id
   AND ranked.duplicate_rank > 1
   AND observation.duplicate_archived_at IS NULL;

WITH ranked AS (
    SELECT observation_id,
           row_number() OVER (
               PARTITION BY source_account_id, external_product_id,
                            external_sku, external_warehouse_id, record_hash
               ORDER BY fetched_at DESC, observation_id DESC
           ) AS duplicate_rank
      FROM wms.inventory_balance_observation
)
UPDATE wms.inventory_balance_observation observation
   SET duplicate_archived_at = now()
  FROM ranked
 WHERE observation.observation_id = ranked.observation_id
   AND ranked.duplicate_rank > 1
   AND observation.duplicate_archived_at IS NULL;

WITH ranked AS (
    SELECT observation_id,
           row_number() OVER (
               PARTITION BY source_account_id, external_product_id,
                            external_sku, external_warehouse_id, lot_key,
                            record_hash
               ORDER BY fetched_at DESC, observation_id DESC
           ) AS duplicate_rank
      FROM wms.inventory_lot_observation
)
UPDATE wms.inventory_lot_observation observation
   SET duplicate_archived_at = now()
  FROM ranked
 WHERE observation.observation_id = ranked.observation_id
   AND ranked.duplicate_rank > 1
   AND observation.duplicate_archived_at IS NULL;

ALTER TABLE wms.warehouse_source_record
    ENABLE TRIGGER wms_warehouse_source_record_append_only;
ALTER TABLE wms.item_source_record
    ENABLE TRIGGER wms_item_source_record_append_only;
ALTER TABLE wms.inventory_balance_observation
    ENABLE TRIGGER wms_inventory_balance_observation_append_only;
ALTER TABLE wms.inventory_lot_observation
    ENABLE TRIGGER wms_inventory_lot_observation_append_only;

CREATE UNIQUE INDEX IF NOT EXISTS wms_warehouse_source_hash_idx
    ON wms.warehouse_source_record (
        source_account_id, external_warehouse_id, record_hash
    )
    WHERE duplicate_archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS wms_item_source_hash_idx
    ON wms.item_source_record (
        source_account_id, external_product_id, external_sku, record_hash
    )
    WHERE duplicate_archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS wms_inventory_balance_hash_idx
    ON wms.inventory_balance_observation (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, record_hash
    )
    WHERE duplicate_archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS wms_inventory_lot_hash_idx
    ON wms.inventory_lot_observation (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, lot_key, record_hash
    )
    WHERE duplicate_archived_at IS NULL;

COMMENT ON COLUMN wms.item_source_record.duplicate_archived_at IS
    'Older exact duplicate retained for audit and excluded from active uniqueness.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '065_wms_hash_index_archive_repair',
    'Archive older exact WMS duplicates without deletion and install partial hash uniqueness'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
