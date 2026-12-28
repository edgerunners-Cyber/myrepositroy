BEGIN;

CREATE TABLE IF NOT EXISTS wms_raw.object (
    raw_object_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    raw_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    dataset text NOT NULL,
    operation_id text NOT NULL,
    http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    content_type text NOT NULL DEFAULT 'application/json',
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    encryption_algorithm text NOT NULL CHECK (
        encryption_algorithm IN ('aes-256-gcm')
    ),
    storage_rel_path text NOT NULL UNIQUE CHECK (
        storage_rel_path !~* '^[a-z]+://'
        AND storage_rel_path NOT LIKE '%..%'
        AND storage_rel_path NOT LIKE '%signature=%'
        AND storage_rel_path NOT LIKE '%token=%'
    ),
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        provider_code,
        source_account_id,
        raw_object_sha256,
        operation_id,
        fetched_at
    )
);

CREATE INDEX IF NOT EXISTS wms_raw_object_account_latest_idx
    ON wms_raw.object (source_account_id, dataset, fetched_at DESC);

CREATE TABLE IF NOT EXISTS wms.sync_stage (
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id) ON DELETE CASCADE,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    dataset text NOT NULL,
    record_key text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    payload jsonb NOT NULL,
    staged_at timestamptz NOT NULL,
    PRIMARY KEY (run_id, ordinal)
);

CREATE INDEX IF NOT EXISTS wms_sync_stage_record_idx
    ON wms.sync_stage (run_id, record_key);

CREATE TABLE IF NOT EXISTS wms.change_event (
    change_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL,
    record_key text NOT NULL,
    change_kind text NOT NULL CHECK (
        change_kind IN ('created', 'updated', 'removed')
    ),
    previous_hash text CHECK (
        previous_hash IS NULL OR previous_hash ~ '^[0-9a-f]{64}$'
    ),
    current_hash text NOT NULL CHECK (current_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_account_id, dataset, record_key, current_hash, run_id),
    CHECK (change_kind <> 'updated' OR previous_hash IS NOT NULL),
    CHECK (previous_hash IS NULL OR previous_hash <> current_hash)
);

CREATE INDEX IF NOT EXISTS wms_change_event_latest_idx
    ON wms.change_event (source_account_id, dataset, fetched_at DESC);

CREATE TABLE IF NOT EXISTS wms.merchant_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_merchant_id text NOT NULL,
    business_name text,
    merchant_type text,
    company_prefix text,
    native_status text,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_merchant_id, run_id),
    UNIQUE (source_account_id, external_merchant_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_merchant_latest_idx
    ON wms.merchant_observation (
        source_account_id, external_merchant_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.item_inventory_summary_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_product_id text NOT NULL,
    external_sku text NOT NULL,
    on_hand_quantity numeric(20, 4),
    allocated_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    available_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{"scope":"official_product_summary"}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_product_id, external_sku, run_id),
    UNIQUE (
        source_account_id, external_product_id, external_sku, record_hash
    )
);

CREATE INDEX IF NOT EXISTS wms_item_inventory_summary_latest_idx
    ON wms.item_inventory_summary_observation (
        source_account_id, external_product_id, external_sku,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.inbound_warehouse_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_asn_id text NOT NULL,
    external_asn_line_id text NOT NULL,
    breakdown_key text NOT NULL,
    external_warehouse_id text,
    external_product_id text,
    external_sku text,
    expected_quantity numeric(20, 4),
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{"scope":"official_warehouse_breakdown"}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id, external_asn_id, external_asn_line_id,
        breakdown_key, run_id
    ),
    UNIQUE (
        source_account_id, external_asn_id, external_asn_line_id,
        breakdown_key, record_hash
    )
);

CREATE INDEX IF NOT EXISTS wms_inbound_warehouse_latest_idx
    ON wms.inbound_warehouse_observation (
        source_account_id, external_asn_id, external_asn_line_id,
        breakdown_key, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.return_warehouse_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_return_id text NOT NULL,
    external_return_line_id text NOT NULL,
    breakdown_key text NOT NULL,
    external_warehouse_id text,
    external_product_id text,
    external_sku text,
    expected_quantity numeric(20, 4),
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{"scope":"official_warehouse_breakdown"}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id, external_return_id, external_return_line_id,
        breakdown_key, run_id
    ),
    UNIQUE (
        source_account_id, external_return_id, external_return_line_id,
        breakdown_key, record_hash
    )
);

