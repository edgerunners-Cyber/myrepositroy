BEGIN;

-- Data-platform boundary:
-- This migration stores read-only observations from TikTok customer service.
-- It contains no customer-request, approval, reply, cancellation, warehouse
-- mutation or other tool-factory workflow state.
CREATE TABLE IF NOT EXISTS meta.encrypted_payload (
    payload_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_domain text NOT NULL CHECK (
        source_domain IN (
            'tiktok_customer_service',
            'tiktok_order',
            'tiktok_fulfillment'
        )
    ),
    source_account_ref text NOT NULL,
    dataset text NOT NULL,
    operation_id text NOT NULL,
    source_ref text NOT NULL,
    raw_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    content_type text NOT NULL DEFAULT 'application/json',
    encryption_algorithm text NOT NULL CHECK (
        encryption_algorithm = 'aes-256-gcm'
    ),
    storage_rel_path text NOT NULL UNIQUE CHECK (
        storage_rel_path !~* '^[a-z]+://'
        AND storage_rel_path NOT LIKE '%..%'
        AND storage_rel_path NOT LIKE '%signature=%'
        AND storage_rel_path NOT LIKE '%token=%'
    ),
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        source_domain,
        source_account_ref,
        dataset,
        operation_id,
        source_ref,
        raw_object_sha256
    )
);

CREATE INDEX IF NOT EXISTS meta_encrypted_payload_scope_idx
    ON meta.encrypted_payload (
        source_domain, source_account_ref, dataset, fetched_at DESC
    );

CREATE TABLE IF NOT EXISTS core.customer_conversation (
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
    source_payload_id bigint NOT NULL
        REFERENCES meta.encrypted_payload(payload_id),
    first_synced_at timestamptz NOT NULL DEFAULT now(),
    last_synced_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS customer_conversation_unread_idx
    ON core.customer_conversation (
        shop_id, unread_count DESC, last_synced_at DESC
    );
CREATE INDEX IF NOT EXISTS customer_conversation_latest_idx
    ON core.customer_conversation (
        shop_id, latest_message_at DESC NULLS LAST
    );

CREATE TABLE IF NOT EXISTS core.customer_message (
    message_id uuid PRIMARY KEY,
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
    source_payload_id bigint NOT NULL
        REFERENCES meta.encrypted_payload(payload_id),
    first_synced_at timestamptz NOT NULL DEFAULT now(),
    last_synced_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (shop_id, conversation_id, platform_message_id),
    FOREIGN KEY (shop_id, conversation_id)
        REFERENCES core.customer_conversation(shop_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS customer_message_timeline_idx
    ON core.customer_message (
        shop_id, conversation_id, message_at, message_index,
        platform_message_id
    );
CREATE INDEX IF NOT EXISTS customer_message_order_idx
    ON core.customer_message (shop_id, explicit_order_id, message_at DESC)
    WHERE explicit_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS customer_message_package_idx
    ON core.customer_message (shop_id, explicit_package_id, message_at DESC)
    WHERE explicit_package_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS core.customer_service_sync_state (
    shop_id text NOT NULL REFERENCES meta.authorized_shop(shop_id)
        CHECK (shop_id ~ '^[0-9]{1,30}$'),
    conversation_id text NOT NULL CHECK (conversation_id ~ '^[0-9]{1,30}$'),
    latest_message_at timestamptz,
    latest_platform_message_id text CHECK (
        latest_platform_message_id IS NULL
        OR latest_platform_message_id ~ '^[0-9]{1,30}$'
    ),
    last_success_at timestamptz,
    last_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error_code text,
    consecutive_failures integer NOT NULL DEFAULT 0 CHECK (
        consecutive_failures >= 0
    ),
    PRIMARY KEY (shop_id, conversation_id),
    FOREIGN KEY (shop_id, conversation_id)
        REFERENCES core.customer_conversation(shop_id, conversation_id)
);

CREATE OR REPLACE VIEW core.customer_order_message AS
SELECT
    message_id,
    shop_id,
    conversation_id,
    platform_message_id,
    message_type,
    direction,
    sender_role,
    message_at,
    message_index,
    is_visible,
    explicit_order_id AS order_id,
    explicit_package_id AS package_id,
    content_sha256,
    content_length,
    source_payload_id,
    first_synced_at,
    last_synced_at
FROM core.customer_message
WHERE explicit_order_id IS NOT NULL;

COMMENT ON TABLE core.customer_conversation IS
    'Read-only TikTok customer-service conversation metadata. Buyer text is encrypted.';
COMMENT ON TABLE core.customer_message IS
    'Read-only TikTok customer-service message metadata and explicit card order links.';
COMMENT ON VIEW core.customer_order_message IS
    'Read-only order messages with explicit TikTok card relationships.';
COMMENT ON TABLE core.customer_service_sync_state IS
    'Read-only collection health and recoverable message watermark.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '038_customer_service_order_messages',
    'Encrypted read-only customer-service observations and explicit order-message links'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
