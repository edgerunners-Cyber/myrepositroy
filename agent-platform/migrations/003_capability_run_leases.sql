BEGIN;

ALTER TABLE agent_platform.capability_run
    ADD COLUMN IF NOT EXISTS lease_token uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz NOT NULL
        DEFAULT (now() + interval '2 minutes');

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'capability_run_lease_valid'
           AND conrelid = 'agent_platform.capability_run'::regclass
    ) THEN
        ALTER TABLE agent_platform.capability_run
            ADD CONSTRAINT capability_run_lease_valid
            CHECK (lease_expires_at > heartbeat_at);
    END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS capability_run_lease_idx
    ON agent_platform.capability_run (lease_expires_at)
    WHERE status = 'running';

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
       OR NEW.lease_token IS DISTINCT FROM OLD.lease_token
       OR NEW.started_at <> OLD.started_at THEN
        RAISE EXCEPTION 'capability run binding is immutable';
    END IF;
    IF OLD.status <> 'running' THEN
        RAISE EXCEPTION 'finished capability run is immutable';
    END IF;
    IF NEW.status = 'running' THEN
        IF NEW.finished_at IS NOT NULL
           OR NEW.output_sha256 IS NOT NULL
           OR NEW.error_code IS NOT NULL
           OR NEW.heartbeat_at <= OLD.heartbeat_at
           OR NEW.lease_expires_at <= OLD.lease_expires_at THEN
            RAISE EXCEPTION 'capability run heartbeat invalid';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.heartbeat_at < OLD.heartbeat_at
       OR NEW.lease_expires_at < OLD.lease_expires_at THEN
        RAISE EXCEPTION 'capability run terminal lease invalid';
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
    'Deterministic capability-agent ledger with heartbeated leases, single attempt and zero external writes.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'agent_platform_003_capability_run_leases',
    'Heartbeated capability-run leases and expired-run recovery boundary'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
