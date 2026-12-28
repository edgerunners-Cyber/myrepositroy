BEGIN;

CREATE TABLE IF NOT EXISTS wms.inbound_order_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_asn_id text NOT NULL,
    external_warehouse_id text NOT NULL,
    external_purchase_order_id text,
    native_status text,
    native_status_text text,
    official_status_category text,
    expected_at timestamptz,
    official_created_at timestamptz,
    official_updated_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_asn_id, run_id),
    UNIQUE (source_account_id, external_asn_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_inbound_order_latest_idx
    ON wms.inbound_order_observation (
        source_account_id, external_asn_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.inbound_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_asn_id text NOT NULL,
    external_line_id text NOT NULL,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    expected_quantity numeric(20, 4),
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_asn_id, external_line_id, run_id),
    UNIQUE (source_account_id, external_asn_id, external_line_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_inbound_line_latest_idx
    ON wms.inbound_line_observation (
        source_account_id, external_asn_id, external_line_id,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.receipt_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_grn_id text NOT NULL,
    external_receipt_line_id text NOT NULL,
    external_asn_id text,
    external_asn_line_id text,
    external_warehouse_id text NOT NULL,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    lot_number text,
    expiry_date date,
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    received_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_grn_id, external_receipt_line_id, run_id),
    UNIQUE (source_account_id, external_grn_id, external_receipt_line_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_receipt_line_latest_idx
    ON wms.receipt_line_observation (
        source_account_id, external_grn_id, external_receipt_line_id,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.outbound_order_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_order_id text NOT NULL,
    external_warehouse_id text,
    native_status text,
    native_status_text text,
    official_status_category text,
    placed_at timestamptz,
    shipped_at timestamptz,
    cancelled_at timestamptz,
    official_created_at timestamptz,
    official_updated_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_order_id, run_id),
    UNIQUE (source_account_id, external_order_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_outbound_order_latest_idx
    ON wms.outbound_order_observation (
        source_account_id, external_order_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.outbound_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_order_id text NOT NULL,
    external_line_id text NOT NULL,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    ordered_quantity numeric(20, 4),
    allocated_quantity numeric(20, 4),
    shipped_quantity numeric(20, 4),
    cancelled_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_order_id, external_line_id, run_id),
    UNIQUE (source_account_id, external_order_id, external_line_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_outbound_line_latest_idx
    ON wms.outbound_line_observation (
        source_account_id, external_order_id, external_line_id,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.shipment_package_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_package_id text NOT NULL,
    external_order_id text,
    external_warehouse_id text,
    carrier_code text,
    carrier_name text,
    tracking_number text,
    native_status text,
    native_status_text text,
    official_status_category text,
    packed_at timestamptz,
    shipped_at timestamptz,
    delivered_at timestamptz,
    official_updated_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_package_id, run_id),
    UNIQUE (source_account_id, external_package_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_shipment_package_latest_idx
    ON wms.shipment_package_observation (
        source_account_id, external_package_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.shipment_package_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_package_id text NOT NULL,
    package_line_key text NOT NULL,
    external_order_id text,
    external_order_line_id text,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id, external_package_id, package_line_key, run_id
    ),
    UNIQUE (
        source_account_id, external_package_id, package_line_key, record_hash
    )
);

CREATE INDEX IF NOT EXISTS wms_package_line_latest_idx
    ON wms.shipment_package_line_observation (
        source_account_id, external_package_id, package_line_key,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.tracking_event_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_package_id text NOT NULL,
    event_key text NOT NULL,
    external_event_id text,
    native_event_code text,
    native_event_text text,
    official_event_category text,
    event_at timestamptz,
    official_updated_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_package_id, event_key, run_id),
    UNIQUE (source_account_id, external_package_id, event_key, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_tracking_event_latest_idx
    ON wms.tracking_event_observation (
        source_account_id, external_package_id, event_key,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.return_order_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_return_id text NOT NULL,
    external_original_order_id text,
    external_warehouse_id text,
    return_type text,
    native_status text,
    native_status_text text,
    official_status_category text,
    requested_at timestamptz,
    received_at timestamptz,
    closed_at timestamptz,
    official_created_at timestamptz,
    official_updated_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_return_id, run_id),
    UNIQUE (source_account_id, external_return_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_return_order_latest_idx
    ON wms.return_order_observation (
        source_account_id, external_return_id, fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.return_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_return_id text NOT NULL,
    external_return_line_id text NOT NULL,
    external_order_line_id text,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    requested_quantity numeric(20, 4),
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_return_id, external_return_line_id, run_id),
    UNIQUE (source_account_id, external_return_id, external_return_line_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_return_line_latest_idx
    ON wms.return_line_observation (
        source_account_id, external_return_id, external_return_line_id,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.return_receipt_line_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    external_grr_id text NOT NULL,
    external_receipt_line_id text NOT NULL,
    external_return_id text,
    external_return_line_id text,
    external_warehouse_id text NOT NULL,
    external_product_id text,
    external_sku text,
    item_id uuid REFERENCES wms.item(item_id),
    lot_number text,
    expiry_date date,
    received_quantity numeric(20, 4),
    accepted_quantity numeric(20, 4),
    rejected_quantity numeric(20, 4),
    quarantined_quantity numeric(20, 4),
    measure_unit text NOT NULL DEFAULT 'unit',
    quantity_semantics jsonb NOT NULL DEFAULT '{}'::jsonb,
    received_at timestamptz,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (source_account_id, external_grr_id, external_receipt_line_id, run_id),
    UNIQUE (source_account_id, external_grr_id, external_receipt_line_id, record_hash)
);

CREATE INDEX IF NOT EXISTS wms_return_receipt_line_latest_idx
    ON wms.return_receipt_line_observation (
        source_account_id, external_grr_id, external_receipt_line_id,
        fetched_at DESC, observation_id DESC
    );

CREATE TABLE IF NOT EXISTS wms.external_record_link (
    link_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop_id text REFERENCES meta.authorized_shop(shop_id),
    left_domain text NOT NULL CHECK (left_domain IN ('tiktok', 'wms', 'erp')),
    left_record_type text NOT NULL,
    left_record_key text NOT NULL,
    right_domain text NOT NULL CHECK (right_domain IN ('tiktok', 'wms', 'erp')),
    right_record_type text NOT NULL,
    right_record_key text NOT NULL,
    status text NOT NULL DEFAULT 'proposed' CHECK (
        status IN ('proposed', 'approved', 'rejected', 'retired')
    ),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    valid_from timestamptz NOT NULL,
    valid_to timestamptz,
    proposed_by text,
    reviewed_by text,
    reviewed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    CHECK (
        status NOT IN ('approved', 'retired')
        OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS wms_external_record_link_approved_idx
    ON wms.external_record_link (
        left_domain, left_record_type, left_record_key,
        right_domain, right_record_type, right_record_key
    )
    WHERE status = 'approved';

CREATE TABLE IF NOT EXISTS wms.reconciliation_run (
    reconciliation_run_id uuid PRIMARY KEY,
    shop_id text NOT NULL REFERENCES meta.authorized_shop(shop_id),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    reconciliation_kind text NOT NULL CHECK (
        reconciliation_kind IN (
            'inventory', 'outbound_order', 'shipment', 'return'
        )
    ),
    window_start timestamptz,
    window_end timestamptz,
    status text NOT NULL CHECK (
        status IN ('running', 'succeeded', 'failed', 'partial')
    ),
    matched_count integer NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
    difference_count integer NOT NULL DEFAULT 0 CHECK (difference_count >= 0),
    unmatched_count integer NOT NULL DEFAULT 0 CHECK (unmatched_count >= 0),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    error_summary text,
    CHECK (completed_at IS NULL OR completed_at >= started_at),
    CHECK (window_end IS NULL OR window_start IS NULL OR window_end >= window_start)
);

CREATE TABLE IF NOT EXISTS wms.reconciliation_result (
    result_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reconciliation_run_id uuid NOT NULL
        REFERENCES wms.reconciliation_run(reconciliation_run_id),
    record_type text NOT NULL,
    record_key text NOT NULL,
    result_code text NOT NULL,
    severity text NOT NULL CHECK (
        severity IN ('info', 'warning', 'error', 'fatal')
    ),
    expected_facts jsonb,
    observed_facts jsonb,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'acknowledged', 'resolved', 'ignored')
    ),
    detected_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);

CREATE INDEX IF NOT EXISTS wms_reconciliation_result_open_idx
    ON wms.reconciliation_result (reconciliation_run_id, status, severity);

CREATE OR REPLACE FUNCTION wms.reject_fulfillment_observation_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'wms fulfillment observation tables are append-only';
END;
$$;

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'inbound_order_observation',
        'inbound_line_observation',
        'receipt_line_observation',
        'outbound_order_observation',
        'outbound_line_observation',
        'shipment_package_observation',
        'shipment_package_line_observation',
        'tracking_event_observation',
        'return_order_observation',
        'return_line_observation',
        'return_receipt_line_observation'
    ]
    LOOP
        EXECUTE format(
            'DROP TRIGGER IF EXISTS %I ON wms.%I',
            table_name || '_append_only',
            table_name
        );
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON wms.%I '
            'FOR EACH ROW EXECUTE FUNCTION wms.reject_fulfillment_observation_mutation()',
            table_name || '_append_only',
            table_name
        );
    END LOOP;
END;
$$;

CREATE OR REPLACE VIEW wms.inbound_order_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_asn_id) *
FROM wms.inbound_order_observation
ORDER BY source_account_id, external_asn_id, fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.inbound_line_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_asn_id, external_line_id) *
FROM wms.inbound_line_observation
ORDER BY
    source_account_id, external_asn_id, external_line_id,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.receipt_line_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_grn_id, external_receipt_line_id) *
FROM wms.receipt_line_observation
ORDER BY
    source_account_id, external_grn_id, external_receipt_line_id,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.outbound_order_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_order_id) *
FROM wms.outbound_order_observation
ORDER BY source_account_id, external_order_id, fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.outbound_line_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_order_id, external_line_id) *
FROM wms.outbound_line_observation
ORDER BY
    source_account_id, external_order_id, external_line_id,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.shipment_package_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_package_id) *
