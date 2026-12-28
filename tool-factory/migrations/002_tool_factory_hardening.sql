BEGIN;

CREATE OR REPLACE FUNCTION tool_factory.reject_execution_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'tool execution ledger cannot be deleted';
    END IF;
    IF OLD.outcome <> 'dispatching' THEN
        RAISE EXCEPTION 'finished tool execution is immutable';
    END IF;
    IF NEW.execution_id <> OLD.execution_id
       OR NEW.job_id <> OLD.job_id
       OR NEW.dispatch_attempt <> 1
       OR NEW.dispatch_started_at <> OLD.dispatch_started_at THEN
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

CREATE OR REPLACE FUNCTION tool_factory.reject_object_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'tool_factory.object is immutable';
END;
$$;

DROP TRIGGER IF EXISTS tool_object_immutable ON tool_factory.object;
CREATE TRIGGER tool_object_immutable
    BEFORE UPDATE OR DELETE ON tool_factory.object
    FOR EACH ROW EXECUTE FUNCTION tool_factory.reject_object_mutation();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_002_hardening',
    'Execution ledger delete prohibition and immutable encrypted objects'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
