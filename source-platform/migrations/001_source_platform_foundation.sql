BEGIN;

CREATE SCHEMA IF NOT EXISTS source_platform;

CREATE TABLE IF NOT EXISTS source_platform.connector_catalog_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$'),
    connector_count integer NOT NULL CHECK (connector_count BETWEEN 1 AND 100),
    capability_count integer NOT NULL CHECK (capability_count BETWEEN 1 AND 5000),
    enabled_read_capabilities integer NOT NULL CHECK (enabled_read_capabilities >= 0),
    blocked_read_capabilities integer NOT NULL CHECK (blocked_read_capabilities >= 0),
    controlled_write_capabilities integer NOT NULL CHECK (controlled_write_capabilities >= 0),
    disabled_capabilities integer NOT NULL CHECK (disabled_capabilities >= 0),
    catalog jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS source_platform_connector_catalog_active_idx
    ON source_platform.connector_catalog_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS source_platform.connector_run (
    run_id uuid PRIMARY KEY,
    connector_id text NOT NULL CHECK (
        connector_id ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    connector_version text NOT NULL CHECK (
        connector_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    capability_id text NOT NULL CHECK (
        capability_id ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    dataset text NOT NULL CHECK (
        dataset ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    scope_ref text NOT NULL CHECK (
        scope_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{1,119}$'
    ),
    status text NOT NULL DEFAULT 'running' CHECK (
        status IN (
            'running', 'succeeded', 'partial', 'failed',
            'permission_required', 'blocked'
        )
    ),
    pages integer NOT NULL DEFAULT 0 CHECK (pages >= 0),
    records bigint NOT NULL DEFAULT 0 CHECK (records >= 0),
    response_bytes bigint NOT NULL DEFAULT 0 CHECK (response_bytes >= 0),
    checkpoint_sha256 text CHECK (
        checkpoint_sha256 IS NULL
        OR checkpoint_sha256 ~ '^[0-9a-f]{64}$'
    ),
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

CREATE INDEX IF NOT EXISTS source_platform_connector_run_recent_idx
    ON source_platform.connector_run (started_at DESC);
CREATE INDEX IF NOT EXISTS source_platform_connector_run_capability_idx
    ON source_platform.connector_run (capability_id, started_at DESC);

CREATE OR REPLACE FUNCTION source_platform.guard_connector_catalog_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'source connector catalog releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.connector_count <> OLD.connector_count
           OR NEW.capability_count <> OLD.capability_count
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION 'source connector catalog binding is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'source connector catalog release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS source_platform_connector_catalog_guard
    ON source_platform.connector_catalog_release;
CREATE TRIGGER source_platform_connector_catalog_guard
    BEFORE UPDATE OR DELETE ON source_platform.connector_catalog_release
    FOR EACH ROW
    EXECUTE FUNCTION source_platform.guard_connector_catalog_release();

CREATE OR REPLACE FUNCTION source_platform.guard_connector_run()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'source connector runs cannot be deleted';
    END IF;
    IF NEW.run_id <> OLD.run_id
       OR NEW.connector_id <> OLD.connector_id
       OR NEW.connector_version <> OLD.connector_version
       OR NEW.capability_id <> OLD.capability_id
       OR NEW.dataset <> OLD.dataset
       OR NEW.scope_ref <> OLD.scope_ref
       OR NEW.started_at <> OLD.started_at
       OR NEW.external_writes <> OLD.external_writes THEN
        RAISE EXCEPTION 'source connector run binding is immutable';
    END IF;
    IF OLD.status <> 'running' THEN
        RAISE EXCEPTION 'finished source connector run is immutable';
    END IF;
    IF NEW.status = 'running' THEN
        RAISE EXCEPTION 'source connector run transition invalid';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS source_platform_connector_run_guard
    ON source_platform.connector_run;
CREATE TRIGGER source_platform_connector_run_guard
    BEFORE UPDATE OR DELETE ON source_platform.connector_run
    FOR EACH ROW
    EXECUTE FUNCTION source_platform.guard_connector_run();

COMMENT ON SCHEMA source_platform IS
    'Versioned connector capabilities and read-only collection run ledger. No direct external writes.';
COMMENT ON TABLE source_platform.connector_run IS
    'Restricted collection run metadata. Raw payloads, credentials and customer data are forbidden.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'source_platform_001_foundation',
    'Versioned connector capability catalog and read-only collection run ledger'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
