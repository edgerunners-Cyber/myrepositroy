BEGIN;

CREATE TABLE IF NOT EXISTS core.order_tracking_collection_state (
    shop_id text NOT NULL,
    order_id text NOT NULL,
    status text NOT NULL
        CHECK (status IN ('succeeded', 'empty', 'unsupported', 'failed')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    last_attempt_at timestamptz NOT NULL,
    last_success_at timestamptz,
    last_error_code bigint,
    last_error_message text,
    last_response_hash text
        CHECK (last_response_hash IS NULL OR last_response_hash ~ '^[0-9a-f]{64}$'),
    last_object_sha256 text REFERENCES meta.source_object(sha256),
    run_id uuid REFERENCES meta.ingestion_run(run_id),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, order_id)
);

CREATE INDEX IF NOT EXISTS order_tracking_collection_status_idx
    ON core.order_tracking_collection_state
       (shop_id, status, last_attempt_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '009_order_tracking_collection_state',
    'Resumable per-order tracking collection state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
