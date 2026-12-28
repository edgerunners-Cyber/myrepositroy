BEGIN;

ALTER TABLE business_platform.result_receipt
    DROP CONSTRAINT IF EXISTS business_result_execution_outcome_consistent;
ALTER TABLE business_platform.result_receipt
    DROP CONSTRAINT IF EXISTS business_result_execution_outcome_v2_check;
ALTER TABLE business_platform.result_receipt
    ADD CONSTRAINT business_result_execution_outcome_v2_check CHECK (
        outcome = 'blocked'
        OR (outcome <> 'blocked' AND execution_id IS NOT NULL)
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_006_blocked_execution_results',
    'Allow blocked mapping receipts to reference their local claim without an external write'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
