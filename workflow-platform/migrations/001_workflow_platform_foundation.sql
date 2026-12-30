BEGIN;

CREATE SCHEMA IF NOT EXISTS workflow_platform;

CREATE TABLE IF NOT EXISTS workflow_platform.member (
    member_id uuid PRIMARY KEY,
    external_subject text NOT NULL UNIQUE CHECK (
        length(external_subject) BETWEEN 3 AND 200
        AND external_subject !~* '^[a-z]+://'
        AND external_subject NOT LIKE '%token=%'
        AND external_subject NOT LIKE '%signature=%'
    ),
    display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
    member_role text NOT NULL CHECK (member_role IN ('owner', 'member')),
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_platform.request (
    request_id uuid PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE CHECK (
        idempotency_key ~ '^[0-9a-f]{64}$'
    ),
    schema_version text NOT NULL CHECK (schema_version = 'workflow-request.v1'),
    workflow_code text NOT NULL CHECK (
        workflow_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    node_code text NOT NULL CHECK (
        node_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    risk_kind text NOT NULL CHECK (
        risk_kind IN ('internal', 'routine', 'key_node', 'exception')
    ),
    approval_policy text NOT NULL CHECK (
        approval_policy IN ('none', 'one_active_member')
    ),
    source_kind text NOT NULL CHECK (
        source_kind IN ('excel', 'feishu_bitable', 'internal_command')
    ),
    source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 300),
    row_sha256 text NOT NULL CHECK (row_sha256 ~ '^[0-9a-f]{64}$'),
    mapping_version text NOT NULL CHECK (
        length(mapping_version) BETWEEN 1 AND 120
    ),
    rule_version text NOT NULL CHECK (length(rule_version) BETWEEN 1 AND 120),
    shop_code text CHECK (
        shop_code IS NULL OR shop_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    plan jsonb CHECK (plan IS NULL OR jsonb_typeof(plan) = 'object'),
    plan_sha256 text CHECK (
        plan_sha256 IS NULL OR plan_sha256 ~ '^[0-9a-f]{64}$'
    ),
    state text NOT NULL DEFAULT 'draft' CHECK (
        state IN (
            'draft', 'awaiting_approval', 'approved', 'queued',
            'running', 'succeeded', 'blocked', 'outcome_unknown'
        )
    ),
    requested_by uuid REFERENCES workflow_platform.member(member_id),
    approved_by uuid REFERENCES workflow_platform.member(member_id),
    approved_at timestamptz,
    predecessor_request_id uuid
        REFERENCES workflow_platform.request(request_id),
    lease_token uuid,
    lease_owner text,
    lease_expires_at timestamptz,
    result jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK (
        (plan IS NULL AND plan_sha256 IS NULL)
        OR (plan IS NOT NULL AND plan_sha256 IS NOT NULL)
    ),
    CHECK (
        (state = 'running'
            AND lease_token IS NOT NULL
            AND lease_owner IS NOT NULL
            AND lease_expires_at IS NOT NULL)
        OR (state <> 'running'
            AND lease_token IS NULL
            AND lease_owner IS NULL
            AND lease_expires_at IS NULL)
    ),
    CHECK (
        (state IN ('succeeded', 'blocked', 'outcome_unknown')
            AND finished_at IS NOT NULL)
        OR (state NOT IN ('succeeded', 'blocked', 'outcome_unknown')
            AND finished_at IS NULL)
    ),
    CHECK (
        approval_policy = 'one_active_member'
        OR (
            state NOT IN ('awaiting_approval', 'approved')
            AND approved_by IS NULL
            AND approved_at IS NULL
        )
    ),
    CHECK (
        state NOT IN ('approved', 'queued', 'running', 'succeeded')
        OR approval_policy = 'none'
        OR (
            approved_by IS NOT NULL
            AND approved_at IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS workflow_request_queue_idx
    ON workflow_platform.request (state, created_at)
    WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS workflow_request_lease_idx
    ON workflow_platform.request (lease_expires_at)
    WHERE state = 'running';
CREATE INDEX IF NOT EXISTS workflow_request_source_idx
    ON workflow_platform.request (source_kind, source_ref, row_sha256);

CREATE TABLE IF NOT EXISTS workflow_platform.approval (
    approval_id uuid PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    approved_by uuid NOT NULL
        REFERENCES workflow_platform.member(member_id),
    decision text NOT NULL CHECK (decision = 'approved'),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_platform.request_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id uuid NOT NULL
        REFERENCES workflow_platform.request(request_id),
    event_code text NOT NULL CHECK (
        event_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    from_state text,
    to_state text NOT NULL,
    actor_id uuid,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metadata) = 'object'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workflow_request_event_idx
    ON workflow_platform.request_event (request_id, event_id);

CREATE OR REPLACE FUNCTION workflow_platform.guard_approval()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parent workflow_platform.request%ROWTYPE;
    member_active boolean;
BEGIN
    SELECT * INTO parent
      FROM workflow_platform.request
     WHERE request_id = NEW.request_id
     FOR UPDATE;
    SELECT active INTO member_active
      FROM workflow_platform.member
     WHERE member_id = NEW.approved_by;
    IF NOT FOUND OR member_active IS NOT TRUE THEN
        RAISE EXCEPTION 'workflow approval member is not active';
    END IF;
    IF parent.state <> 'awaiting_approval' THEN
        RAISE EXCEPTION 'workflow request is not awaiting approval';
    END IF;
    IF parent.approval_policy <> 'one_active_member' THEN
        RAISE EXCEPTION 'workflow request does not require approval';
    END IF;
    IF parent.plan_sha256 IS DISTINCT FROM NEW.plan_sha256 THEN
        RAISE EXCEPTION 'workflow approval plan hash mismatch';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION workflow_platform.reject_approval_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'workflow approvals are immutable';
END;
$$;

DROP TRIGGER IF EXISTS workflow_approval_guard
    ON workflow_platform.approval;
CREATE TRIGGER workflow_approval_guard
    BEFORE INSERT ON workflow_platform.approval
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_approval();

DROP TRIGGER IF EXISTS workflow_approval_immutable
    ON workflow_platform.approval;
CREATE TRIGGER workflow_approval_immutable
    BEFORE UPDATE OR DELETE ON workflow_platform.approval
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_approval_mutation();

CREATE OR REPLACE FUNCTION workflow_platform.guard_request()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'workflow requests cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'draft' THEN
            RAISE EXCEPTION 'workflow request must begin in draft';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.request_id <> OLD.request_id
       OR NEW.idempotency_key <> OLD.idempotency_key
       OR NEW.schema_version <> OLD.schema_version
       OR NEW.workflow_code <> OLD.workflow_code
       OR NEW.node_code <> OLD.node_code
       OR NEW.risk_kind <> OLD.risk_kind
       OR NEW.approval_policy <> OLD.approval_policy
       OR NEW.source_kind <> OLD.source_kind
       OR NEW.source_ref <> OLD.source_ref
       OR NEW.row_sha256 <> OLD.row_sha256
       OR NEW.mapping_version <> OLD.mapping_version
       OR NEW.rule_version <> OLD.rule_version
       OR NEW.shop_code IS DISTINCT FROM OLD.shop_code
       OR NEW.payload IS DISTINCT FROM OLD.payload
       OR NEW.payload_sha256 <> OLD.payload_sha256
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.predecessor_request_id IS DISTINCT FROM OLD.predecessor_request_id
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'workflow request binding is immutable';
    END IF;
    IF OLD.plan IS NOT NULL
       AND (
           NEW.plan IS DISTINCT FROM OLD.plan
           OR NEW.plan_sha256 IS DISTINCT FROM OLD.plan_sha256
       ) THEN
        RAISE EXCEPTION 'workflow plan binding is immutable once set';
    END IF;
    IF OLD.state IN ('succeeded', 'blocked', 'outcome_unknown') THEN
        RAISE EXCEPTION 'finished workflow request is immutable';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
        (OLD.state = 'draft' AND NEW.state IN ('queued', 'awaiting_approval'))
        OR (OLD.state = 'awaiting_approval' AND NEW.state = 'approved')
        OR (OLD.state = 'approved' AND NEW.state = 'queued')
        OR (OLD.state = 'queued' AND NEW.state = 'running')
        OR (OLD.state = 'running'
            AND NEW.state IN ('succeeded', 'blocked', 'outcome_unknown'))
    ) THEN
        RAISE EXCEPTION 'workflow request transition invalid';
    END IF;
    IF OLD.state = 'draft' AND NEW.state = 'awaiting_approval'
       AND NEW.approval_policy <> 'one_active_member' THEN
        RAISE EXCEPTION 'workflow request does not require approval';
    END IF;
    IF OLD.state = 'draft' AND NEW.state = 'queued'
       AND NEW.approval_policy <> 'none' THEN
        RAISE EXCEPTION 'workflow request requires approval before queue';
    END IF;
    IF OLD.state = 'approved' AND NEW.state = 'queued'
       AND NEW.plan IS NULL THEN
        RAISE EXCEPTION 'approved workflow request plan missing';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'workflow request timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_request_guard
    ON workflow_platform.request;
CREATE TRIGGER workflow_request_guard
    BEFORE INSERT OR UPDATE OR DELETE ON workflow_platform.request
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_request();

CREATE OR REPLACE FUNCTION workflow_platform.audit_request_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    actor_value text := NULLIF(
        current_setting('workflow.actor_id', true),
        ''
    );
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO workflow_platform.request_event (
            request_id, event_code, from_state, to_state, actor_id, metadata
        )
        VALUES (
            NEW.request_id, 'WORKFLOW_REQUEST_CREATED', NULL, NEW.state,
            CASE WHEN actor_value ~* '^[0-9a-f-]{36}$'
                 THEN actor_value::uuid ELSE NULL END,
            jsonb_build_object(
                'workflow_code', NEW.workflow_code,
                'node_code', NEW.node_code,
                'risk_kind', NEW.risk_kind,
                'approval_policy', NEW.approval_policy,
                'payload_sha256', NEW.payload_sha256
            )
        );
    ELSIF NEW.state <> OLD.state THEN
        INSERT INTO workflow_platform.request_event (
            request_id, event_code, from_state, to_state, actor_id, metadata
        )
        VALUES (
            NEW.request_id,
            'WORKFLOW_STATE_' || upper(NEW.state),
            OLD.state,
            NEW.state,
            CASE WHEN actor_value ~* '^[0-9a-f-]{36}$'
                 THEN actor_value::uuid ELSE NULL END,
            jsonb_build_object(
                'plan_sha256', NEW.plan_sha256,
                'error_code', NEW.error_code
            )
        );
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_request_audit
    ON workflow_platform.request;
CREATE TRIGGER workflow_request_audit
    AFTER INSERT OR UPDATE OF state ON workflow_platform.request
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.audit_request_event();

CREATE OR REPLACE FUNCTION workflow_platform.reject_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'workflow request events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_request_event_append_only
    ON workflow_platform.request_event;
CREATE TRIGGER workflow_request_event_append_only
    BEFORE UPDATE OR DELETE ON workflow_platform.request_event
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_event_mutation();

COMMENT ON SCHEMA workflow_platform IS
    'Canonical dual-intake workflow requests, one-person key/exception approval and lease execution.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_001_foundation',
    'Canonical workflow request, one-person key/exception approval, lease and append-only audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
