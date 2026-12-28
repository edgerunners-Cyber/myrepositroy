BEGIN;

CREATE TABLE IF NOT EXISTS wms.maintenance_run (
    maintenance_run_id uuid PRIMARY KEY,
    trigger_source text NOT NULL DEFAULT 'manual',
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    collection_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    reconciliation_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    health_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_summary text,
    CHECK (completed_at IS NULL OR completed_at >= started_at)
);

CREATE INDEX IF NOT EXISTS wms_maintenance_run_started_idx
    ON wms.maintenance_run (started_at DESC);

CREATE INDEX IF NOT EXISTS wms_maintenance_run_status_idx
    ON wms.maintenance_run (status, started_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '035_wms_automated_maintenance',
    'Track scheduled read-only WMS collection, reconciliation and health maintenance'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