FROM wms.shipment_package_observation
ORDER BY
    source_account_id, external_package_id, fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.shipment_package_line_current_v1 AS
SELECT DISTINCT ON (
    source_account_id, external_package_id, package_line_key
) *
FROM wms.shipment_package_line_observation
ORDER BY
    source_account_id, external_package_id, package_line_key,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.tracking_event_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_package_id, event_key) *
FROM wms.tracking_event_observation
ORDER BY
    source_account_id, external_package_id, event_key,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.return_order_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_return_id) *
FROM wms.return_order_observation
ORDER BY
    source_account_id, external_return_id, fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.return_line_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_return_id, external_return_line_id) *
FROM wms.return_line_observation
ORDER BY
    source_account_id, external_return_id, external_return_line_id,
    fetched_at DESC, observation_id DESC;

CREATE OR REPLACE VIEW wms.return_receipt_line_current_v1 AS
SELECT DISTINCT ON (source_account_id, external_grr_id, external_receipt_line_id) *
FROM wms.return_receipt_line_observation
ORDER BY
    source_account_id, external_grr_id, external_receipt_line_id,
    fetched_at DESC, observation_id DESC;

COMMENT ON TABLE wms.inbound_order_observation IS
    'Append-only ASN or purchase inbound header observation. Native status is preserved.';
COMMENT ON TABLE wms.receipt_line_observation IS
    'Append-only GRN receipt line observation. Missing quantities remain NULL.';
COMMENT ON TABLE wms.outbound_order_observation IS
    'Append-only WMS outbound header observation. TikTok order state stays in its own domain.';
COMMENT ON TABLE wms.shipment_package_observation IS
    'Append-only package observation. One order may have multiple packages.';
COMMENT ON TABLE wms.tracking_event_observation IS
    'Append-only carrier event observation. Recipient address and signed URLs are forbidden.';
COMMENT ON TABLE wms.return_order_observation IS
    'Append-only warehouse return observation. TikTok refund completion is not warehouse receipt.';
COMMENT ON TABLE wms.return_receipt_line_observation IS
    'Append-only GRR and inspection line observation.';
COMMENT ON TABLE wms.external_record_link IS
    'Auditable cross-domain links. Approved links require reviewer and timestamp.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '026_wms_fulfillment_returns',
    'Provider-neutral WMS inbound, GRN, outbound, packages, tracking, returns, GRR, links, and reconciliation shell'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
