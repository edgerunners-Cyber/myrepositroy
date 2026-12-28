BEGIN;

CREATE SCHEMA IF NOT EXISTS tool_factory;

CREATE TABLE IF NOT EXISTS tool_factory.object (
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

CREATE TABLE IF NOT EXISTS tool_factory.encrypted_payload (
    payload_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_domain text NOT NULL CHECK (
        source_domain IN (
            'business_dispatch',
            'tool_plan',
            'tool_response',
            'tool_readback',
            'tool_audit'
        )
    ),
    source_account_ref text NOT NULL,
    dataset text NOT NULL,
    operation_id text NOT NULL,
    source_ref text NOT NULL,
    raw_object_sha256 text NOT NULL
        REFERENCES tool_factory.object(sha256),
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

CREATE INDEX IF NOT EXISTS tool_encrypted_payload_scope_idx
    ON tool_factory.encrypted_payload (
        source_domain, source_account_ref, dataset, fetched_at DESC
    );

CREATE TABLE IF NOT EXISTS tool_factory.tool_registry (
    tool_name text PRIMARY KEY,
    domain text NOT NULL CHECK (domain IN ('tiktok', 'boostware')),
    capability_class text NOT NULL CHECK (
        capability_class IN ('read', 'external_write')
    ),
    requires_approval boolean NOT NULL CHECK (requires_approval),
    enabled boolean NOT NULL DEFAULT true,
    maximum_attempts integer NOT NULL DEFAULT 1 CHECK (maximum_attempts = 1),
    registered_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO tool_factory.tool_registry (
    tool_name, domain, capability_class, requires_approval
)
VALUES
    ('tiktok.customer_service.reply', 'tiktok', 'external_write', true),
    ('tiktok.customer_service.mark_read', 'tiktok', 'external_write', true),
    ('boostware.order.cancel', 'boostware', 'external_write', true),
    (
        'boostware.shipment_package.update_delivery_status',
        'boostware',
        'external_write',
        true
    ),
    (
        'boostware.return.update_tracking',
        'boostware',
        'external_write',
        true
    )
ON CONFLICT (tool_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS tool_factory.dispatch_inbox (
    inbox_id uuid PRIMARY KEY,
    dispatch_id uuid NOT NULL UNIQUE,
    card_id uuid NOT NULL UNIQUE,
    card_sha256 text NOT NULL CHECK (card_sha256 ~ '^[0-9a-f]{64}$'),
    payload_id bigint NOT NULL
        REFERENCES tool_factory.encrypted_payload(payload_id),
    received_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL CHECK (
        status IN ('received', 'queued', 'blocked', 'completed', 'failed')
    )
);

CREATE TABLE IF NOT EXISTS tool_factory.execution_job (
    job_id uuid PRIMARY KEY,
    inbox_id uuid NOT NULL UNIQUE
        REFERENCES tool_factory.dispatch_inbox(inbox_id),
    tool_name text NOT NULL REFERENCES tool_factory.tool_registry(tool_name),
    card_id uuid NOT NULL,
    card_sha256 text NOT NULL CHECK (card_sha256 ~ '^[0-9a-f]{64}$'),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    plan_payload_id bigint NOT NULL
        REFERENCES tool_factory.encrypted_payload(payload_id),
    approval_request_id uuid,
    approval_sha256 text CHECK (
        approval_sha256 IS NULL OR approval_sha256 ~ '^[0-9a-f]{64}$'
    ),
    status text NOT NULL CHECK (
        status IN (
            'blocked_mapping',
            'awaiting_approval',
            'approved',
            'dispatching',
            'succeeded',
            'rejected',
            'outcome_unknown',
            'failed_readback'
        )
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (card_id, card_sha256)
);

CREATE TABLE IF NOT EXISTS tool_factory.execution_ledger (
    execution_id uuid PRIMARY KEY,
    job_id uuid NOT NULL UNIQUE
        REFERENCES tool_factory.execution_job(job_id),
    dispatch_attempt integer NOT NULL DEFAULT 1 CHECK (dispatch_attempt = 1),
    dispatch_started_at timestamptz NOT NULL,
    finished_at timestamptz,
    outcome text NOT NULL CHECK (
        outcome IN (
            'dispatching',
            'succeeded',
            'rejected',
            'outcome_unknown',
            'failed_readback'
        )
    ),
    http_status integer,
    api_code text,
    response_payload_id bigint
        REFERENCES tool_factory.encrypted_payload(payload_id),
    readback_payload_id bigint
        REFERENCES tool_factory.encrypted_payload(payload_id),
    error_code text
);

CREATE OR REPLACE FUNCTION tool_factory.reject_execution_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.outcome <> 'dispatching' THEN
        RAISE EXCEPTION 'finished tool execution is immutable';
    END IF;
    IF NEW.dispatch_attempt <> 1 OR NEW.dispatch_started_at <> OLD.dispatch_started_at THEN
        RAISE EXCEPTION 'tool execution dispatch binding is immutable';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_execution_single_attempt
    ON tool_factory.execution_ledger;
CREATE TRIGGER tool_execution_single_attempt
    BEFORE UPDATE OR DELETE ON tool_factory.execution_ledger
    FOR EACH ROW EXECUTE FUNCTION tool_factory.reject_execution_mutation();

CREATE TABLE IF NOT EXISTS tool_factory.result_outbox (
    result_id uuid PRIMARY KEY,
    execution_id uuid NOT NULL UNIQUE
        REFERENCES tool_factory.execution_ledger(execution_id),
    dispatch_id uuid NOT NULL UNIQUE,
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
    created_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz
);

CREATE TABLE IF NOT EXISTS tool_factory.audit_event (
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

CREATE OR REPLACE FUNCTION tool_factory.reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'tool_factory.audit_event is append-only';
END;
$$;

DROP TRIGGER IF EXISTS tool_audit_append_only
    ON tool_factory.audit_event;
CREATE TRIGGER tool_audit_append_only
    BEFORE UPDATE OR DELETE ON tool_factory.audit_event
    FOR EACH ROW EXECUTE FUNCTION tool_factory.reject_audit_mutation();

COMMENT ON SCHEMA tool_factory IS
    'Single-attempt external write execution, readback and append-only audit.';
COMMENT ON TABLE tool_factory.execution_ledger IS
    'Each approved exact plan can dispatch at most once.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_001_foundation',
    'Tool registry, dispatch inbox, single-attempt ledger and result outbox'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
