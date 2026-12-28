BEGIN;

ALTER TABLE business_platform.result_receipt
    ALTER COLUMN execution_id DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'business_platform.result_receipt'::regclass
           AND conname = 'business_result_execution_outcome_v2_check'
    ) THEN
        ALTER TABLE business_platform.result_receipt
            DROP CONSTRAINT IF EXISTS business_result_execution_outcome_consistent;
        ALTER TABLE business_platform.result_receipt
            ADD CONSTRAINT business_result_execution_outcome_consistent CHECK (
                (outcome = 'blocked' AND execution_id IS NULL)
                OR (outcome <> 'blocked' AND execution_id IS NOT NULL)
            );
    END IF;
END;
$$;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_004_blocked_results',
    'Mapping blocks return a final result without fabricating an execution'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
