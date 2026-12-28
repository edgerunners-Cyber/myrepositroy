BEGIN;

CREATE SCHEMA IF NOT EXISTS business_platform;

CREATE TABLE IF NOT EXISTS business_platform.object (
    sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    object_rel_path text NOT NULL UNIQUE CHECK (
        object_rel_path !~* '^[a-z]+://'
        AND object_rel_path NOT LIKE '%..%'
        AND object_rel_path NOT LIKE '%signature=%'
        AND object_rel_path NOT LIKE '%token=%'
    ),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    content_type text NOT NULL DEFAULT 'application/json',
    immutable boolean NOT NULL DEFAULT true CHECK (immutable),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS business_platform.encrypted_payload (
    payload_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_domain text NOT NULL CHECK (
        source_domain IN (
            'data_platform_signal',
            'external_command',
            'external_ticket',
            'business_card',
            'business_dispatch',
            'business_approval'
        )
    ),
    source_account_ref text NOT NULL,
    dataset text NOT NULL,
    operation_id text NOT NULL,
    source_ref text NOT NULL,
    raw_object_sha256 text NOT NULL
        REFERENCES business_platform.object(sha256),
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

CREATE INDEX IF NOT EXISTS business_encrypted_payload_scope_idx
    ON business_platform.encrypted_payload (
        source_domain, source_account_ref, dataset, fetched_at DESC
    );

CREATE TABLE IF NOT EXISTS business_platform.signal (
    signal_id uuid PRIMARY KEY,
    source_type text NOT NULL CHECK (
        source_type IN (
            'data_platform_anomaly',
            'data_platform_daily_report',
            'external_command',
            'data_ticket',
            'exception_ticket',
            'tool_result'
        )
    ),
    idempotency_key text NOT NULL UNIQUE,
    shop_id text,
    observed_at timestamptz,
    severity text NOT NULL CHECK (
        severity IN ('info', 'warning', 'error', 'critical')
    ),
    payload_id bigint NOT NULL
        REFERENCES business_platform.encrypted_payload(payload_id),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (
        status IN ('received', 'carded', 'ignored', 'failed')
    ),
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS business_signal_status_idx
    ON business_platform.signal (status, received_at);

CREATE TABLE IF NOT EXISTS business_platform.business_card (
    card_id uuid PRIMARY KEY,
    signal_id uuid NOT NULL
        REFERENCES business_platform.signal(signal_id),
    card_type text NOT NULL CHECK (
        card_type IN (
            'customer_request',
            'customer_reply',
            'order_exception',
            'warehouse_operation',
            'data_quality',
            'collection_maintenance',
            'daily_review'
        )
    ),
    risk_level text NOT NULL CHECK (
        risk_level IN ('low', 'medium', 'high', 'blocked')
    ),
    policy_code text NOT NULL,
    route text NOT NULL CHECK (
        route IN (
            'tool_factory',
            'human_review',
            'data_platform_maintenance',
            'none'
        )
    ),
    status text NOT NULL CHECK (
        status IN (
            'draft',
            'needs_approval',
            'ready',
            'dispatched',
            'waiting_result',
            'completed',
            'rejected',
            'blocked',
            'failed'
        )
    ),
    requires_approval boolean NOT NULL,
    payload_id bigint NOT NULL
        REFERENCES business_platform.encrypted_payload(payload_id),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    card_sha256 text NOT NULL CHECK (card_sha256 ~ '^[0-9a-f]{64}$'),
    due_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (signal_id, card_sha256)
);

CREATE INDEX IF NOT EXISTS business_card_work_idx
    ON business_platform.business_card (status, route, due_at NULLS LAST);

CREATE TABLE IF NOT EXISTS business_platform.approval_request (
    approval_id uuid PRIMARY KEY,
    card_id uuid NOT NULL REFERENCES business_platform.business_card(card_id),
    card_sha256 text NOT NULL CHECK (card_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (
        status IN ('pending', 'approved', 'rejected', 'cancelled')
    ),
    requested_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    decided_by_role text,
    decision_reason_sha256 text CHECK (
        decision_reason_sha256 IS NULL
        OR decision_reason_sha256 ~ '^[0-9a-f]{64}$'
    ),
    expires_at timestamptz,
    UNIQUE (card_id, card_sha256)
);

CREATE TABLE IF NOT EXISTS business_platform.dispatch_outbox (
    dispatch_id uuid PRIMARY KEY,
    card_id uuid NOT NULL UNIQUE
        REFERENCES business_platform.business_card(card_id),
    target_module text NOT NULL CHECK (target_module = 'tool_factory'),
    card_sha256 text NOT NULL CHECK (card_sha256 ~ '^[0-9a-f]{64}$'),
    dispatch_key text NOT NULL UNIQUE,
    payload_id bigint NOT NULL
        REFERENCES business_platform.encrypted_payload(payload_id),
    status text NOT NULL CHECK (
        status IN ('queued', 'claimed', 'completed', 'failed', 'cancelled')
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    claimed_at timestamptz,
    completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS business_dispatch_queue_idx
    ON business_platform.dispatch_outbox (status, created_at);

CREATE TABLE IF NOT EXISTS business_platform.result_receipt (
    result_id uuid PRIMARY KEY,
    dispatch_id uuid NOT NULL
        REFERENCES business_platform.dispatch_outbox(dispatch_id),
    execution_id uuid NOT NULL UNIQUE,
    outcome text NOT NULL CHECK (
        outcome IN (
            'succeeded',
            'rejected',
            'outcome_unknown',
            'failed_readback',
            'blocked'
        )
    ),
    response_sha256 text CHECK (
        response_sha256 IS NULL OR response_sha256 ~ '^[0-9a-f]{64}$'
    ),
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS business_platform.audit_event (
    audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    event_code text NOT NULL,
    actor_role text NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metadata) = 'object'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION business_platform.reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'business_platform.audit_event is append-only';
END;
$$;

DROP TRIGGER IF EXISTS business_audit_append_only
    ON business_platform.audit_event;
CREATE TRIGGER business_audit_append_only
    BEFORE UPDATE OR DELETE ON business_platform.audit_event
    FOR EACH ROW EXECUTE FUNCTION business_platform.reject_audit_mutation();

COMMENT ON SCHEMA business_platform IS
    'Routes read-only signals into business cards, approvals and tool dispatches.';
COMMENT ON TABLE business_platform.business_card IS
    'Immutable card hash binds policy, payload and human approval.';
COMMENT ON TABLE business_platform.dispatch_outbox IS
    'Logical handoff to tool modules. Business platform never executes external writes.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_001_foundation',
    'Business platform signals, cards, approvals, dispatch outbox and audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
