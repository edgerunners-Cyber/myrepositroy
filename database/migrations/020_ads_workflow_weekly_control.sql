BEGIN;

CREATE TABLE IF NOT EXISTS ad_workflow.weekly_report (
    weekly_report_id text PRIMARY KEY,
    weekly_report_sha256 char(64) NOT NULL UNIQUE
        CHECK (weekly_report_sha256 ~ '^[0-9a-f]{64}$'),
    schema_version integer NOT NULL CHECK (schema_version = 1),
    plan_id text NOT NULL REFERENCES ad_workflow.plan(plan_id),
    plan_sha256 char(64) NOT NULL
        CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    shop_id text NOT NULL
        CHECK (shop_id = '8647084055408379024'),
    campaign_id text NOT NULL
        CHECK (length(trim(campaign_id)) > 0 AND campaign_id <> 'ACCOUNT'),
    period_start date NOT NULL,
    period_end date NOT NULL,
    timezone text NOT NULL CHECK (timezone = 'Asia/Singapore'),
    currency char(3) NOT NULL CHECK (currency = 'USD'),
    cash_cap_minor bigint NOT NULL
        CHECK (cash_cap_minor > 0 AND cash_cap_minor <= 5000),
    coverage jsonb NOT NULL,
    official_metrics jsonb NOT NULL,
    cash_reconciliation jsonb NOT NULL,
    gaps jsonb NOT NULL DEFAULT '[]'::jsonb,
    guardrail jsonb NOT NULL,
    report jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (period_end = period_start + 6)
);

CREATE INDEX IF NOT EXISTS ads_workflow_weekly_report_period_idx
    ON ad_workflow.weekly_report
    (plan_id, campaign_id, period_end DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS ad_workflow.control_request (
    control_request_id text PRIMARY KEY,
    control_request_sha256 char(64) NOT NULL UNIQUE
        CHECK (control_request_sha256 ~ '^[0-9a-f]{64}$'),
    schema_version integer NOT NULL CHECK (schema_version = 1),
    plan_id text NOT NULL REFERENCES ad_workflow.plan(plan_id),
    plan_sha256 char(64) NOT NULL
        CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    campaign_id text NOT NULL
        CHECK (length(trim(campaign_id)) > 0 AND campaign_id <> 'ACCOUNT'),
    weekly_report_id text NOT NULL
        REFERENCES ad_workflow.weekly_report(weekly_report_id),
    weekly_report_sha256 char(64) NOT NULL
        CHECK (weekly_report_sha256 ~ '^[0-9a-f]{64}$'),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    shop_id text NOT NULL
        CHECK (shop_id = '8647084055408379024'),
    period_start date NOT NULL,
    period_end date NOT NULL,
    currency char(3) NOT NULL CHECK (currency = 'USD'),
    cash_cap_minor bigint NOT NULL
        CHECK (cash_cap_minor > 0 AND cash_cap_minor <= 5000),
    action text NOT NULL
        CHECK (action IN (
            'hold', 'prepare_stop', 'decrease_budget',
            'increase_budget', 'set_target_roas'
        )),
    parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
    rationale text NOT NULL CHECK (length(trim(rationale)) > 0),
    evidence_summary jsonb NOT NULL,
    policy_evaluation jsonb NOT NULL,
    requested_by text NOT NULL CHECK (length(trim(requested_by)) > 0),
    requested_at timestamptz NOT NULL,
    request jsonb NOT NULL,
    materialized_stop_plan_id text UNIQUE
        REFERENCES ad_workflow.plan(plan_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (period_end = period_start + 6),
    CHECK (
        (action IN ('hold', 'prepare_stop') AND parameters = '{}'::jsonb)
        OR
        action IN ('decrease_budget', 'increase_budget', 'set_target_roas')
    ),
    CHECK (
        policy_evaluation->>'approval_is_write_authorization' = 'false'
    ),
    CHECK (
        materialized_stop_plan_id IS NULL OR action = 'prepare_stop'
    )
);

CREATE INDEX IF NOT EXISTS ads_workflow_control_request_plan_idx
    ON ad_workflow.control_request
    (plan_id, campaign_id, requested_at DESC);

CREATE TABLE IF NOT EXISTS ad_workflow.control_review (
    review_id text PRIMARY KEY,
    review_sha256 char(64) NOT NULL UNIQUE
        CHECK (review_sha256 ~ '^[0-9a-f]{64}$'),
    schema_version integer NOT NULL CHECK (schema_version = 1),
    control_request_id text NOT NULL UNIQUE
        REFERENCES ad_workflow.control_request(control_request_id),
    control_request_sha256 char(64) NOT NULL
        CHECK (control_request_sha256 ~ '^[0-9a-f]{64}$'),
    action text NOT NULL
        CHECK (action IN (
            'hold', 'prepare_stop', 'decrease_budget',
            'increase_budget', 'set_target_roas'
        )),
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reviewed_by text NOT NULL CHECK (length(trim(reviewed_by)) > 0),
    reviewed_at timestamptz NOT NULL,
    note text NOT NULL CHECK (length(trim(note)) > 0),
    approval_is_write_authorization boolean NOT NULL
        CHECK (approval_is_write_authorization = false),
    review jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ads_workflow_control_review_request_idx
    ON ad_workflow.control_review
    (control_request_id, reviewed_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '020_ads_workflow_weekly_control',
    'Immutable seven-day reports, control intent requests, non-write approval reviews, and approval-gated DISABLE draft linkage'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
