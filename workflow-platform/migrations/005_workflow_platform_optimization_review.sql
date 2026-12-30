BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_review (
    review_id uuid PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    store_code text NOT NULL CHECK (
        store_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    product_id text NOT NULL CHECK (
        product_id ~ '^[0-9]{1,30}$'
    ),
    expected_body jsonb NOT NULL CHECK (
        jsonb_typeof(expected_body) = 'object'
    ),
    expected_body_sha256 text NOT NULL CHECK (
        expected_body_sha256 ~ '^[0-9a-f]{64}$'
    ),
    proposal_sha256 text NOT NULL CHECK (
        proposal_sha256 ~ '^[0-9a-f]{64}$'
    ),
    reference_profile_sha256 text CHECK (
        reference_profile_sha256 IS NULL
        OR reference_profile_sha256 ~ '^[0-9a-f]{64}$'
    ),
    state text NOT NULL DEFAULT 'pending' CHECK (
        state IN ('pending', 'published', 'rejected', 'expired')
    ),
    check_count integer NOT NULL DEFAULT 0 CHECK (
        check_count BETWEEN 0 AND 1000000
    ),
    next_check_at timestamptz NOT NULL,
    lease_token uuid,
    lease_owner text,
    lease_expires_at timestamptz,
    last_checked_at timestamptz,
    last_error_code text CHECK (
        last_error_code IS NULL
        OR last_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz,
    finished_at timestamptz,
    CHECK (
        (state = 'pending'
            AND published_at IS NULL
            AND finished_at IS NULL)
        OR (state = 'published'
            AND published_at IS NOT NULL
            AND finished_at IS NOT NULL)
        OR (state IN ('rejected', 'expired')
            AND published_at IS NULL
            AND finished_at IS NOT NULL)
    ),
    CHECK (
        (lease_token IS NULL
            AND lease_owner IS NULL
            AND lease_expires_at IS NULL)
        OR (state = 'pending'
            AND lease_token IS NOT NULL
            AND lease_owner IS NOT NULL
            AND lease_expires_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS optimization_review_due_idx
    ON workflow_platform.optimization_review (next_check_at, review_id)
    WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS optimization_review_lease_idx
    ON workflow_platform.optimization_review (lease_expires_at)
    WHERE state = 'pending' AND lease_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_review_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    review_id uuid NOT NULL REFERENCES workflow_platform.optimization_review(review_id),
    event_code text NOT NULL CHECK (
        event_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    from_state text,
    to_state text NOT NULL,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS optimization_review_event_idx
    ON workflow_platform.optimization_review_event (review_id, event_id);

CREATE OR REPLACE FUNCTION workflow_platform.guard_optimization_review()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'optimization review rows cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'pending' OR NEW.check_count <> 0 OR NEW.lease_token IS NOT NULL THEN
            RAISE EXCEPTION 'optimization review must begin pending';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.review_id <> OLD.review_id
       OR NEW.request_id <> OLD.request_id
       OR NEW.store_code <> OLD.store_code
       OR NEW.product_id <> OLD.product_id
       OR NEW.expected_body IS DISTINCT FROM OLD.expected_body
       OR NEW.expected_body_sha256 <> OLD.expected_body_sha256
       OR NEW.proposal_sha256 <> OLD.proposal_sha256
       OR NEW.reference_profile_sha256 IS DISTINCT FROM OLD.reference_profile_sha256
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'optimization review binding is immutable';
    END IF;
    IF OLD.state <> 'pending' THEN
        RAISE EXCEPTION 'finished optimization review is immutable';
    END IF;
    IF NEW.state <> OLD.state AND NEW.state NOT IN ('published', 'rejected', 'expired') THEN
        RAISE EXCEPTION 'optimization review transition invalid';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'optimization review timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_review_guard
    ON workflow_platform.optimization_review;
CREATE TRIGGER workflow_optimization_review_guard
    BEFORE INSERT OR UPDATE OR DELETE ON workflow_platform.optimization_review
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_optimization_review();

CREATE OR REPLACE FUNCTION workflow_platform.audit_optimization_review()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.state <> OLD.state THEN
        INSERT INTO workflow_platform.optimization_review_event (
            review_id, event_code, from_state, to_state, error_code
        )
        VALUES (
            NEW.review_id,
            CASE
                WHEN TG_OP = 'INSERT' THEN 'OPTIMIZATION_REVIEW_CREATED'
                ELSE 'OPTIMIZATION_REVIEW_' || upper(NEW.state)
            END,
            CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END,
            NEW.state,
            NEW.last_error_code
        );
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_review_audit
    ON workflow_platform.optimization_review;
CREATE TRIGGER workflow_optimization_review_audit
    AFTER INSERT OR UPDATE OF state ON workflow_platform.optimization_review
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.audit_optimization_review();

CREATE OR REPLACE FUNCTION workflow_platform.reject_optimization_review_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'optimization review events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_review_event_append_only
    ON workflow_platform.optimization_review_event;
CREATE TRIGGER workflow_optimization_review_event_append_only
    BEFORE UPDATE OR DELETE ON workflow_platform.optimization_review_event
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_optimization_review_event_mutation();

COMMENT ON TABLE workflow_platform.optimization_review IS
    'Read-only reconciliation of accepted LISTING text updates; never resends partial_edit.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_005_optimization_review',
    'Product link optimization review tracking with readback-only reconciliation'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
