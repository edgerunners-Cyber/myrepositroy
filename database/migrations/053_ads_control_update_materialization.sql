BEGIN;

ALTER TABLE ad_workflow.control_request
    DROP CONSTRAINT IF EXISTS control_request_check2,
    DROP CONSTRAINT IF EXISTS ads_control_request_materialization_053_check;

ALTER TABLE ad_workflow.control_request
    ADD CONSTRAINT ads_control_request_materialization_053_check
        CHECK (
            materialized_stop_plan_id IS NULL
            OR action IN (
                'prepare_stop',
                'decrease_budget',
                'increase_budget',
                'set_target_roas'
            )
        );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '053_ads_control_update_materialization',
    'Allow approved budget and ROAS control requests to materialize exact update drafts'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
