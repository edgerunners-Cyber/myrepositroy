BEGIN;

CREATE TABLE IF NOT EXISTS ops.control_plane_worker_run (
    run_id uuid PRIMARY KEY,
    started_at timestamptz NOT NULL,
    finished_at timestamptz,
    status text NOT NULL CHECK (
        status IN ('running', 'succeeded', 'degraded', 'failed')
    ),
    stage_ms jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(stage_ms) = 'object'
    ),
    stage_failures jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        jsonb_typeof(stage_failures) = 'array'
    )
);

CREATE INDEX IF NOT EXISTS control_plane_worker_run_recent_idx
    ON ops.control_plane_worker_run (started_at DESC);

COMMENT ON TABLE ops.control_plane_worker_run IS
    'Bounded metadata for control-plane worker runs; never stores payloads or credentials.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '041_control_plane_worker_runs',
    'Persist control-plane worker stage history and degraded-run signal'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
