BEGIN;

CREATE TABLE IF NOT EXISTS core.commerce_reference_snapshot (
    snapshot_id bigserial PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    shop_id text NOT NULL,
    domain text NOT NULL CHECK (
        domain IN ('categories', 'brands', 'promotions')
    ),
    record_key text NOT NULL,
    record_hash char(64) NOT NULL
        CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL,
    fetched_at timestamptz NOT NULL,
    payload jsonb NOT NULL,
    run_id uuid NOT NULL,
    UNIQUE (region, shop_id, domain, record_key, record_hash)
);

CREATE INDEX IF NOT EXISTS commerce_reference_domain_idx
    ON core.commerce_reference_snapshot
    (region, shop_id, domain, fetched_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '055_commerce_reference_snapshots',
    'Version official category, brand, and promotion reference snapshots'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