CREATE INDEX IF NOT EXISTS wms_return_warehouse_latest_idx
    ON wms.return_warehouse_observation (
        source_account_id, external_return_id, external_return_line_id,
        breakdown_key, fetched_at DESC, observation_id DESC
    );

-- The official ASN header has no mandatory warehouse field. Preserve NULL;
-- warehouse-specific values live in the breakdown table.
ALTER TABLE wms.inbound_order_observation
    ALTER COLUMN external_warehouse_id DROP NOT NULL;

-- Boostware GRR warehouse entries permit a NULL warehouse ID when metadata is
-- unavailable. NULL is retained instead of inventing a warehouse.
ALTER TABLE wms.receipt_line_observation
    ALTER COLUMN external_warehouse_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS wms_warehouse_source_hash_idx
    ON wms.warehouse_source_record (
        source_account_id, external_warehouse_id, record_hash
    );

CREATE UNIQUE INDEX IF NOT EXISTS wms_item_source_hash_idx
    ON wms.item_source_record (
        source_account_id, external_product_id, external_sku, record_hash
    );

CREATE UNIQUE INDEX IF NOT EXISTS wms_inventory_balance_hash_idx
    ON wms.inventory_balance_observation (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, record_hash
    );

CREATE UNIQUE INDEX IF NOT EXISTS wms_inventory_lot_hash_idx
    ON wms.inventory_lot_observation (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, lot_key, record_hash
    );

CREATE OR REPLACE FUNCTION wms.reject_runtime_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'wms runtime observation tables are append-only';
END;
$$;

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'change_event',
        'merchant_observation',
        'item_inventory_summary_observation',
        'inbound_warehouse_observation',
        'return_warehouse_observation'
    ]
    LOOP
        EXECUTE format(
            'DROP TRIGGER IF EXISTS %I ON wms.%I',
            table_name || '_append_only',
            table_name
        );
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON wms.%I '
            'FOR EACH ROW EXECUTE FUNCTION wms.reject_runtime_append_only_mutation()',
            table_name || '_append_only',
            table_name
        );
    END LOOP;
END;
$$;

CREATE OR REPLACE VIEW wms.merchant_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_merchant_id) *
FROM wms.merchant_observation
ORDER BY
    source_account_id, external_merchant_id,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.item_inventory_summary_current_v1 AS
SELECT DISTINCT ON (
    source_account_id, external_product_id, external_sku
) *
FROM wms.item_inventory_summary_observation
ORDER BY
    source_account_id, external_product_id, external_sku,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.inbound_warehouse_current_v1 AS
SELECT DISTINCT ON (
    source_account_id, external_asn_id, external_asn_line_id, breakdown_key
) *
FROM wms.inbound_warehouse_observation
ORDER BY
    source_account_id, external_asn_id, external_asn_line_id, breakdown_key,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.return_warehouse_current_v1 AS
SELECT DISTINCT ON (
    source_account_id, external_return_id, external_return_line_id,
    breakdown_key
) *
FROM wms.return_warehouse_observation
ORDER BY
    source_account_id, external_return_id, external_return_line_id,
    breakdown_key, fetched_at DESC, observation_id DESC;

COMMENT ON TABLE wms_raw.object IS
    'Metadata for encrypted restricted raw WMS responses. No payload, token, signed URL, or recipient data.';
COMMENT ON TABLE wms.change_event IS
    'Append-only business-record change log. System fetch time is not an official update time.';
COMMENT ON TABLE wms.item_inventory_summary_observation IS
    'Official product-level inventory summary. It is not summed with warehouse breakouts.';
COMMENT ON TABLE wms.inbound_warehouse_observation IS
    'Official ASN warehouse breakdown. It is not summed with line totals.';
COMMENT ON TABLE wms.return_warehouse_observation IS
    'Official return warehouse breakdown. It is not summed with line totals.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '027_wms_runtime_support',
    'WMS runtime staging, encrypted raw metadata, change events, merchant and inventory summaries, warehouse breakouts, and append-only views'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
