BEGIN;

CREATE SCHEMA IF NOT EXISTS intelligence;

CREATE TABLE IF NOT EXISTS intelligence.policy_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$'),
    policy_count integer NOT NULL CHECK (policy_count BETWEEN 1 AND 500),
    catalog jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS intelligence_policy_one_active_idx
    ON intelligence.policy_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS intelligence.knowledge_review_proposal (
    proposal_id uuid PRIMARY KEY,
    dedupe_key text NOT NULL UNIQUE CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
    knowledge_id text NOT NULL CHECK (
        length(knowledge_id) BETWEEN 3 AND 200
        AND knowledge_id !~ '[[:cntrl:]]'
    ),
    knowledge_path text NOT NULL CHECK (
        length(knowledge_path) BETWEEN 10 AND 500
        AND knowledge_path LIKE 'knowledge/%'
        AND knowledge_path !~ '[[:cntrl:]]'
        AND knowledge_path !~ '\.\.'
    ),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    reason_code text NOT NULL CHECK (
        reason_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    review_by date,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(evidence) = 'object'
    ),
    status text NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'acknowledged', 'completed', 'dismissed')
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    decided_by_role text,
    decision_reason_sha256 text CHECK (
        decision_reason_sha256 IS NULL
        OR decision_reason_sha256 ~ '^[0-9a-f]{64}$'
    ),
    CHECK (
        (
            status IN ('open', 'acknowledged')
            AND decided_at IS NULL
            AND decided_by_role IS NULL
            AND decision_reason_sha256 IS NULL
        )
        OR (
            status IN ('completed', 'dismissed')
            AND decided_at IS NOT NULL
            AND decided_by_role IS NOT NULL
            AND decided_by_role ~ '^[a-z][a-z0-9_.-]{2,79}$'
        )
    )
);

CREATE INDEX IF NOT EXISTS intelligence_knowledge_review_open_idx
    ON intelligence.knowledge_review_proposal (
        status, review_by NULLS LAST, created_at
    );
CREATE INDEX IF NOT EXISTS intelligence_knowledge_review_knowledge_idx
    ON intelligence.knowledge_review_proposal (
        knowledge_id, created_at DESC
    );

CREATE TABLE IF NOT EXISTS intelligence.knowledge_review_action (
    action_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    proposal_id uuid NOT NULL
        REFERENCES intelligence.knowledge_review_proposal(proposal_id),
    action_code text NOT NULL CHECK (
        action_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    actor_role text NOT NULL CHECK (
        actor_role ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    result_status text NOT NULL CHECK (
        result_status IN ('open', 'acknowledged', 'completed', 'dismissed')
    ),
    reason_sha256 text CHECK (
        reason_sha256 IS NULL OR reason_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS intelligence_knowledge_review_action_idx
    ON intelligence.knowledge_review_action (proposal_id, action_id);

CREATE OR REPLACE FUNCTION intelligence.guard_policy_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'intelligence policy releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.policy_count <> OLD.policy_count
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION 'intelligence policy release binding is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'intelligence policy release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS intelligence_policy_release_guard
    ON intelligence.policy_release;
CREATE TRIGGER intelligence_policy_release_guard
    BEFORE UPDATE OR DELETE ON intelligence.policy_release
    FOR EACH ROW EXECUTE FUNCTION intelligence.guard_policy_release();

CREATE OR REPLACE FUNCTION intelligence.guard_knowledge_proposal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'intelligence knowledge proposals cannot be deleted';
    END IF;
    IF NEW.proposal_id <> OLD.proposal_id
       OR NEW.dedupe_key <> OLD.dedupe_key
       OR NEW.knowledge_id <> OLD.knowledge_id
       OR NEW.knowledge_path <> OLD.knowledge_path
       OR NEW.content_sha256 <> OLD.content_sha256
       OR NEW.reason_code <> OLD.reason_code
       OR NEW.review_by IS DISTINCT FROM OLD.review_by
       OR NEW.evidence IS DISTINCT FROM OLD.evidence
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'intelligence knowledge proposal binding is immutable';
    END IF;
    IF OLD.status IN ('completed', 'dismissed') THEN
        RAISE EXCEPTION 'finished intelligence knowledge proposal is immutable';
    END IF;
    IF OLD.status = 'open' THEN
        IF NEW.status NOT IN ('open', 'acknowledged', 'completed', 'dismissed') THEN
            RAISE EXCEPTION 'intelligence knowledge proposal transition invalid';
        END IF;
    ELSIF OLD.status = 'acknowledged' THEN
        IF NEW.status NOT IN ('acknowledged', 'completed', 'dismissed') THEN
            RAISE EXCEPTION 'intelligence knowledge proposal transition invalid';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS intelligence_knowledge_proposal_guard
    ON intelligence.knowledge_review_proposal;
CREATE TRIGGER intelligence_knowledge_proposal_guard
    BEFORE UPDATE OR DELETE ON intelligence.knowledge_review_proposal
    FOR EACH ROW
    EXECUTE FUNCTION intelligence.guard_knowledge_proposal();

CREATE OR REPLACE FUNCTION intelligence.reject_review_action_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'intelligence knowledge review actions are append-only';
END;
$$;

DROP TRIGGER IF EXISTS intelligence_knowledge_action_append_only
    ON intelligence.knowledge_review_action;
CREATE TRIGGER intelligence_knowledge_action_append_only
    BEFORE UPDATE OR DELETE ON intelligence.knowledge_review_action
    FOR EACH ROW
    EXECUTE FUNCTION intelligence.reject_review_action_mutation();

COMMENT ON SCHEMA intelligence IS
    'Versioned orchestration policies and proposal-only knowledge governance. Never writes externally.';
COMMENT ON TABLE intelligence.knowledge_review_proposal IS
    'Evidence-bound review proposals. Approval never edits knowledge files automatically.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'intelligence_platform_001_foundation',
    'Versioned policies and proposal-only knowledge review queue'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
