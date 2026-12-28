BEGIN;

ALTER TABLE tool_factory.dispatch_inbox
    ADD COLUMN IF NOT EXISTS shop_id text;
ALTER TABLE tool_factory.execution_job
    ADD COLUMN IF NOT EXISTS shop_id text;
ALTER TABLE tool_factory.execution_ledger
    ADD COLUMN IF NOT EXISTS shop_id text;
ALTER TABLE tool_factory.result_outbox
    ADD COLUMN IF NOT EXISTS shop_id text;

UPDATE tool_factory.dispatch_inbox i
   SET shop_id = d.shop_id
  FROM business_platform.dispatch_outbox d
 WHERE d.dispatch_id = i.dispatch_id
   AND i.shop_id IS DISTINCT FROM d.shop_id;

UPDATE tool_factory.execution_job j
   SET shop_id = i.shop_id
  FROM tool_factory.dispatch_inbox i
 WHERE i.inbox_id = j.inbox_id
   AND j.shop_id IS DISTINCT FROM i.shop_id;

UPDATE tool_factory.execution_ledger l
   SET shop_id = j.shop_id
  FROM tool_factory.execution_job j
 WHERE j.job_id = l.job_id
   AND l.shop_id IS DISTINCT FROM j.shop_id;

UPDATE tool_factory.result_outbox r
   SET shop_id = i.shop_id
  FROM tool_factory.dispatch_inbox i
 WHERE i.dispatch_id = r.dispatch_id
   AND r.shop_id IS DISTINCT FROM i.shop_id;

ALTER TABLE tool_factory.dispatch_inbox
    DROP CONSTRAINT IF EXISTS dispatch_inbox_shop_id_check;
ALTER TABLE tool_factory.dispatch_inbox
    ADD CONSTRAINT dispatch_inbox_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );
ALTER TABLE tool_factory.execution_job
    DROP CONSTRAINT IF EXISTS execution_job_shop_id_check;
ALTER TABLE tool_factory.execution_job
    ADD CONSTRAINT execution_job_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );
ALTER TABLE tool_factory.execution_ledger
    DROP CONSTRAINT IF EXISTS execution_ledger_shop_id_check;
ALTER TABLE tool_factory.execution_ledger
    ADD CONSTRAINT execution_ledger_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );
ALTER TABLE tool_factory.result_outbox
    DROP CONSTRAINT IF EXISTS result_outbox_shop_id_check;
ALTER TABLE tool_factory.result_outbox
    ADD CONSTRAINT result_outbox_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );

CREATE INDEX IF NOT EXISTS dispatch_inbox_shop_status_idx
    ON tool_factory.dispatch_inbox (shop_id, status, received_at);
CREATE INDEX IF NOT EXISTS execution_job_shop_status_idx
    ON tool_factory.execution_job (shop_id, status, created_at);
CREATE INDEX IF NOT EXISTS execution_ledger_shop_outcome_idx
    ON tool_factory.execution_ledger (shop_id, outcome, dispatch_started_at DESC);
CREATE INDEX IF NOT EXISTS result_outbox_shop_delivery_idx
    ON tool_factory.result_outbox (shop_id, delivered_at NULLS FIRST, created_at);

CREATE OR REPLACE FUNCTION tool_factory.project_dispatch_inbox_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    upstream_shop text;
BEGIN
    SELECT shop_id INTO upstream_shop
      FROM business_platform.dispatch_outbox
     WHERE dispatch_id = NEW.dispatch_id;
    IF FOUND THEN
        IF NEW.shop_id IS NOT NULL
           AND NEW.shop_id IS DISTINCT FROM upstream_shop THEN
            RAISE EXCEPTION 'tool dispatch shop scope does not match business dispatch';
        END IF;
        NEW.shop_id := upstream_shop;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dispatch_inbox_shop_scope
    ON tool_factory.dispatch_inbox;
CREATE TRIGGER dispatch_inbox_shop_scope
    BEFORE INSERT OR UPDATE OF dispatch_id, shop_id
    ON tool_factory.dispatch_inbox
    FOR EACH ROW EXECUTE FUNCTION tool_factory.project_dispatch_inbox_shop_scope();

CREATE OR REPLACE FUNCTION tool_factory.project_execution_job_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parent_shop text;
BEGIN
    SELECT shop_id INTO parent_shop
      FROM tool_factory.dispatch_inbox
     WHERE inbox_id = NEW.inbox_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'tool execution inbox does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL
       AND parent_shop IS NOT NULL
       AND NEW.shop_id IS DISTINCT FROM parent_shop THEN
        RAISE EXCEPTION 'tool execution shop scope does not match inbox';
    END IF;
    NEW.shop_id := COALESCE(parent_shop, NEW.shop_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS execution_job_shop_scope
    ON tool_factory.execution_job;
CREATE TRIGGER execution_job_shop_scope
    BEFORE INSERT OR UPDATE OF inbox_id, shop_id
    ON tool_factory.execution_job
    FOR EACH ROW EXECUTE FUNCTION tool_factory.project_execution_job_shop_scope();

CREATE OR REPLACE FUNCTION tool_factory.project_execution_ledger_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parent_shop text;
BEGIN
    SELECT shop_id INTO parent_shop
      FROM tool_factory.execution_job
     WHERE job_id = NEW.job_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'tool execution job does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL
       AND parent_shop IS NOT NULL
       AND NEW.shop_id IS DISTINCT FROM parent_shop THEN
        RAISE EXCEPTION 'tool ledger shop scope does not match job';
    END IF;
    NEW.shop_id := COALESCE(parent_shop, NEW.shop_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS execution_ledger_shop_scope
    ON tool_factory.execution_ledger;
CREATE TRIGGER execution_ledger_shop_scope
    BEFORE INSERT OR UPDATE OF job_id, shop_id
    ON tool_factory.execution_ledger
    FOR EACH ROW EXECUTE FUNCTION tool_factory.project_execution_ledger_shop_scope();

CREATE OR REPLACE FUNCTION tool_factory.project_result_outbox_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parent_shop text;
BEGIN
    SELECT shop_id INTO parent_shop
      FROM tool_factory.dispatch_inbox
     WHERE dispatch_id = NEW.dispatch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'tool result dispatch does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL
       AND parent_shop IS NOT NULL
       AND NEW.shop_id IS DISTINCT FROM parent_shop THEN
        RAISE EXCEPTION 'tool result shop scope does not match dispatch';
    END IF;
    NEW.shop_id := COALESCE(parent_shop, NEW.shop_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS result_outbox_shop_scope
    ON tool_factory.result_outbox;
CREATE TRIGGER result_outbox_shop_scope
    BEFORE INSERT OR UPDATE OF dispatch_id, shop_id
    ON tool_factory.result_outbox
    FOR EACH ROW EXECUTE FUNCTION tool_factory.project_result_outbox_shop_scope();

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
       OR NEW.dispatch_started_at <> OLD.dispatch_started_at
       OR NEW.shop_id IS DISTINCT FROM OLD.shop_id THEN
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

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_006_shop_scope_projection',
    'Structured shop scope propagated through dispatch, execution and result outbox'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
