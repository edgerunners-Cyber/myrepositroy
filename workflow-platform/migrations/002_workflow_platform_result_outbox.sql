BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.result_outbox (
    delivery_id uuid PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    target_kind text NOT NULL DEFAULT 'feishu_bitable' CHECK (
        target_kind = 'feishu_bitable'
    ),
    target_record_id text NOT NULL CHECK (
        target_record_id ~ '^[A-Za-z0-9_-]{3,128}$'
    ),
    delivery_key text NOT NULL UNIQUE CHECK (
        delivery_key ~ '^[0-9a-f]{64}$'
    ),
    safe_fields jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(safe_fields) = 'object'
    ),
    projection_ref text CHECK (
        projection_ref IS NULL
        OR projection_ref ~ '^projection:[0-9a-f-]{36}$'
    ),
    state text NOT NULL DEFAULT 'pending' CHECK (
        state IN ('pending', 'sending', 'delivered', 'outcome_unknown', 'blocked')
    ),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (
        attempt_count BETWEEN 0 AND 1
    ),
    lease_token uuid,
    lease_owner text,
    lease_expires_at timestamptz,
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    finished_at timestamptz,
    CHECK (
        (state = 'sending'
            AND lease_token IS NOT NULL
            AND lease_owner IS NOT NULL
            AND lease_expires_at IS NOT NULL
            AND finished_at IS NULL)
        OR (state <> 'sending'
            AND lease_token IS NULL
            AND lease_owner IS NULL
            AND lease_expires_at IS NULL)
    ),
    CHECK (
        (state = 'pending' AND finished_at IS NULL AND delivered_at IS NULL)
        OR (state = 'sending' AND attempt_count = 1)
        OR (state = 'delivered'
            AND attempt_count = 1
            AND delivered_at IS NOT NULL
            AND finished_at IS NOT NULL)
        OR (state = 'blocked' AND finished_at IS NOT NULL)
        OR (state = 'outcome_unknown' AND finished_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS workflow_result_outbox_queue_idx
    ON workflow_platform.result_outbox (state, created_at)
    WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS workflow_result_outbox_lease_idx
    ON workflow_platform.result_outbox (lease_expires_at)
    WHERE state = 'sending';

CREATE TABLE IF NOT EXISTS workflow_platform.result_outbox_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    delivery_id uuid NOT NULL
        REFERENCES workflow_platform.result_outbox(delivery_id),
    request_id uuid NOT NULL
        REFERENCES workflow_platform.request(request_id),
    event_code text NOT NULL CHECK (
        event_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    from_state text,
    to_state text NOT NULL,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workflow_result_outbox_event_idx
    ON workflow_platform.result_outbox_event (delivery_id, event_id);

CREATE OR REPLACE FUNCTION workflow_platform.guard_result_outbox()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'workflow result outbox rows cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'pending' OR NEW.attempt_count <> 0 THEN
            RAISE EXCEPTION 'workflow result outbox must begin pending';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.delivery_id <> OLD.delivery_id
       OR NEW.request_id <> OLD.request_id
       OR NEW.target_kind <> OLD.target_kind
       OR NEW.target_record_id <> OLD.target_record_id
       OR NEW.delivery_key <> OLD.delivery_key
       OR NEW.safe_fields IS DISTINCT FROM OLD.safe_fields
       OR NEW.projection_ref IS DISTINCT FROM OLD.projection_ref
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'workflow result outbox delivery binding is immutable';
    END IF;
    IF OLD.state IN ('delivered', 'blocked') THEN
        RAISE EXCEPTION 'finished workflow result outbox row is immutable';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
        (OLD.state = 'pending' AND NEW.state IN ('sending', 'blocked'))
        OR (OLD.state = 'sending'
            AND NEW.state IN ('delivered', 'outcome_unknown', 'blocked'))
        OR (OLD.state = 'outcome_unknown' AND NEW.state = 'delivered')
    ) THEN
        RAISE EXCEPTION 'workflow result outbox transition invalid';
    END IF;
    IF OLD.state = 'pending' AND NEW.state = 'sending'
       AND NEW.attempt_count <> OLD.attempt_count + 1 THEN
        RAISE EXCEPTION 'workflow result outbox attempt must increment once';
    END IF;
    IF NOT (OLD.state = 'pending' AND NEW.state = 'sending')
       AND NEW.attempt_count <> OLD.attempt_count THEN
        RAISE EXCEPTION 'workflow result outbox attempt is immutable';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'workflow result outbox timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_result_outbox_guard
    ON workflow_platform.result_outbox;
CREATE TRIGGER workflow_result_outbox_guard
    BEFORE INSERT OR UPDATE OR DELETE ON workflow_platform.result_outbox
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_result_outbox();

CREATE OR REPLACE FUNCTION workflow_platform.audit_result_outbox_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO workflow_platform.result_outbox_event (
        delivery_id, request_id, event_code, from_state, to_state, error_code
    )
    VALUES (
        NEW.delivery_id,
        NEW.request_id,
        CASE
            WHEN TG_OP = 'INSERT' THEN 'RESULT_DELIVERY_CREATED'
            ELSE 'RESULT_DELIVERY_' || upper(NEW.state)
        END,
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END,
        NEW.state,
        NEW.error_code
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_result_outbox_audit
    ON workflow_platform.result_outbox;
CREATE TRIGGER workflow_result_outbox_audit
    AFTER INSERT OR UPDATE OF state ON workflow_platform.result_outbox
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.audit_result_outbox_event();

CREATE OR REPLACE FUNCTION workflow_platform.reject_result_outbox_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'workflow result outbox events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_result_outbox_event_append_only
    ON workflow_platform.result_outbox_event;
CREATE TRIGGER workflow_result_outbox_event_append_only
    BEFORE UPDATE OR DELETE ON workflow_platform.result_outbox_event
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_result_outbox_event_mutation();

COMMENT ON TABLE workflow_platform.result_outbox IS
    'Single-attempt Feishu result projection by record_id; unknown writes require readback confirmation.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_002_result_outbox',
    'Feishu result projection, single-attempt delivery and readback-only unknown reconciliation'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
