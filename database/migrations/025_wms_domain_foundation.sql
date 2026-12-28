BEGIN;

CREATE SCHEMA IF NOT EXISTS wms;
CREATE SCHEMA IF NOT EXISTS wms_raw;

CREATE TABLE IF NOT EXISTS wms.provider (
    provider_code text PRIMARY KEY CHECK (provider_code ~ '^[a-z][a-z0-9_]{1,63}$'),
    display_name text NOT NULL,
    adapter_version text NOT NULL,
    documentation_url text,
    openapi_url text,
    documentation_version text,
    manifest_sha256 text CHECK (
        manifest_sha256 IS NULL OR manifest_sha256 ~ '^[0-9a-f]{64}$'
    ),
    enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wms.source_account (
    source_account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    external_tenant_id text NOT NULL,
    display_name text NOT NULL,
    region text CHECK (region IS NULL OR region ~ '^[A-Z]{2}$'),
    timezone text NOT NULL,
    default_currency text CHECK (
        default_currency IS NULL OR default_currency ~ '^[A-Z]{3}$'
    ),
    credential_ref text,
    enabled boolean NOT NULL DEFAULT false,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider_code, external_tenant_id)
);

CREATE TABLE IF NOT EXISTS wms.provider_capability (
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    capability_code text NOT NULL CHECK (
        capability_code ~ '^[a-z][a-z0-9_]{1,63}$'
    ),
    support_status text NOT NULL CHECK (
        support_status IN ('supported', 'unsupported', 'unknown')
    ),
    delivery_mode text NOT NULL CHECK (
        delivery_mode IN ('snapshot', 'event', 'snapshot_and_event', 'not_applicable')
    ),
    semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    evidence_sha256 text CHECK (
        evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    verified_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_account_id, capability_code)
);

CREATE TABLE IF NOT EXISTS wms.sync_plan (
    plan_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL CHECK (dataset ~ '^[a-z][a-z0-9_]{1,63}$'),
    sync_mode text NOT NULL CHECK (
        sync_mode IN ('full', 'incremental', 'reconciliation', 'detail_refresh')
    ),
    schedule_minutes integer CHECK (
        schedule_minutes IS NULL OR schedule_minutes >= 15
    ),
    lookback_minutes integer CHECK (
        lookback_minutes IS NULL OR lookback_minutes >= 0
    ),
    enabled boolean NOT NULL DEFAULT false,
    adapter_args jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_account_id, dataset, sync_mode)
);

CREATE TABLE IF NOT EXISTS wms.sync_run (
    run_id uuid PRIMARY KEY,
    plan_id uuid REFERENCES wms.sync_plan(plan_id),
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL,
    sync_mode text NOT NULL CHECK (
        sync_mode IN ('full', 'incremental', 'reconciliation', 'detail_refresh', 'webhook_refresh')
    ),
    status text NOT NULL CHECK (
        status IN ('running', 'succeeded', 'failed', 'partial')
    ),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    window_start timestamptz,
    window_end timestamptz,
    page_count integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
    request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    record_count integer NOT NULL DEFAULT 0 CHECK (record_count >= 0),
    inserted_count integer NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
    unchanged_count integer NOT NULL DEFAULT 0 CHECK (unchanged_count >= 0),
    failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    complete_pagination boolean NOT NULL DEFAULT false,
    cursor_before jsonb,
    cursor_after jsonb,
    error_code text,
    error_summary text,
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (completed_at IS NULL OR completed_at >= started_at),
    CHECK (window_end IS NULL OR window_start IS NULL OR window_end >= window_start)
);

CREATE INDEX IF NOT EXISTS wms_sync_run_account_dataset_idx
    ON wms.sync_run (source_account_id, dataset, started_at DESC);
CREATE INDEX IF NOT EXISTS wms_sync_run_status_idx
    ON wms.sync_run (status, started_at DESC);

CREATE TABLE IF NOT EXISTS wms.sync_cursor (
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL,
    cursor_key text NOT NULL DEFAULT '',
    cursor jsonb,
    watermark timestamptz,
    last_success_run_id uuid REFERENCES wms.sync_run(run_id),
    last_success_at timestamptz,
    consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_account_id, dataset, cursor_key)
);

