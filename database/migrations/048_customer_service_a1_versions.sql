BEGIN;

-- Privacy boundary:
-- These append-only A1 version tables contain customer-service metadata only.
-- Buyer/shop message text, plaintext, attachments and raw API bodies stay in
-- the encrypted payload store and must never be projected into these tables.
CREATE TABLE IF NOT EXISTS core.customer_conversation_snapshot (
    snapshot_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop_id text NOT NULL REFERENCES meta.authorized_shop(shop_id)
        CHECK (shop_id ~ '^[0-9]{1,30}$'),
    conversation_id text NOT NULL CHECK (conversation_id ~ '^[0-9]{1,30}$'),
    participant_count integer CHECK (
        participant_count IS NULL OR participant_count >= 0
    ),
    can_send_message boolean,
    unread_count integer CHECK (unread_count IS NULL OR unread_count >= 0),
    current_session_phase text,
    latest_message_id text CHECK (
        latest_message_id IS NULL OR latest_message_id ~ '^[0-9]{1,30}$'
    ),
    latest_message_type text,
    latest_message_at timestamptz,
    platform_created_at timestamptz,
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL
        REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS customer_conversation_snapshot_scope_idx
    ON core.customer_conversation_snapshot (
        shop_id, conversation_id, fetched_at DESC, snapshot_id DESC
    );
CREATE INDEX IF NOT EXISTS customer_conversation_snapshot_ingest_idx
    ON core.customer_conversation_snapshot (
        shop_id, created_at, fetched_at
    );

CREATE TABLE IF NOT EXISTS core.customer_message_snapshot (
    snapshot_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop_id text NOT NULL REFERENCES meta.authorized_shop(shop_id)
        CHECK (shop_id ~ '^[0-9]{1,30}$'),
    conversation_id text NOT NULL CHECK (conversation_id ~ '^[0-9]{1,30}$'),
    platform_message_id text NOT NULL CHECK (
        platform_message_id ~ '^[0-9]{1,30}$'
    ),
    message_type text NOT NULL,
    direction text NOT NULL CHECK (
        direction IN ('buyer', 'shop', 'system', 'unknown')
    ),
    sender_role text,
    message_at timestamptz NOT NULL,
    message_index text,
    is_visible boolean,
    explicit_order_id text CHECK (
        explicit_order_id IS NULL OR explicit_order_id ~ '^[0-9]{1,30}$'
    ),
    explicit_package_id text CHECK (
        explicit_package_id IS NULL OR explicit_package_id ~ '^[0-9]{1,30}$'
    ),
    content_sha256 text CHECK (
        content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$'
    ),
    content_length integer CHECK (
        content_length IS NULL OR content_length >= 0
    ),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL
        REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS customer_message_snapshot_scope_idx
    ON core.customer_message_snapshot (
        shop_id, conversation_id, platform_message_id,
        fetched_at DESC, snapshot_id DESC
    );
CREATE INDEX IF NOT EXISTS customer_message_snapshot_ingest_idx
    ON core.customer_message_snapshot (
        shop_id, created_at, fetched_at
    );

DROP TRIGGER IF EXISTS customer_conversation_snapshot_append_only
    ON core.customer_conversation_snapshot;
CREATE TRIGGER customer_conversation_snapshot_append_only
    BEFORE UPDATE OR DELETE ON core.customer_conversation_snapshot
    FOR EACH ROW EXECUTE FUNCTION meta.reject_collection_history_mutation();

DROP TRIGGER IF EXISTS customer_message_snapshot_append_only
    ON core.customer_message_snapshot;
CREATE TRIGGER customer_message_snapshot_append_only
    BEFORE UPDATE OR DELETE ON core.customer_message_snapshot
    FOR EACH ROW EXECUTE FUNCTION meta.reject_collection_history_mutation();

COMMENT ON TABLE core.customer_conversation_snapshot IS
    'Append-only A1 conversation metadata versions; never stores customer text.';
COMMENT ON TABLE core.customer_message_snapshot IS
    'Append-only A1 message metadata versions; content is represented only by hash and length.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '048_customer_service_a1_versions',
    'Append-only customer-service metadata versions for A1 change scanning and integrity'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
