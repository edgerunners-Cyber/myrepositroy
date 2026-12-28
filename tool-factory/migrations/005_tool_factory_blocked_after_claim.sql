BEGIN;

ALTER TABLE tool_factory.execution_ledger
    DROP CONSTRAINT IF EXISTS execution_ledger_outcome_check;
ALTER TABLE tool_factory.execution_ledger
    DROP CONSTRAINT IF EXISTS execution_ledger_outcome_v2_check;
ALTER TABLE tool_factory.execution_ledger
    ADD CONSTRAINT execution_ledger_outcome_v2_check CHECK (
        outcome IN (
            'dispatching',
            'succeeded',
            'rejected',
            'outcome_unknown',
            'failed_readback',
            'blocked'
        )
    );

ALTER TABLE tool_factory.result_outbox
    DROP CONSTRAINT IF EXISTS tool_result_execution_outcome_consistent;
ALTER TABLE tool_factory.result_outbox
    DROP CONSTRAINT IF EXISTS tool_result_execution_outcome_v2_check;
ALTER TABLE tool_factory.result_outbox
    ADD CONSTRAINT tool_result_execution_outcome_v2_check CHECK (
        outcome = 'blocked'
        OR (outcome <> 'blocked' AND execution_id IS NOT NULL)
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_005_blocked_after_claim',
    'Allow local mapping blocks after claim without fabricating an external write'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