CREATE TABLE IF NOT EXISTS wms.webhook_delivery (
    delivery_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    event_type text NOT NULL,
    official_event_id text,
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    signature_valid boolean NOT NULL,
    received_at timestamptz NOT NULL,
    response_status integer NOT NULL CHECK (response_status BETWEEN 100 AND 599),
    processing_status text NOT NULL CHECK (
        processing_status IN ('rejected', 'queued', 'processing', 'processed', 'failed', 'ignored')
    ),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    processed_at timestamptz,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS wms_webhook_official_event_idx
    ON wms.webhook_delivery (provider_code, source_account_id, event_type, official_event_id)
    WHERE official_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS wms_webhook_processing_idx
    ON wms.webhook_delivery (processing_status, received_at);

CREATE TABLE IF NOT EXISTS wms.schema_drift (
    drift_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL,
    field_path text NOT NULL,
    drift_kind text NOT NULL CHECK (
        drift_kind IN ('missing_field', 'type_changed', 'enum_changed', 'constraint_changed')
    ),
    expected_definition text,
    observed_definition text,
    evidence_sha256 text CHECK (
        evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    status text NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'acknowledged', 'blocked', 'resolved')
    ),
    first_seen_at timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL,
    resolved_at timestamptz,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (source_account_id, dataset, field_path, drift_kind, first_seen_at)
);

CREATE TABLE IF NOT EXISTS wms.source_issue (
    issue_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL,
    record_key text,
    rule_code text NOT NULL,
    severity text NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'fatal')),
    status text NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'acknowledged', 'resolved', 'ignored')
    ),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    detected_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);

CREATE INDEX IF NOT EXISTS wms_source_issue_open_idx
    ON wms.source_issue (status, detected_at DESC);

CREATE TABLE IF NOT EXISTS wms.warehouse_location (
    physical_warehouse_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    internal_code text NOT NULL UNIQUE,
    name text NOT NULL,
    location_type text,
    region text CHECK (region IS NULL OR region ~ '^[A-Z]{2}$'),
    timezone text,
    status text NOT NULL DEFAULT 'unknown' CHECK (
        status IN ('active', 'inactive', 'unknown')
    ),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wms.warehouse_source_record (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_warehouse_id text NOT NULL,
    name text NOT NULL,
    native_status text,
    native_type text,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_warehouse_id, run_id)
);

