BEGIN;

ALTER TABLE ops.maintenance_run
    DROP CONSTRAINT IF EXISTS maintenance_run_status_check;

ALTER TABLE ops.maintenance_run
    ADD CONSTRAINT maintenance_run_status_check
    CHECK (status IN ('running', 'succeeded', 'failed', 'skipped'));

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '046_maintenance_lock_skipped_status',
    'Allow A1 maintenance runs skipped due to advisory lock contention'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
