BEGIN;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS plan_operation_check,
    DROP CONSTRAINT IF EXISTS plan_check,
    DROP CONSTRAINT IF EXISTS plan_check1,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_operation_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_shape_021_check;

ALTER TABLE ad_workflow.plan
    ADD CONSTRAINT ads_workflow_plan_operation_021_check
        CHECK (operation IN ('gmv_max_create', 'gmv_max_stop', 'gmv_max_update')),
    ADD CONSTRAINT ads_workflow_plan_shape_021_check
        CHECK (
            (operation = 'gmv_max_create' AND target_campaign_id IS NULL)
            OR
            (
                operation = 'gmv_max_stop'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DISABLE'
            )
            OR
            (
                operation = 'gmv_max_update'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND (
                    parameters ? 'budget'
                    OR parameters ? 'roas_bid'
                )
                AND (
                    parameters - ARRAY[
                        'budget',
                        'roas_bid',
                        'expected_current_budget'
                    ]::text[]
                ) = '{}'::jsonb
            )
        ),
    ADD CONSTRAINT ads_workflow_plan_planned_days_021_check
        CHECK (
            (operation = 'gmv_max_create' AND planned_days > 0)
            OR
            (
                operation IN ('gmv_max_stop', 'gmv_max_update')
                AND planned_days = 0
            )
        );

ALTER TABLE ad_workflow.approval
    DROP CONSTRAINT IF EXISTS approval_operation_check,
    DROP CONSTRAINT IF EXISTS approval_allowed_tool_check,
    DROP CONSTRAINT IF EXISTS approval_check1,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_operation_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_tool_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_shape_021_check;

ALTER TABLE ad_workflow.approval
    ADD CONSTRAINT ads_workflow_approval_operation_021_check
        CHECK (operation IN ('gmv_max_create', 'gmv_max_stop', 'gmv_max_update')),
    ADD CONSTRAINT ads_workflow_approval_tool_021_check
        CHECK (allowed_tool IN (
            'campaign_gmv_max_create',
            'campaign_gmv_max_status_update',
            'campaign_gmv_max_update'
        )),
    ADD CONSTRAINT ads_workflow_approval_shape_021_check
        CHECK (
            (
                operation = 'gmv_max_create'
                AND allowed_tool = 'campaign_gmv_max_create'
                AND target_campaign_id IS NULL
            )
            OR
            (
                operation = 'gmv_max_stop'
                AND allowed_tool = 'campaign_gmv_max_status_update'
                AND target_campaign_id IS NOT NULL
            )
            OR
            (
                operation = 'gmv_max_update'
                AND allowed_tool = 'campaign_gmv_max_update'
                AND target_campaign_id IS NOT NULL
            )
        );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '021_ads_workflow_update_control',
    'Allow approval-gated exact GMV Max budget and target ROAS updates while preserving USD 50 and single-dispatch controls'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
