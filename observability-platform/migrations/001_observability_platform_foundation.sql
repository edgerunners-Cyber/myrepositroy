BEGIN;

CREATE SCHEMA IF NOT EXISTS observability_platform;

CREATE TABLE IF NOT EXISTS
    observability_platform.metric_catalog_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (
        catalog_sha256 ~ '^[0-9a-f]{64}$'
    ),
    metric_count integer NOT NULL CHECK (
        metric_count BETWEEN 1 AND 200
    ),
    read_only_metric_count integer NOT NULL CHECK (
        read_only_metric_count = metric_count
    ),
    external_write_metric_count integer NOT NULL DEFAULT 0 CHECK (
        external_write_metric_count = 0
    ),
    catalog jsonb NOT NULL CHECK (
        jsonb_typeof(catalog) = 'object'
        AND octet_length(catalog::text) BETWEEN 2 AND 65536
    ),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS
    observability_metric_catalog_active_idx
    ON observability_platform.metric_catalog_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS observability_platform.health_snapshot (
    snapshot_id uuid PRIMARY KEY,
    catalog_version text NOT NULL CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ) REFERENCES
        observability_platform.metric_catalog_release(catalog_version),
    catalog_sha256 text NOT NULL CHECK (
        catalog_sha256 ~ '^[0-9a-f]{64}$'
    ),
    captured_at timestamptz NOT NULL,
    source_watermark timestamptz,
    latest_observed_at timestamptz,
    metrics jsonb NOT NULL CHECK (
        jsonb_typeof(metrics) = 'object'
        AND octet_length(metrics::text) BETWEEN 2 AND 65536
    ),
    metrics_canonical text NOT NULL CHECK (
        octet_length(metrics_canonical) BETWEEN 2 AND 65536
        AND metrics_canonical::jsonb = metrics
    ),
    metrics_sha256 text NOT NULL CHECK (
        metrics_sha256 ~ '^[0-9a-f]{64}$'
    ),
    overall_status text NOT NULL CHECK (
        overall_status IN ('healthy', 'degraded', 'critical')
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (
        external_writes = 0
    )
);

CREATE INDEX IF NOT EXISTS observability_health_snapshot_recent_idx
    ON observability_platform.health_snapshot (
        captured_at DESC,
        snapshot_id DESC
    );

CREATE OR REPLACE FUNCTION
    observability_platform.guard_metric_catalog_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'observability metric catalog releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.metric_count <> OLD.metric_count
           OR NEW.read_only_metric_count <> OLD.read_only_metric_count
           OR NEW.external_write_metric_count
              <> OLD.external_write_metric_count
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION
                'observability metric catalog release is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION
        'observability metric catalog release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS observability_metric_catalog_guard
    ON observability_platform.metric_catalog_release;
CREATE TRIGGER observability_metric_catalog_guard
    BEFORE UPDATE OR DELETE
    ON observability_platform.metric_catalog_release
    FOR EACH ROW
    EXECUTE FUNCTION
        observability_platform.guard_metric_catalog_release();

CREATE OR REPLACE FUNCTION observability_platform.guard_snapshot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    active_metric_count integer;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT release.metric_count
          INTO active_metric_count
          FROM observability_platform.metric_catalog_release release
         WHERE release.active = true
           AND release.catalog_version = NEW.catalog_version
           AND release.catalog_sha256 = NEW.catalog_sha256;
        IF active_metric_count IS NULL THEN
            RAISE EXCEPTION
                'observability snapshot requires active catalog binding';
        END IF;
        IF NEW.external_writes <> 0 THEN
            RAISE EXCEPTION
                'observability snapshot external writes must be zero';
        END IF;
        IF jsonb_typeof(NEW.metrics -> 'metrics')
              IS DISTINCT FROM 'array'
           OR jsonb_array_length(NEW.metrics -> 'metrics')
              IS DISTINCT FROM active_metric_count THEN
            RAISE EXCEPTION
                'observability snapshot metric count does not match catalog';
        END IF;
        IF NEW.metrics_sha256 <> pg_catalog.encode(
            pg_catalog.sha256(
                pg_catalog.convert_to(
                    NEW.metrics_canonical,
                    'UTF8'
                )
            ),
            'hex'
        ) THEN
            RAISE EXCEPTION
                'observability snapshot metrics digest mismatch';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'observability health snapshots cannot be deleted';
    END IF;
    RAISE EXCEPTION
        'observability health snapshots are append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS observability_snapshot_guard
    ON observability_platform.health_snapshot;
CREATE TRIGGER observability_snapshot_guard
    BEFORE INSERT OR UPDATE OR DELETE
    ON observability_platform.health_snapshot
    FOR EACH ROW
    EXECUTE FUNCTION observability_platform.guard_snapshot();

COMMENT ON SCHEMA observability_platform IS
    'Read-only SG single-shop observability projections, immutable catalog releases and append-only health snapshots.';
COMMENT ON TABLE observability_platform.health_snapshot IS
    'Normalized read-only health projection. No approval, dispatch, command, notification or external write authority.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'observability_platform_001_foundation',
    'Read-only observability metric catalog and append-only health snapshots'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
