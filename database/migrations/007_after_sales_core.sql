BEGIN;

-- Structured after-sales projections omit warehouse addresses, shipment
-- tracking identifiers and credential-like keys. Complete raw responses stay
-- in the restricted immutable object store.
CREATE TABLE IF NOT EXISTS core.warehouse_snapshot (
    shop_id text NOT NULL,
    warehouse_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    entity_id text,
    warehouse_name text,
    warehouse_type text,
    sub_type text,
    effect_status text,
    is_default boolean,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, warehouse_id, record_hash)
);

CREATE INDEX IF NOT EXISTS warehouse_latest_idx
    ON core.warehouse_snapshot (shop_id, warehouse_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS warehouse_status_idx
    ON core.warehouse_snapshot (shop_id, warehouse_type, sub_type, effect_status);

CREATE TABLE IF NOT EXISTS core.return_snapshot (
    shop_id text NOT NULL,
    return_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    order_id text,
    combined_return_id text,
    return_type text,
    return_status text,
    role text,
    return_reason text,
    return_reason_text text,
    shipment_type text,
    handover_method text,
    return_method text,
    is_combined_return boolean,
    currency char(3),
    refund_amount_minor bigint,
    refund_subtotal_minor bigint,
    refund_shipping_fee_minor bigint,
    refund_tax_minor bigint,
    buyer_service_fee_minor bigint,
    product_platform_discount_minor bigint,
    product_seller_discount_minor bigint,
    shipping_fee_platform_discount_minor bigint,
    shipping_fee_seller_discount_minor bigint,
    buyer_paid_return_shipping_fee_minor bigint,
    seller_paid_return_shipping_fee_minor bigint,
    platform_paid_return_shipping_fee_minor bigint,
    line_item_count integer NOT NULL CHECK (line_item_count >= 0),
    source_created_at timestamptz,
    source_updated_at timestamptz,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, return_id, record_hash)
);

CREATE INDEX IF NOT EXISTS return_latest_idx
    ON core.return_snapshot (shop_id, return_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS return_order_idx
    ON core.return_snapshot (shop_id, order_id, source_created_at DESC);
CREATE INDEX IF NOT EXISTS return_status_idx
    ON core.return_snapshot (shop_id, return_type, return_status, source_updated_at DESC);

CREATE TABLE IF NOT EXISTS core.return_line_item_snapshot (
    shop_id text NOT NULL,
    return_id text NOT NULL,
    return_line_item_id text NOT NULL,
    return_record_hash text NOT NULL,
    item_record_hash text NOT NULL CHECK (item_record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    order_line_item_id text,
    sku_id text,
    seller_sku text,
    sku_name text,
    product_name text,
    currency char(3),
    refund_amount_minor bigint,
    refund_subtotal_minor bigint,
    refund_shipping_fee_minor bigint,
    refund_tax_minor bigint,
    buyer_service_fee_minor bigint,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, return_id, return_line_item_id, return_record_hash),
    CONSTRAINT return_line_item_parent_fk
        FOREIGN KEY (shop_id, return_id, return_record_hash)
        REFERENCES core.return_snapshot (shop_id, return_id, record_hash)
);

CREATE INDEX IF NOT EXISTS return_line_item_sku_idx
    ON core.return_line_item_snapshot (shop_id, sku_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS return_line_item_order_line_idx
    ON core.return_line_item_snapshot (shop_id, order_line_item_id, fetched_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '007_after_sales_core',
    'Versioned warehouses, returns and return line items with redacted structured payloads'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
