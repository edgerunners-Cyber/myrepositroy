BEGIN;

-- Versioned allowlisted projections for category listing policy, order price
-- details, warehouse delivery options, shipping templates and combinable
-- packages. Raw official responses remain in the immutable object store.
CREATE TABLE IF NOT EXISTS core.commerce_auxiliary_snapshot (
    snapshot_id bigserial PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    shop_id text NOT NULL,
    dataset text NOT NULL CHECK (
        dataset IN (
            'category_attributes',
            'category_rules',
            'order_price_detail',
            'warehouse_delivery_options',
            'shipping_templates',
            'combinable_packages'
        )
    ),
    entity_id text NOT NULL,
    scope text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL CHECK (
        source_object_sha256 ~ '^[0-9a-f]{64}$'
    ),
    run_id uuid NOT NULL,
    fetched_at timestamptz NOT NULL,
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    payload_json text GENERATED ALWAYS AS (payload::text) STORED,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        region,
        shop_id,
        dataset,
        entity_id,
        scope,
        record_hash
    )
);

ALTER TABLE core.commerce_auxiliary_snapshot
    ADD COLUMN IF NOT EXISTS payload_json text
    GENERATED ALWAYS AS (payload::text) STORED;

CREATE INDEX IF NOT EXISTS commerce_auxiliary_dataset_idx
    ON core.commerce_auxiliary_snapshot (
        region, shop_id, dataset, fetched_at DESC
    );

CREATE INDEX IF NOT EXISTS commerce_auxiliary_entity_idx
    ON core.commerce_auxiliary_snapshot (
        region, shop_id, dataset, entity_id, fetched_at DESC
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '057_commerce_auxiliary_snapshots',
    'Allowlisted category policy and order logistics operational snapshots'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
