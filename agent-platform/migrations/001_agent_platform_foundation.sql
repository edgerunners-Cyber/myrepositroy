BEGIN;

CREATE SCHEMA IF NOT EXISTS agent_platform;

CREATE TABLE IF NOT EXISTS agent_platform.workforce_catalog_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$'),
    agent_count integer NOT NULL CHECK (agent_count BETWEEN 1 AND 500),
    active_agent_count integer NOT NULL CHECK (active_agent_count >= 0),
    external_write_agent_count integer NOT NULL DEFAULT 0
        CHECK (external_write_agent_count = 0),
    catalog jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_workforce_catalog_active_idx
    ON agent_platform.workforce_catalog_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS agent_platform.agent_run (
    run_id uuid PRIMARY KEY,
    agent_id text NOT NULL CHECK (
        agent_id ~ '^[a-z][a-z0-9-]{2,119}$'
    ),
    agent_version text NOT NULL CHECK (
        agent_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_version text NOT NULL CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ) REFERENCES agent_platform.workforce_catalog_release(catalog_version),
    task_kind text NOT NULL CHECK (
        task_kind ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    scope_region text NOT NULL CHECK (scope_region = 'SG'),
    scope_shop_id text NOT NULL CHECK (scope_shop_id ~ '^[0-9]{8,32}$'),
    status text NOT NULL DEFAULT 'running' CHECK (
        status IN ('running', 'succeeded', 'failed', 'abstained')
    ),
    input_manifest_sha256 text NOT NULL CHECK (
        input_manifest_sha256 ~ '^[0-9a-f]{64}$'
    ),
    context_refs jsonb NOT NULL CHECK (
        jsonb_typeof(context_refs) = 'array'
        AND jsonb_array_length(context_refs) BETWEEN 1 AND 20
    ),
    policy_version text NOT NULL CHECK (
        policy_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    knowledge_snapshot_sha256 text NOT NULL CHECK (
        knowledge_snapshot_sha256 ~ '^[0-9a-f]{64}$'
    ),
    error_code text CHECK (
        error_code IS NULL
        OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    output_sha256 text CHECK (
        output_sha256 IS NULL
        OR output_sha256 ~ '^[0-9a-f]{64}$'
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK (
        (status = 'running' AND finished_at IS NULL AND error_code IS NULL)
        OR (
            status = 'succeeded'
            AND finished_at IS NOT NULL
            AND error_code IS NULL
            AND output_sha256 IS NOT NULL
        )
        OR (
            status IN ('failed', 'abstained')
            AND finished_at IS NOT NULL
            AND error_code IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS agent_run_recent_idx
    ON agent_platform.agent_run (started_at DESC);
CREATE INDEX IF NOT EXISTS agent_run_agent_idx
    ON agent_platform.agent_run (agent_id, started_at DESC);

CREATE TABLE IF NOT EXISTS agent_platform.proposal (
    proposal_id uuid PRIMARY KEY,
    proposal_key text NOT NULL UNIQUE CHECK (
        proposal_key ~ '^[0-9a-f]{64}$'
    ),
    run_id uuid NOT NULL REFERENCES agent_platform.agent_run(run_id),
    proposal_type text NOT NULL CHECK (
        proposal_type IN (
            'data_quality_finding',
            'collection_anomaly',
            'daily_report',
            'maintenance_recommendation',
            'business_signal',
            'business_card_draft',
            'approval_material',
            'knowledge_review',
            'knowledge_update_proposal',
            'incident_case_draft',
            'recovery_recommendation',
            'escalation_summary'
        )
    ),
    target_domain text NOT NULL CHECK (
        target_domain ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    schema_version text NOT NULL CHECK (
        schema_version = 'agent-proposal-envelope.v1'
    ),
    evidence_refs text[] NOT NULL CHECK (
        cardinality(evidence_refs) BETWEEN 1 AND 50
    ),
    payload jsonb NOT NULL CHECK (
        jsonb_typeof(payload) = 'object'
        AND octet_length(payload::text) BETWEEN 2 AND 65536
    ),
    payload_sha256 text NOT NULL CHECK (
        payload_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_proposal_run_idx
    ON agent_platform.proposal (run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_proposal_recent_idx
    ON agent_platform.proposal (created_at DESC);

CREATE OR REPLACE FUNCTION agent_platform.guard_workforce_catalog_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'agent workforce catalog releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.agent_count <> OLD.agent_count
           OR NEW.active_agent_count <> OLD.active_agent_count
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION 'agent workforce catalog release is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'agent workforce catalog release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS agent_workforce_catalog_guard
    ON agent_platform.workforce_catalog_release;
CREATE TRIGGER agent_workforce_catalog_guard
    BEFORE UPDATE OR DELETE ON agent_platform.workforce_catalog_release
    FOR EACH ROW
    EXECUTE FUNCTION agent_platform.guard_workforce_catalog_release();

CREATE OR REPLACE FUNCTION agent_platform.guard_agent_run()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'agent run records cannot be deleted';
    END IF;
    IF NEW.run_id <> OLD.run_id
       OR NEW.agent_id <> OLD.agent_id
       OR NEW.agent_version <> OLD.agent_version
       OR NEW.catalog_version <> OLD.catalog_version
       OR NEW.task_kind <> OLD.task_kind
       OR NEW.scope_region <> OLD.scope_region
       OR NEW.scope_shop_id <> OLD.scope_shop_id
       OR NEW.input_manifest_sha256 <> OLD.input_manifest_sha256
       OR NEW.context_refs IS DISTINCT FROM OLD.context_refs
       OR NEW.policy_version <> OLD.policy_version
       OR NEW.knowledge_snapshot_sha256 <> OLD.knowledge_snapshot_sha256
       OR NEW.started_at <> OLD.started_at
       OR NEW.external_writes <> OLD.external_writes THEN
        RAISE EXCEPTION 'agent run binding is immutable';
    END IF;
    IF OLD.status <> 'running' THEN
        RAISE EXCEPTION 'finished agent run is immutable';
    END IF;
    IF NEW.status = 'running' THEN
        RAISE EXCEPTION 'agent run transition invalid';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS agent_run_guard ON agent_platform.agent_run;
CREATE TRIGGER agent_run_guard
    BEFORE UPDATE OR DELETE ON agent_platform.agent_run
    FOR EACH ROW
    EXECUTE FUNCTION agent_platform.guard_agent_run();

CREATE OR REPLACE FUNCTION agent_platform.guard_agent_proposal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1
              FROM agent_platform.agent_run run
              JOIN agent_platform.workforce_catalog_release release
                ON release.catalog_version = run.catalog_version
             WHERE run.run_id = NEW.run_id
               AND run.status = 'succeeded'
               AND EXISTS (
                   SELECT 1
                     FROM jsonb_array_elements(release.catalog -> 'profiles') profile
                    WHERE profile ->> 'agentId' = run.agent_id
                      AND jsonb_exists(
                          profile -> 'proposalTypes',
                          NEW.proposal_type
                      )
                      AND jsonb_exists(
                          profile -> 'targetDomains',
                          NEW.target_domain
                      )
               )
        ) THEN
            RAISE EXCEPTION
                'agent proposal requires succeeded run inside registered boundary';
        END IF;
        IF cardinality(NEW.evidence_refs) <> (
            SELECT count(DISTINCT evidence)
              FROM unnest(NEW.evidence_refs) evidence
        ) THEN
            RAISE EXCEPTION 'agent proposal evidence references must be unique';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'agent proposals cannot be deleted';
    END IF;
    RAISE EXCEPTION 'agent proposals are append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS agent_proposal_guard ON agent_platform.proposal;
CREATE TRIGGER agent_proposal_guard
    BEFORE INSERT OR UPDATE OR DELETE ON agent_platform.proposal
    FOR EACH ROW
    EXECUTE FUNCTION agent_platform.guard_agent_proposal();

COMMENT ON SCHEMA agent_platform IS
    'Governed agent registry, run metadata and append-only proposals. No direct execution authority.';
COMMENT ON TABLE agent_platform.proposal IS
    'Evidence-bound proposals only. Approval, dispatch and external writes belong to separate controlled layers.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'agent_platform_001_foundation',
    'Governed agent workforce catalog, run ledger and proposal boundary'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
