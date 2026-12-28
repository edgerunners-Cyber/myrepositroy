BEGIN;

CREATE TABLE IF NOT EXISTS ad_workflow.cash_evidence (
    evidence_id text PRIMARY KEY,
    evidence_sha256 char(64) NOT NULL UNIQUE
        CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    schema_version integer NOT NULL CHECK (schema_version = 1),
    source_kind text NOT NULL
        CHECK (source_kind IN ('tiktok_ads_billing_export', 'finance_statement')),
    source_reference text NOT NULL CHECK (length(trim(source_reference)) > 0),
    source_file_sha256 char(64) NOT NULL
        CHECK (source_file_sha256 ~ '^[0-9a-f]{64}$'),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    campaign_id text NOT NULL CHECK (length(trim(campaign_id)) > 0),
    business_date date NOT NULL,
    currency char(3) NOT NULL CHECK (currency = 'USD'),
    net_spend_minor bigint NOT NULL CHECK (net_spend_minor >= 0),
    verified_by text NOT NULL CHECK (length(trim(verified_by)) > 0),
    verified_at timestamptz NOT NULL,
    normalized_payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ads_workflow_cash_evidence_day_idx
    ON ad_workflow.cash_evidence
    (advertiser_id, campaign_id, business_date, verified_at DESC);

CREATE TABLE IF NOT EXISTS ad_workflow.daily_report (
    report_id text PRIMARY KEY,
    report_sha256 char(64) NOT NULL
        CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
    schema_version integer NOT NULL CHECK (schema_version = 1),
    plan_id text NOT NULL REFERENCES ad_workflow.plan(plan_id),
    campaign_id text NOT NULL CHECK (length(trim(campaign_id)) > 0),
    business_date date NOT NULL,
    decision text NOT NULL
        CHECK (decision IN (
            'continue_monitoring', 'reconcile_required', 'stop_required'
        )),
    observed_cash_spend_minor bigint
        CHECK (observed_cash_spend_minor IS NULL OR observed_cash_spend_minor >= 0),
    report jsonb NOT NULL,
    stop_plan_id text REFERENCES ad_workflow.plan(plan_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        decision <> 'stop_required'
        OR observed_cash_spend_minor IS NOT NULL
    )
);

CREATE INDEX IF NOT EXISTS ads_workflow_daily_report_date_idx
    ON ad_workflow.daily_report
    (plan_id, campaign_id, business_date DESC, created_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '019_ads_workflow_reporting',
    'Verified USD cash evidence, immutable daily reports, and approval-gated stop plan preparation'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
