BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.approval_review (
    review_id uuid PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    decision text NOT NULL CHECK (
        decision IN ('changes_requested', 'rejected')
    ),
    reviewer_id uuid NOT NULL
        REFERENCES workflow_platform.member(member_id),
    comment text NOT NULL CHECK (
        length(btrim(comment)) BETWEEN 1 AND 2000
    ),
    requested_changes jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(requested_changes) = 'object'
    ),
    replacement_request_id uuid
        REFERENCES workflow_platform.request(request_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        replacement_request_id IS NULL
        OR decision = 'changes_requested'
    ),
    CHECK (
        replacement_request_id IS NULL
        OR replacement_request_id <> request_id
    )
);

CREATE INDEX IF NOT EXISTS workflow_approval_review_request_idx
    ON workflow_platform.approval_review (request_id, created_at DESC);

CREATE OR REPLACE FUNCTION workflow_platform.guard_approval_review_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'workflow approval reviews cannot be deleted';
    END IF;
    IF NEW.review_id <> OLD.review_id
       OR NEW.request_id <> OLD.request_id
       OR NEW.plan_sha256 <> OLD.plan_sha256
       OR NEW.decision <> OLD.decision
       OR NEW.reviewer_id <> OLD.reviewer_id
       OR NEW.comment <> OLD.comment
       OR NEW.requested_changes IS DISTINCT FROM OLD.requested_changes
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'workflow approval review binding is immutable';
    END IF;
    IF OLD.replacement_request_id IS NOT NULL
       AND NEW.replacement_request_id IS DISTINCT FROM OLD.replacement_request_id THEN
        RAISE EXCEPTION 'workflow approval review replacement is immutable once set';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_approval_review_guard
    ON workflow_platform.approval_review;
CREATE TRIGGER workflow_approval_review_guard
    BEFORE UPDATE OR DELETE ON workflow_platform.approval_review
    FOR EACH ROW
    EXECUTE FUNCTION workflow_platform.guard_approval_review_mutation();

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
        OR (
            OLD.state = 'awaiting_approval'
            AND NEW.state = 'blocked'
            AND NEW.finished_at IS NOT NULL
            AND NEW.error_code IN (
                'WORKFLOW_CHANGES_REQUESTED',
                'WORKFLOW_APPROVAL_REJECTED'
            )
        )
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

COMMENT ON TABLE workflow_platform.approval_review IS
    'Immutable approver change requests and rejection decisions. Original plans remain immutable; adjustment creates a new revision request.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_016_approval_review',
    'Approval change requests, rejection reviews and predecessor-linked revision requests'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
