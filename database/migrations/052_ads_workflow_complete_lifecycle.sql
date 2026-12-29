BEGIN;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_operation_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_shape_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_051_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_operation_052_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_shape_052_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_planned_days_052_check;

ALTER TABLE ad_workflow.plan
    DROP CONSTRAINT IF EXISTS plan_expected_operation_status_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_plan_expected_status_052_check;

ALTER TABLE ad_workflow.plan
    ADD CONSTRAINT ads_workflow_plan_expected_status_052_check
        CHECK (expected_operation_status IN (
            'STATUS_DELIVERY_OK',
            'STATUS_DISABLE',
            'STATUS_DELETE'
        )),
    ADD CONSTRAINT ads_workflow_plan_operation_052_check
        CHECK (operation IN (
            'gmv_max_create',
            'gmv_max_stop',
            'gmv_max_enable',
            'gmv_max_delete',
            'gmv_max_update',
            'gmv_max_creative_boost_create',
            'gmv_max_creative_boost_update',
            'gmv_max_creative_boost_delete',
            'gmv_max_max_delivery_create',
            'gmv_max_max_delivery_update',
            'gmv_max_max_delivery_delete'
        )),
    ADD CONSTRAINT ads_workflow_plan_shape_052_check
        CHECK (
            (
                operation = 'gmv_max_create'
                AND target_campaign_id IS NULL
            )
            OR
            (
                operation = 'gmv_max_stop'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DISABLE'
                AND parameters = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_enable'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'expected_current_budget'
                AND (
                    parameters - ARRAY[
                        'expected_current_budget'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_delete'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELETE'
                AND parameters = '{"confirmation":"DELETE"}'::jsonb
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
            OR
            (
                operation = 'gmv_max_max_delivery_create'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'bid_type'
                AND parameters ? 'product_list'
                AND parameters ? 'budget'
                AND parameters ? 'schedule_type'
                AND parameters ? 'schedule_start_time'
                AND parameters ? 'schedule_end_time'
                AND (
                    parameters - ARRAY[
                        'bid_type',
                        'product_list',
                        'budget',
                        'schedule_type',
                        'schedule_start_time',
                        'schedule_end_time'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_max_delivery_update'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'session_id'
                AND (
                    parameters ? 'budget'
                    OR parameters ? 'schedule_type'
                    OR parameters ? 'schedule_start_time'
                    OR parameters ? 'schedule_end_time'
                )
                AND (
                    parameters - ARRAY[
                        'session_id',
                        'budget',
                        'schedule_type',
                        'schedule_start_time',
                        'schedule_end_time'
                    ]::text[]
                ) = '{}'::jsonb
            )
            OR
            (
                operation = 'gmv_max_max_delivery_delete'
                AND target_campaign_id IS NOT NULL
                AND expected_operation_status = 'STATUS_DELIVERY_OK'
                AND parameters ? 'session_id'
                AND (
                    parameters - ARRAY['session_id']::text[]
                ) = '{}'::jsonb
            )
        ),
    ADD CONSTRAINT ads_workflow_plan_planned_days_052_check
        CHECK (
            (
                operation IN (
                    'gmv_max_create',
                    'gmv_max_creative_boost_create',
                    'gmv_max_max_delivery_create'
                )
                AND planned_days > 0
            )
            OR
            (
                operation IN (
                    'gmv_max_stop',
                    'gmv_max_enable',
                    'gmv_max_delete',
                    'gmv_max_update',
                    'gmv_max_creative_boost_update',
                    'gmv_max_creative_boost_delete',
                    'gmv_max_max_delivery_update',
                    'gmv_max_max_delivery_delete'
                )
                AND planned_days = 0
            )
        );

ALTER TABLE ad_workflow.approval
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_operation_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_tool_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_shape_022_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_operation_052_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_tool_052_check,
    DROP CONSTRAINT IF EXISTS ads_workflow_approval_shape_052_check;

ALTER TABLE ad_workflow.approval
    ADD CONSTRAINT ads_workflow_approval_operation_052_check
        CHECK (operation IN (
            'gmv_max_create',
            'gmv_max_stop',
            'gmv_max_enable',
            'gmv_max_delete',
            'gmv_max_update',
            'gmv_max_creative_boost_create',
            'gmv_max_creative_boost_update',
            'gmv_max_creative_boost_delete',
            'gmv_max_max_delivery_create',
            'gmv_max_max_delivery_update',
            'gmv_max_max_delivery_delete'
        )),
    ADD CONSTRAINT ads_workflow_approval_tool_052_check
        CHECK (allowed_tool IN (
            'campaign_gmv_max_create',
            'campaign_gmv_max_status_update',
            'campaign_gmv_max_update',
            'campaign_gmv_max_session_create',
            'campaign_gmv_max_session_update',
            'campaign_gmv_max_session_delete'
        )),
    ADD CONSTRAINT ads_workflow_approval_shape_052_check
        CHECK (
            (
                operation = 'gmv_max_create'
                AND allowed_tool = 'campaign_gmv_max_create'
                AND target_campaign_id IS NULL
            )
            OR
            (
                operation IN (
                    'gmv_max_stop',
                    'gmv_max_enable',
                    'gmv_max_delete'
                )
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
                operation IN (
                    'gmv_max_creative_boost_create',
                    'gmv_max_max_delivery_create'
                )
                AND allowed_tool = 'campaign_gmv_max_session_create'
                AND target_campaign_id IS NOT NULL
            )
            OR
            (
                operation IN (
                    'gmv_max_creative_boost_update',
                    'gmv_max_max_delivery_update'
                )
                AND allowed_tool = 'campaign_gmv_max_session_update'
                AND target_campaign_id IS NOT NULL
            )
            OR
            (
                operation IN (
                    'gmv_max_creative_boost_delete',
                    'gmv_max_max_delivery_delete'
                )
                AND allowed_tool = 'campaign_gmv_max_session_delete'
                AND target_campaign_id IS NOT NULL
            )
        );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '052_ads_workflow_complete_lifecycle',
    'Enable approval-gated Campaign enable/delete and Max Delivery session lifecycle'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
