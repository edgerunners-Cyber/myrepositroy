BEGIN;

ALTER TABLE ad_workflow.execution
    ADD COLUMN IF NOT EXISTS external_session_id text;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_operation_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_shape_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_operation_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_shape_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_022_check;

ALTER TABLE ad_workflow.plan
    ADD CONSTRAINT ads_workflow_plan_operation_022_check
        CHECK (operation IN (
            'gmv_max_create',
            'gmv_max_stop',
            'gmv_max_update',
            'gmv_max_creative_boost_create',
            'gmv_max_creative_boost_update',
            'gmv_max_creative_boost_delete'
        )),
    ADD CONSTRAINT ads_workflow_plan_shape_022_check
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
                AND (parameters ? 'budget' OR parameters ? 'roas_bid')
                AND (
                    parameters - ARRAY[
                        'budget',
                        'roas_bid',
                        'expected_current_budget'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_creative_boost_create'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'bid_type'
                AND parameters ? 'product_list'
                AND parameters ? 'item_id'
                AND parameters ? 'budget'
                AND parameters ? 'schedule_type'
                AND (
                    parameters - ARRAY[
                        'bid_type',
                        'product_list',
                        'item_id',
                        'budget',
                        'schedule_type',
                        'schedule_end_time'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_creative_boost_update'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'session_id'
                AND (
                    parameters ? 'budget'
                    OR parameters ? 'schedule_type'
                )
                AND (
                    parameters - ARRAY[
                        'session_id',
                        'budget',
                        'schedule_type',
                        'schedule_end_time'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_creative_boost_delete'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'session_id'
                AND (
                    parameters - ARRAY['session_id']::text[]
                ) = '{}'::jsonb
            )
        ),
    ADD CONSTRAINT ads_workflow_plan_planned_days_022_check
        CHECK (
            (operation = 'gmv_max_create' AND planned_days > 0)
            OR
            (
                operation IN (
                    'gmv_max_stop',
                    'gmv_max_update',
                    'gmv_max_creative_boost_create',
                    'gmv_max_creative_boost_update',
                    'gmv_max_creative_boost_delete'
                )
                AND planned_days = 0
            )
        );

ALTER TABLE ad_workflow.approval
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_operation_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_tool_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_shape_021_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_operation_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_tool_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_shape_022_check;

ALTER TABLE ad_workflow.approval
    ADD CONSTRAINT ads_workflow_approval_operation_022_check
        CHECK (operation IN (
            'gmv_max_create',
            'gmv_max_stop',
            'gmv_max_update',
            'gmv_max_creative_boost_create',
            'gmv_max_creative_boost_update',
            'gmv_max_creative_boost_delete'
        )),
    ADD CONSTRAINT ads_workflow_approval_tool_022_check
        CHECK (allowed_tool IN (
            'campaign_gmv_max_create',
            'campaign_gmv_max_status_update',
            'campaign_gmv_max_update',
            'campaign_gmv_max_session_create',
            'campaign_gmv_max_session_update',
            'campaign_gmv_max_session_delete'
        )),
    ADD CONSTRAINT ads_workflow_approval_shape_022_check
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
            OR
            (
                operation = 'gmv_max_creative_boost_create'
                AND allowed_tool = 'campaign_gmv_max_session_create'
                AND target_campaign_id IS NOT NULL
            )
            OR
            (
                operation = 'gmv_max_creative_boost_update'
                AND allowed_tool = 'campaign_gmv_max_session_update'
                AND target_campaign_id IS NOT NULL
            )
            OR
            (
                operation = 'gmv_max_creative_boost_delete'
                AND allowed_tool = 'campaign_gmv_max_session_delete'
                AND target_campaign_id IS NOT NULL
            )
        );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '022_ads_workflow_creative_boost',
    'Allow approval-gated Creative Boost session create, update, and delete with independent budget evidence and USD 50 cap'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
