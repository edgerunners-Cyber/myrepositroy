BEGIN;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_051_check;

ALTER TABLE ad_workflow.plan
    ADD CONSTRAINT ads_workflow_plan_planned_days_051_check
        CHECK (
            (
                operation IN (
                    'gmv_max_create',
                    'gmv_max_creative_boost_create'
                )
                AND planned_days > 0
            )
            OR
            (
                operation IN (
                    'gmv_max_stop',
                    'gmv_max_update',
                    'gmv_max_creative_boost_update',
                    'gmv_max_creative_boost_delete'
                )
                AND planned_days = 0
            )
        );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '051_ads_workflow_creative_boost_planned_days',
    'Align Creative Boost create plans with explicit planned-day cash exposure'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
