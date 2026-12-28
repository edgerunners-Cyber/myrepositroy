BEGIN;

CREATE TABLE IF NOT EXISTS core.fulfillment_package_snapshot (
    shop_id text NOT NULL,
    package_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    status text,
    shipping_provider_id text,
    shipping_provider_name text,
    source_created_at timestamptz,
    source_updated_at timestamptz,
    order_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    order_line_item_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    order_count integer NOT NULL CHECK (order_count >= 0),
    order_line_item_count integer NOT NULL CHECK (order_line_item_count >= 0),
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, package_id, record_hash)
);

CREATE INDEX IF NOT EXISTS fulfillment_package_latest_idx
    ON core.fulfillment_package_snapshot
       (shop_id, package_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS fulfillment_package_status_idx
    ON core.fulfillment_package_snapshot
       (shop_id, status, source_updated_at DESC);
CREATE INDEX IF NOT EXISTS fulfillment_package_order_ids_idx
    ON core.fulfillment_package_snapshot USING gin (order_ids);
CREATE INDEX IF NOT EXISTS fulfillment_package_line_item_ids_idx
    ON core.fulfillment_package_snapshot USING gin (order_line_item_ids);

CREATE TABLE IF NOT EXISTS core.order_tracking_snapshot (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    response_hash text NOT NULL CHECK (response_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    tracking_count integer NOT NULL CHECK (tracking_count >= 0),
    first_event_at timestamptz,
    last_event_at timestamptz,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, order_id, response_hash)
);

CREATE INDEX IF NOT EXISTS order_tracking_latest_idx
    ON core.order_tracking_snapshot
       (shop_id, order_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS core.order_tracking_event_snapshot (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    tracking_response_hash text NOT NULL,
    event_index integer NOT NULL CHECK (event_index >= 0),
    event_record_hash text NOT NULL CHECK (event_record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    action_code text,
    description text,
    source_event_time_millis bigint,
    source_event_at timestamptz,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY
        (shop_id, order_id, tracking_response_hash, event_index),
    CONSTRAINT order_tracking_event_parent_fk
        FOREIGN KEY (shop_id, order_id, tracking_response_hash)
        REFERENCES core.order_tracking_snapshot
            (shop_id, order_id, response_hash)
);

CREATE INDEX IF NOT EXISTS order_tracking_event_order_time_idx
    ON core.order_tracking_event_snapshot
       (shop_id, order_id, source_event_at DESC);
CREATE INDEX IF NOT EXISTS order_tracking_event_action_idx
    ON core.order_tracking_event_snapshot
       (shop_id, action_code, source_event_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '008_fulfillment_tracking',
    'Authoritative package snapshots and versioned order tracking events'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
