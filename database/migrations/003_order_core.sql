BEGIN;

-- Raw API responses remain complete and immutable in the object store.
-- core.order_snapshot.payload is a recursively redacted copy for ordinary
-- analytics. Buyer contact, address, identity and tracking fields are not
-- duplicated into this schema.
CREATE TABLE IF NOT EXISTS core.order_snapshot (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    source_created_at timestamptz,
    source_updated_at timestamptz,
    paid_at timestamptz,
    rts_at timestamptz,
    collection_at timestamptz,
    delivery_at timestamptz,
    status text,
    order_type text,
    commerce_platform text,
    fulfillment_type text,
    delivery_type text,
    shipping_type text,
    payment_method_name text,
    warehouse_id text,
    currency char(3),
    line_item_count integer NOT NULL CHECK (line_item_count >= 0),
    package_count integer NOT NULL CHECK (package_count >= 0),
    is_cod boolean,
    is_sample_order boolean,
    is_replacement_order boolean,
    is_refundable_sample boolean,
    is_on_hold_order boolean,
    authentication_required boolean,
    payment_buyer_service_fee_minor bigint,
    payment_original_shipping_fee_minor bigint,
    payment_original_total_product_price_minor bigint,
    payment_platform_discount_minor bigint,
    payment_product_tax_minor bigint,
    payment_seller_discount_minor bigint,
    payment_shipping_fee_minor bigint,
    payment_shipping_fee_cofunded_discount_minor bigint,
    payment_shipping_fee_platform_discount_minor bigint,
    payment_shipping_fee_seller_discount_minor bigint,
    payment_shipping_fee_tax_minor bigint,
    payment_sub_total_minor bigint,
    payment_tax_minor bigint,
    payment_total_amount_minor bigint,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, order_id, record_hash)
);

CREATE INDEX IF NOT EXISTS order_snapshot_latest_lookup_idx
    ON core.order_snapshot (shop_id, order_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS order_snapshot_status_idx
    ON core.order_snapshot (shop_id, status, source_created_at DESC);
CREATE INDEX IF NOT EXISTS order_snapshot_updated_idx
    ON core.order_snapshot (shop_id, source_updated_at DESC);

CREATE TABLE IF NOT EXISTS core.order_line_item_snapshot (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    line_item_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    order_record_hash text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    product_id text,
    sku_id text,
    seller_sku text,
    product_name text,
    sku_name text,
    sku_type text,
    display_status text,
    package_id text,
    package_status text,
    is_gift boolean,
    currency char(3),
    original_price_minor bigint,
    sale_price_minor bigint,
    platform_discount_minor bigint,
    seller_discount_minor bigint,
    buyer_service_fee_minor bigint,
    gift_retail_price_minor bigint,
    shipping_vat_amount_minor bigint,
    shipping_vat_rate_source text,
    shipping_provider_id text,
    shipping_provider_name text,
    room_id text,
    source_rts_at timestamptz,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, order_id, line_item_id, record_hash),
    CONSTRAINT order_line_item_order_fk
        FOREIGN KEY (shop_id, order_id, order_record_hash)
        REFERENCES core.order_snapshot (shop_id, order_id, record_hash)
);

CREATE INDEX IF NOT EXISTS order_line_item_product_idx
    ON core.order_line_item_snapshot (shop_id, product_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS order_line_item_sku_idx
    ON core.order_line_item_snapshot (shop_id, sku_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS core.order_package_snapshot (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    package_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    order_record_hash text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, order_id, package_id, record_hash),
    CONSTRAINT order_package_order_fk
        FOREIGN KEY (shop_id, order_id, order_record_hash)
        REFERENCES core.order_snapshot (shop_id, order_id, record_hash)
);

INSERT INTO meta.schema_migration (version, description)
VALUES ('003_order_core', 'Versioned orders, line items and packages with minor-unit amounts and redacted analytics payload')
ON CONFLICT (version) DO NOTHING;

COMMIT;
