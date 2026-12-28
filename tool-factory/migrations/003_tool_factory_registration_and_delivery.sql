BEGIN;

ALTER TABLE tool_factory.tool_registry
    ADD COLUMN IF NOT EXISTS registration_status text;
ALTER TABLE tool_factory.tool_registry
    ADD COLUMN IF NOT EXISTS registration_updated_at timestamptz
        NOT NULL DEFAULT now();

ALTER TABLE tool_factory.tool_registry
    DROP CONSTRAINT IF EXISTS tool_registry_registration_status_check;
ALTER TABLE tool_factory.tool_registry
    DROP CONSTRAINT IF EXISTS tool_registry_ready_flag_consistent;

UPDATE tool_factory.tool_registry
   SET registration_status = 'proposed'
 WHERE registration_status IS NULL;

UPDATE tool_factory.tool_registry
   SET enabled = (registration_status = 'ready');

ALTER TABLE tool_factory.tool_registry
    ALTER COLUMN registration_status SET DEFAULT 'proposed';
ALTER TABLE tool_factory.tool_registry
    ALTER COLUMN enabled SET DEFAULT false;

ALTER TABLE tool_factory.tool_registry
    ALTER COLUMN registration_status SET NOT NULL;
ALTER TABLE tool_factory.tool_registry
    ADD CONSTRAINT tool_registry_registration_status_check CHECK (
        registration_status IN ('proposed', 'ready', 'disabled', 'retired')
    );
ALTER TABLE tool_factory.tool_registry
    ADD CONSTRAINT tool_registry_ready_flag_consistent CHECK (
        enabled = (registration_status = 'ready')
    );

CREATE OR REPLACE FUNCTION tool_factory.guard_execution_registry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    registration text;
BEGIN
    SELECT registration_status INTO registration
      FROM tool_factory.tool_registry
     WHERE tool_name = NEW.tool_name;
    IF registration IS DISTINCT FROM 'ready' THEN
        RAISE EXCEPTION 'tool is not ready for execution';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_job_requires_ready_registration
    ON tool_factory.execution_job;
CREATE TRIGGER tool_job_requires_ready_registration
    BEFORE INSERT ON tool_factory.execution_job
    FOR EACH ROW EXECUTE FUNCTION tool_factory.guard_execution_registry();

ALTER TABLE tool_factory.result_outbox
    ADD COLUMN IF NOT EXISTS delivery_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE tool_factory.result_outbox
    DROP CONSTRAINT IF EXISTS tool_result_delivery_attempts_check;
ALTER TABLE tool_factory.result_outbox
    ADD CONSTRAINT tool_result_delivery_attempts_check CHECK (
        delivery_attempts BETWEEN 0 AND 100
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_003_registration_and_delivery',
    'Tool registration lifecycle and result outbox delivery accounting'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
