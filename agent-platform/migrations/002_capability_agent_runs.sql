BEGIN;

CREATE TABLE IF NOT EXISTS agent_platform.capability_run (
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
    capability text NOT NULL CHECK (
        capability ~ '^[a-z][a-z0-9_.:-]{2,119}$'
    ),
    handler_ref text NOT NULL CHECK (
        length(handler_ref) BETWEEN 3 AND 200
    ),
    mode text NOT NULL CHECK (mode = 'deterministic_capability'),
    input_sha256 text NOT NULL CHECK (
        input_sha256 ~ '^[0-9a-f]{64}$'
    ),
    status text NOT NULL DEFAULT 'running' CHECK (
        status IN ('running', 'succeeded', 'failed', 'blocked')
    ),
    attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count = 1),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    output_sha256 text CHECK (
        output_sha256 IS NULL
        OR output_sha256 ~ '^[0-9a-f]{64}$'
    ),
    error_code text CHECK (
        error_code IS NULL
        OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK (
        (
            status = 'running'
            AND finished_at IS NULL
            AND output_sha256 IS NULL
            AND error_code IS NULL
        )
        OR (
            status = 'succeeded'
            AND finished_at IS NOT NULL
            AND output_sha256 IS NOT NULL
            AND error_code IS NULL
        )
        OR (
            status IN ('failed', 'blocked')
            AND finished_at IS NOT NULL
            AND output_sha256 IS NULL
            AND error_code IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS capability_run_recent_idx
    ON agent_platform.capability_run (started_at DESC);
CREATE INDEX IF NOT EXISTS capability_run_agent_idx
    ON agent_platform.capability_run (agent_id, started_at DESC);

CREATE OR REPLACE FUNCTION agent_platform.guard_capability_run()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'capability agent runs cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1
              FROM agent_platform.workforce_catalog_release release
              JOIN jsonb_array_elements(
                       release.catalog -> 'capabilityProfiles'
                   ) profile ON true
              JOIN jsonb_array_elements(profile -> 'capabilities') capability
                ON true
             WHERE release.catalog_version = NEW.catalog_version
               AND release.active = true
               AND profile ->> 'agentId' = NEW.agent_id
               AND profile ->> 'status' = 'active'
               AND profile ->> 'mode' = 'deterministic_capability'
               AND capability ->> 'capability' = NEW.capability
               AND capability ->> 'handlerRef' = NEW.handler_ref
               AND capability ->> 'maximumAttempts' = '1'
               AND capability ->> 'externalWrites' = '0'
        ) THEN
            RAISE EXCEPTION 'capability run outside active registered boundary';
        END IF;
        IF NEW.status <> 'running'
           OR NEW.attempt_count <> 1
           OR NEW.external_writes <> 0 THEN
            RAISE EXCEPTION 'capability run must begin single-attempt running';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.run_id <> OLD.run_id
       OR NEW.agent_id <> OLD.agent_id
       OR NEW.agent_version <> OLD.agent_version
       OR NEW.catalog_version <> OLD.catalog_version
       OR NEW.capability <> OLD.capability
       OR NEW.handler_ref <> OLD.handler_ref
       OR NEW.mode <> OLD.mode
       OR NEW.input_sha256 <> OLD.input_sha256
       OR NEW.attempt_count <> OLD.attempt_count
       OR NEW.external_writes <> OLD.external_writes
       OR NEW.started_at <> OLD.started_at THEN
        RAISE EXCEPTION 'capability run binding is immutable';
    END IF;
    IF OLD.status <> 'running' THEN
        RAISE EXCEPTION 'finished capability run is immutable';
    END IF;
    IF NEW.status = 'running' THEN
        RAISE EXCEPTION 'capability run transition invalid';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS agent_capability_run_guard
    ON agent_platform.capability_run;
CREATE TRIGGER agent_capability_run_guard
    BEFORE INSERT OR UPDATE OR DELETE ON agent_platform.capability_run
    FOR EACH ROW EXECUTE FUNCTION agent_platform.guard_capability_run();

COMMENT ON TABLE agent_platform.capability_run IS
    'Deterministic capability-agent execution ledger. No proposal, approval, dispatch or external-write authority.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'agent_platform_002_capability_runs',
    'Deterministic capability-agent registry execution ledger with single attempt and zero writes'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
