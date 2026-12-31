BEGIN;

CREATE TABLE IF NOT EXISTS ad_workflow.plan_automation (
    plan_id text PRIMARY KEY
        REFERENCES ad_workflow.plan(plan_id),
    enabled boolean NOT NULL DEFAULT true,
    monitor_enabled boolean NOT NULL DEFAULT true,
    monitor_hour_sgt integer NOT NULL DEFAULT 7 CHECK (
        monitor_hour_sgt BETWEEN 0 AND 23
    ),
    review_days integer NOT NULL DEFAULT 7 CHECK (
        review_days BETWEEN 1 AND 90
    ),
    approval_note text NOT NULL DEFAULT '' CHECK (
        length(approval_note) <= 2000
    ),
    instructions jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(instructions) = 'object'
    ),
    created_by_member_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_business_date date,
    last_monitor_at timestamptz,
    next_monitor_at timestamptz,
    failure_count integer NOT NULL DEFAULT 0 CHECK (
        failure_count >= 0
    ),
    last_error_code text CHECK (
        last_error_code IS NULL
        OR last_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    CHECK (
        monitor_enabled = true
        OR next_monitor_at IS NULL
    )
);

CREATE INDEX IF NOT EXISTS ads_plan_automation_due_idx
    ON ad_workflow.plan_automation (
        enabled, monitor_enabled, next_monitor_at
    )
    WHERE enabled = true AND monitor_enabled = true;

CREATE INDEX IF NOT EXISTS ads_plan_automation_business_date_idx
    ON ad_workflow.plan_automation (last_business_date, plan_id);

COMMENT ON TABLE ad_workflow.plan_automation IS
    'Post-approval monitoring instructions for executed Ads plans. Monitoring is read-only and never auto-retries ad writes.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '067_ad_workflow_automation',
    'Ads approved-plan automation preferences, monitor schedule and failure state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