CREATE INDEX IF NOT EXISTS wms_warehouse_source_latest_idx
    ON wms.warehouse_source_record (
        source_account_id, external_warehouse_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.warehouse_mapping (
    mapping_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    physical_warehouse_id uuid NOT NULL REFERENCES wms.warehouse_location(physical_warehouse_id),
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_warehouse_id text NOT NULL,
    relation_type text NOT NULL CHECK (
        relation_type IN ('physical', 'virtual', 'third_party', 'in_transit')
    ),
    valid_from timestamptz NOT NULL,
    valid_to timestamptz,
    approval_status text NOT NULL DEFAULT 'proposed' CHECK (
        approval_status IN ('proposed', 'approved', 'rejected', 'retired')
    ),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    proposed_by text,
    reviewed_by text,
    reviewed_at timestamptz,
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    CHECK (
        approval_status NOT IN ('approved', 'retired')
        OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS wms_warehouse_mapping_lookup_idx
    ON wms.warehouse_mapping (
        provider_code, source_account_id, external_warehouse_id,
        approval_status, valid_from, valid_to
    );

CREATE TABLE IF NOT EXISTS wms.item (
    item_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    internal_item_code text UNIQUE,
    name text,
    status text NOT NULL DEFAULT 'unknown' CHECK (
        status IN ('active', 'inactive', 'unknown')
    ),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wms.item_source_record (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    item_id uuid REFERENCES wms.item(item_id),
    external_product_id text NOT NULL,
    external_sku text NOT NULL,
    product_name text,
    native_status text,
    native_status_text text,
    uom text,
    weight numeric(20, 4),
    weight_unit text,
    dimensions jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_product_id, external_sku, run_id)
);

CREATE INDEX IF NOT EXISTS wms_item_source_latest_idx
    ON wms.item_source_record (
        source_account_id, external_product_id, external_sku,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.item_identifier (
    identifier_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_source_observation_id bigint NOT NULL
        REFERENCES wms.item_source_record(observation_id) ON DELETE RESTRICT,
    identifier_type text NOT NULL CHECK (
        identifier_type IN ('upc', 'ean', 'sku', 'merchant_code', 'central_code', 'other')
    ),
    identifier_value text NOT NULL,
    is_primary boolean NOT NULL DEFAULT false,
    UNIQUE (item_source_observation_id, identifier_type, identifier_value)
);

CREATE INDEX IF NOT EXISTS wms_item_identifier_lookup_idx
    ON wms.item_identifier (identifier_type, identifier_value);

CREATE TABLE IF NOT EXISTS wms.inventory_balance_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_product_id text NOT NULL,
    external_sku text NOT NULL,
    external_warehouse_id text NOT NULL,
    item_id uuid REFERENCES wms.item(item_id),
    physical_warehouse_id uuid REFERENCES wms.warehouse_location(physical_warehouse_id),
    on_hand_quantity numeric(20, 4),
    allocated_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    available_quantity numeric(20, 4),
    in_transit_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    native_status text,
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_occurred_at timestamptz,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, run_id
    )
);

CREATE INDEX IF NOT EXISTS wms_inventory_balance_latest_idx
    ON wms.inventory_balance_observation (
        source_account_id, external_warehouse_id, external_product_id,
        external_sku, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.inventory_lot_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_product_id text NOT NULL,
    external_sku text NOT NULL,
    external_warehouse_id text NOT NULL,
    lot_key text NOT NULL,
    lot_number text,
    central_code text,
    manufacturing_date date,
    expiry_date date,
    official_quality_status text,
    on_hand_quantity numeric(20, 4),
    available_quantity numeric(20, 4),
    allocated_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_occurred_at timestamptz,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id, external_product_id, external_sku,
        external_warehouse_id, lot_key, run_id
    )
);

CREATE INDEX IF NOT EXISTS wms_inventory_lot_latest_idx
    ON wms.inventory_lot_observation (
        source_account_id, external_warehouse_id, external_product_id,
        external_sku, lot_key, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.channel_catalog_mapping (
    mapping_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop_id text NOT NULL REFERENCES meta.authorized_shop(shop_id),
    tiktok_product_id text NOT NULL,
    tiktok_sku_id text NOT NULL,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_product_id text NOT NULL,
    external_sku text NOT NULL,
    item_id uuid REFERENCES wms.item(item_id),
    mapping_role text NOT NULL DEFAULT 'primary' CHECK (
        mapping_role IN ('primary', 'component', 'substitute')
    ),
    status text NOT NULL DEFAULT 'proposed' CHECK (
        status IN ('proposed', 'approved', 'rejected', 'retired')
    ),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    proposed_by text,
    reviewed_by text,
    reviewed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        status NOT IN ('approved', 'retired')
        OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS wms_channel_catalog_primary_approved_idx
    ON wms.channel_catalog_mapping (
        shop_id, tiktok_product_id, tiktok_sku_id, mapping_role
    )
    WHERE status = 'approved' AND mapping_role = 'primary';

CREATE TABLE IF NOT EXISTS wms.inventory_authority (
    authority_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop_id text REFERENCES meta.authorized_shop(shop_id),
    physical_warehouse_id uuid REFERENCES wms.warehouse_location(physical_warehouse_id),
    inventory_segment text NOT NULL,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_warehouse_id text,
    valid_from timestamptz NOT NULL,
    valid_to timestamptz,
    status text NOT NULL DEFAULT 'proposed' CHECK (
        status IN ('proposed', 'approved', 'rejected', 'retired')
    ),
    reason text NOT NULL,
    reviewed_by text,
    reviewed_at timestamptz,
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    CHECK (shop_id IS NOT NULL OR physical_warehouse_id IS NOT NULL),
    CHECK (
        status NOT IN ('approved', 'retired')
        OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS wms_inventory_authority_lookup_idx
    ON wms.inventory_authority (
        shop_id, physical_warehouse_id, inventory_segment,
        status, valid_from, valid_to
    );

CREATE OR REPLACE FUNCTION wms.reject_observation_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'wms observation tables are append-only';
END;
$$;

DROP TRIGGER IF EXISTS wms_warehouse_source_record_append_only
    ON wms.warehouse_source_record;
CREATE TRIGGER wms_warehouse_source_record_append_only
    BEFORE UPDATE OR DELETE ON wms.warehouse_source_record
    FOR EACH ROW EXECUTE FUNCTION wms.reject_observation_mutation();

DROP TRIGGER IF EXISTS wms_item_source_record_append_only
    ON wms.item_source_record;
CREATE TRIGGER wms_item_source_record_append_only
    BEFORE UPDATE OR DELETE ON wms.item_source_record
    FOR EACH ROW EXECUTE FUNCTION wms.reject_observation_mutation();

DROP TRIGGER IF EXISTS wms_inventory_balance_observation_append_only
    ON wms.inventory_balance_observation;
CREATE TRIGGER wms_inventory_balance_observation_append_only
    BEFORE UPDATE OR DELETE ON wms.inventory_balance_observation
    FOR EACH ROW EXECUTE FUNCTION wms.reject_observation_mutation();

DROP TRIGGER IF EXISTS wms_inventory_lot_observation_append_only
    ON wms.inventory_lot_observation;
CREATE TRIGGER wms_inventory_lot_observation_append_only
    BEFORE UPDATE OR DELETE ON wms.inventory_lot_observation
    FOR EACH ROW EXECUTE FUNCTION wms.reject_observation_mutation();

CREATE OR REPLACE VIEW wms.warehouse_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_warehouse_id)
    observation_id,
    provider_code,
    source_account_id,
    external_warehouse_id,
    name,
    native_status,
    native_type,
    record_hash,
    fetched_at,
    official_updated_at,
    run_id,
    source_endpoint,
    source_object_sha256,
    adapter_version,
    schema_version
FROM wms.warehouse_source_record
ORDER BY
    source_account_id,
    external_warehouse_id,
    fetched_at DESC,
    observation_id DESC;

CREATE OR REPLACE VIEW wms.item_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_product_id, external_sku)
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
    observation_id DESC;

CREATE OR REPLACE VIEW wms.inventory_balance_current_v1 AS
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
    observation_id DESC;

CREATE OR REPLACE VIEW wms.inventory_lot_current_v1 AS
SELECT DISTINCT ON (
    source_account_id,
    external_product_id,
    external_sku,
    external_warehouse_id,
    lot_key
)
    observation_id,
    provider_code,
    source_account_id,
    external_product_id,
    external_sku,
    external_warehouse_id,
    lot_key,
    lot_number,
    central_code,
    manufacturing_date,
    expiry_date,
    official_quality_status,
    on_hand_quantity,
    available_quantity,
    allocated_quantity,
    quarantined_quantity,
    measure_unit,
    record_hash,
    fetched_at,
    official_occurred_at,
    official_updated_at,
    run_id,
    source_endpoint,
    source_object_sha256,
    adapter_version,
    schema_version
FROM wms.inventory_lot_observation
ORDER BY
    source_account_id,
    external_product_id,
    external_sku,
    external_warehouse_id,
    lot_key,
    fetched_at DESC,
    observation_id DESC;

DO $$
DECLARE
    constraint_row record;
BEGIN
    FOR constraint_row IN
        SELECT conname
          FROM pg_constraint
         WHERE conrelid = 'ops.stream'::regclass
           AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%domain%'
    LOOP
        EXECUTE format(
            'ALTER TABLE ops.stream DROP CONSTRAINT %I',
            constraint_row.conname
        );
    END LOOP;
END;
$$;

ALTER TABLE ops.stream
    ADD CONSTRAINT ops_stream_domain_check
    CHECK (domain IN ('shop', 'ads', 'wms'));

COMMENT ON SCHEMA wms IS
    'Provider-neutral warehouse domain. TikTok and WMS stock remain separate facts.';
COMMENT ON SCHEMA wms_raw IS
    'Restricted raw warehouse evidence only. Do not store PII or signed URLs in ordinary tables.';
COMMENT ON VIEW wms.inventory_balance_current_v1 IS
    'Latest observed balance per provider account, external item and warehouse. Missing quantities stay NULL and are not inferred.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '025_wms_domain_foundation',
    'Multi-provider WMS control, master data, inventory observations, mappings, and read-only current views'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
