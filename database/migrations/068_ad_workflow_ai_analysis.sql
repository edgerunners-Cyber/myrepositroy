BEGIN;

CREATE TABLE IF NOT EXISTS ad_workflow.ai_analysis (
    analysis_id uuid PRIMARY KEY,
    plan_id text NOT NULL
        REFERENCES ad_workflow.plan(plan_id),
    campaign_id text,
    business_date date NOT NULL,
    model text NOT NULL CHECK (
        length(trim(model)) BETWEEN 1 AND 120
    ),
    status text NOT NULL CHECK (
        status IN ('succeeded', 'failed')
    ),
    input_sha256 char(64) CHECK (
        input_sha256 IS NULL OR input_sha256 ~ '^[0-9a-f]{64}$'
    ),
    prompt_sha256 char(64) CHECK (
        prompt_sha256 IS NULL OR prompt_sha256 ~ '^[0-9a-f]{64}$'
    ),
    output_sha256 char(64) CHECK (
        output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'
    ),
    decision text CHECK (
        decision IS NULL OR decision IN (
            'observe', 'hold', 'increase_budget', 'decrease_budget',
            'set_target_roas', 'stop_campaign', 'refresh_creative',
            'check_tracking'
        )
    ),
    confidence double precision CHECK (
        confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
    ),
    summary text CHECK (
        summary IS NULL OR length(summary) <= 2000
    ),
    analysis jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(analysis) = 'object'
    ),
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (status = 'succeeded'
            AND input_sha256 IS NOT NULL
            AND prompt_sha256 IS NOT NULL
            AND output_sha256 IS NOT NULL
            AND decision IS NOT NULL
            AND confidence IS NOT NULL
            AND summary IS NOT NULL
            AND error_code IS NULL)
        OR
        (status = 'failed'
            AND error_code IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS ads_ai_analysis_plan_date_idx
    ON ad_workflow.ai_analysis (plan_id, business_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS ads_ai_analysis_created_idx
    ON ad_workflow.ai_analysis (created_at DESC, analysis_id);

ALTER TABLE ad_workflow.plan_automation
    ADD COLUMN IF NOT EXISTS ai_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS last_ai_business_date date,
    ADD COLUMN IF NOT EXISTS last_ai_at timestamptz,
    ADD COLUMN IF NOT EXISTS ai_failure_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS next_ai_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_ai_decision text,
    ADD COLUMN IF NOT EXISTS last_ai_summary text,
    ADD COLUMN IF NOT EXISTS last_ai_error_code text;

ALTER TABLE ad_workflow.plan_automation
    DROP CONSTRAINT IF EXISTS ads_plan_automation_ai_failure_count_check;
ALTER TABLE ad_workflow.plan_automation
    ADD CONSTRAINT ads_plan_automation_ai_failure_count_check
    CHECK (ai_failure_count >= 0);

ALTER TABLE ad_workflow.plan_automation
    DROP CONSTRAINT IF EXISTS ads_plan_automation_last_ai_decision_check;
ALTER TABLE ad_workflow.plan_automation
    ADD CONSTRAINT ads_plan_automation_last_ai_decision_check
    CHECK (
        last_ai_decision IS NULL OR last_ai_decision IN (
            'observe', 'hold', 'increase_budget', 'decrease_budget',
            'set_target_roas', 'stop_campaign', 'refresh_creative',
            'check_tracking'
        )
    );

ALTER TABLE ad_workflow.plan_automation
    DROP CONSTRAINT IF EXISTS ads_plan_automation_last_ai_summary_check;
ALTER TABLE ad_workflow.plan_automation
    ADD CONSTRAINT ads_plan_automation_last_ai_summary_check
    CHECK (last_ai_summary IS NULL OR length(last_ai_summary) <= 2000);

ALTER TABLE ad_workflow.plan_automation
    DROP CONSTRAINT IF EXISTS ads_plan_automation_last_ai_error_check;
ALTER TABLE ad_workflow.plan_automation
    ADD CONSTRAINT ads_plan_automation_last_ai_error_check
    CHECK (
        last_ai_error_code IS NULL
        OR last_ai_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    );

CREATE INDEX IF NOT EXISTS ads_plan_automation_ai_due_idx
    ON ad_workflow.plan_automation (
        enabled, monitor_enabled, ai_enabled, next_ai_at
    )
    WHERE enabled = true AND monitor_enabled = true AND ai_enabled = true;

COMMENT ON TABLE ad_workflow.ai_analysis IS
    'Auditable AI Ads analysis decisions. The model never executes external writes and actionable recommendations become new draft plans for human approval.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '068_ad_workflow_ai_analysis',
    'AI Ads performance analysis history, automation AI state and follow-up approval planning'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
