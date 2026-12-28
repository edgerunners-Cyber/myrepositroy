BEGIN;

ALTER TABLE tool_factory.result_outbox
    ALTER COLUMN execution_id DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'tool_factory.result_outbox'::regclass
           AND conname = 'tool_result_execution_outcome_v2_check'
    ) THEN
        ALTER TABLE tool_factory.result_outbox
            DROP CONSTRAINT IF EXISTS tool_result_execution_outcome_consistent;
        ALTER TABLE tool_factory.result_outbox
            ADD CONSTRAINT tool_result_execution_outcome_consistent CHECK (
                (outcome = 'blocked' AND execution_id IS NULL)
                OR (outcome <> 'blocked' AND execution_id IS NOT NULL)
            );
    END IF;
END;
$$;

INSERT INTO tool_factory.result_outbox (
    result_id, execution_id, dispatch_id, outcome
)
SELECT gen_random_uuid(), NULL, i.dispatch_id, 'blocked'
  FROM tool_factory.execution_job j
  JOIN tool_factory.dispatch_inbox i ON i.inbox_id = j.inbox_id
 WHERE j.status = 'blocked_mapping'
ON CONFLICT (dispatch_id) DO NOTHING;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_004_blocked_results',
    'Mapping blocks return one final result without an execution ledger row'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
