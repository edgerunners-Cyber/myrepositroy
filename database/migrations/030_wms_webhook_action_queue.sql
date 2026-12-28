BEGIN;

-- Store only a minimal, non-sensitive action descriptor for verified WMS
-- webhooks. The official payload, recipient details, remarks and label URLs
-- are never copied into this queue.
CREATE TABLE IF NOT EXISTS wms.webhook_action_queue (
    action_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    delivery_id uuid NOT NULL UNIQUE
        REFERENCES wms.webhook_delivery(delivery_id) ON DELETE RESTRICT,
    action_code text NOT NULL CHECK (
        action_code IN (
            'refresh_product_detail',
            'refresh_order_detail',
            'refresh_asn_detail',
            'refresh_return_detail',
            'record_manual_exception_only'
        )
    ),
    dataset text,
    external_record_id text,
    status text NOT NULL DEFAULT 'queued' CHECK (
        status IN ('queued', 'processing', 'completed', 'failed', 'ignored')
    ),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    last_attempt_at timestamptz,
    completed_at timestamptz,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wms_webhook_action_queue_status_idx
    ON wms.webhook_action_queue (status, created_at);

COMMENT ON TABLE wms.webhook_action_queue IS
    'Non-sensitive webhook refresh actions. No raw payload, recipient data, remarks, tokens or signed URLs.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '030_wms_webhook_action_queue',
    'Queue verified WMS webhook refresh actions without storing sensitive payloads'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
