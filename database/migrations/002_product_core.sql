BEGIN;

CREATE TABLE IF NOT EXISTS core.product_snapshot (
    shop_id text NOT NULL,
    product_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    source_created_at timestamptz,
    source_updated_at timestamptz,
    title text,
    status text,
    is_not_for_sale boolean,
    has_draft boolean,
    selling_format text,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, product_id, record_hash)
);

CREATE INDEX IF NOT EXISTS product_snapshot_latest_lookup_idx
    ON core.product_snapshot (shop_id, product_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS product_snapshot_status_idx
    ON core.product_snapshot (shop_id, status, fetched_at DESC);

CREATE TABLE IF NOT EXISTS core.product_sku_snapshot (
    shop_id text NOT NULL,
    product_id text NOT NULL,
    sku_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    seller_sku text,
    currency char(3),
    tax_exclusive_price numeric,
    sale_price numeric,
    starting_bid_price numeric,
    inventory_quantity bigint,
    backorder_quantity bigint,
    status text,
    deactivation_source text,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, sku_id, record_hash)
);

CREATE INDEX IF NOT EXISTS product_sku_snapshot_product_idx
    ON core.product_sku_snapshot (shop_id, product_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS core.product_inventory_snapshot (
    shop_id text NOT NULL,
    product_id text NOT NULL,
    sku_id text NOT NULL,
    warehouse_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    quantity bigint,
    backorder_quantity bigint,
    handling_time integer,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, sku_id, warehouse_id, record_hash)
);

CREATE INDEX IF NOT EXISTS product_inventory_snapshot_product_idx
    ON core.product_inventory_snapshot (shop_id, product_id, fetched_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES ('002_product_core', 'Versioned product, SKU and warehouse inventory snapshots')
ON CONFLICT (version) DO NOTHING;

COMMIT;
