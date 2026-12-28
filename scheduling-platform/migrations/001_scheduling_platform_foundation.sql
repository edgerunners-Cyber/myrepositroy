BEGIN;

CREATE SCHEMA IF NOT EXISTS scheduling_platform;

CREATE TABLE IF NOT EXISTS scheduling_platform.task_catalog_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$'),
    task_count integer NOT NULL CHECK (task_count BETWEEN 1 AND 5000),
    enabled_task_count integer NOT NULL CHECK (enabled_task_count >= 0),
    blocked_task_count integer NOT NULL CHECK (blocked_task_count >= 0),
    planned_task_count integer NOT NULL CHECK (planned_task_count >= 0),
    external_write_task_count integer NOT NULL DEFAULT 0
        CHECK (external_write_task_count = 0),
    catalog jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS scheduling_task_catalog_active_idx
    ON scheduling_platform.task_catalog_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS scheduling_platform.task_run (
    run_id uuid PRIMARY KEY,
    task_id text NOT NULL CHECK (task_id ~ '^[a-z][a-z0-9_.-]{2,119}$'),
    connector_id text NOT NULL CHECK (connector_id ~ '^[a-z][a-z0-9_.-]{1,119}$'),
    capability_id text NOT NULL CHECK (capability_id ~ '^[a-z][a-z0-9_.-]{1,119}$'),
    dataset text NOT NULL CHECK (dataset ~ '^[a-z][a-z0-9_.-]{1,119}$'),
    trigger_kind text NOT NULL CHECK (
        trigger_kind IN ('scheduled', 'manual', 'recovery')
    ),
    status text NOT NULL DEFAULT 'running' CHECK (
        status IN (
            'running', 'succeeded', 'partial', 'failed',
            'blocked', 'skipped_overlap'
        )
    ),
    attempt integer NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 3),
    error_code text CHECK (
        error_code IS NULL
        OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK (
        (status = 'running' AND finished_at IS NULL)
        OR (status <> 'running' AND finished_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS scheduling_task_run_recent_idx
    ON scheduling_platform.task_run (started_at DESC);
CREATE INDEX IF NOT EXISTS scheduling_task_run_task_idx
    ON scheduling_platform.task_run (task_id, started_at DESC);

CREATE OR REPLACE FUNCTION scheduling_platform.guard_task_catalog_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'schedule task catalog releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.task_count <> OLD.task_count
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION 'schedule task catalog binding is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'schedule task catalog release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS scheduling_task_catalog_guard
    ON scheduling_platform.task_catalog_release;
CREATE TRIGGER scheduling_task_catalog_guard
    BEFORE UPDATE OR DELETE ON scheduling_platform.task_catalog_release
    FOR EACH ROW
    EXECUTE FUNCTION scheduling_platform.guard_task_catalog_release();

CREATE OR REPLACE FUNCTION scheduling_platform.guard_task_run()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'schedule task runs cannot be deleted';
    END IF;
    IF NEW.run_id <> OLD.run_id
       OR NEW.task_id <> OLD.task_id
       OR NEW.connector_id <> OLD.connector_id
       OR NEW.capability_id <> OLD.capability_id
       OR NEW.dataset <> OLD.dataset
       OR NEW.trigger_kind <> OLD.trigger_kind
       OR NEW.attempt <> OLD.attempt
       OR NEW.started_at <> OLD.started_at
       OR NEW.external_writes <> OLD.external_writes THEN
        RAISE EXCEPTION 'schedule task run binding is immutable';
    END IF;
    IF OLD.status <> 'running' THEN
        RAISE EXCEPTION 'finished schedule task run is immutable';
    END IF;
    IF NEW.status = 'running' THEN
        RAISE EXCEPTION 'schedule task run transition invalid';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS scheduling_task_run_guard
    ON scheduling_platform.task_run;
CREATE TRIGGER scheduling_task_run_guard
    BEFORE UPDATE OR DELETE ON scheduling_platform.task_run
    FOR EACH ROW
    EXECUTE FUNCTION scheduling_platform.guard_task_run();

COMMENT ON SCHEMA scheduling_platform IS
    'Internal scheduling catalog and append-only task run ledger. External writes are forbidden.';
COMMENT ON TABLE scheduling_platform.task_run IS
    'Restricted execution metadata only. No credentials, raw payloads or customer data.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'scheduling_platform_001_foundation',
    'Internal task catalog, freshness policy and read-only run ledger'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
