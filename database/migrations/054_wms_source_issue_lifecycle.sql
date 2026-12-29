BEGIN;

ALTER TABLE wms.source_issue
    ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_seen_run_id uuid
        REFERENCES wms.sync_run(run_id);

UPDATE wms.source_issue
   SET last_seen_at = COALESCE(resolved_at, detected_at)
 WHERE last_seen_at IS NULL;

ALTER TABLE wms.source_issue
    ALTER COLUMN last_seen_at SET DEFAULT now(),
    ALTER COLUMN last_seen_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS wms_source_issue_dataset_seen_idx
    ON wms.source_issue
    (source_account_id, dataset, status, last_seen_run_id);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '054_wms_source_issue_lifecycle',
    'Track WMS source issue observations per run and resolve recovered issues'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
