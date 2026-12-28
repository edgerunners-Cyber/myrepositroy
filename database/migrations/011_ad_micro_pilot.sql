BEGIN;

-- Advertising technical pilot storage. These tables store explicit canonical
-- inputs, source hashes, and minor-unit facts. They do not infer true profit,
-- break-even ROAS, or paid incrementality.
CREATE SCHEMA IF NOT EXISTS ad;

CREATE TABLE IF NOT EXISTS ad.parameter_card_version (
    card_sha256 text PRIMARY KEY,
    experiment_id text NOT NULL,
    schema_version text NOT NULL,
    card jsonb NOT NULL,
    bound_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT parameter_card_sha256_format
        CHECK (card_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS ad.approval_record (
    approval_sha256 text PRIMARY KEY,
    experiment_id text NOT NULL,
    card_sha256 text NOT NULL
        REFERENCES ad.parameter_card_version(card_sha256),
    status text NOT NULL,
    approved_by text,
    approved_at timestamptz,
    record jsonb NOT NULL,
    bound_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT approval_sha256_format
        CHECK (approval_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT approval_status_allowed
        CHECK (
            status IN (
                'pending',
                'approved_to_create_paused',
                'approved_to_launch',
                'rejected'
            )
        )
);

-- The migration runner replays files. Keep the status set aligned when an
-- earlier run already created the original constraint.
ALTER TABLE ad.approval_record
    DROP CONSTRAINT IF EXISTS approval_status_allowed;
ALTER TABLE ad.approval_record
    ADD CONSTRAINT approval_status_allowed
    CHECK (
        status IN (
            'pending',
            'approved_to_create_paused',
            'approved_to_launch',
            'rejected'
        )
    );

CREATE TABLE IF NOT EXISTS ad.report_import_batch (
    batch_id bigserial PRIMARY KEY,
    experiment_id text NOT NULL,
    card_sha256 text NOT NULL
        REFERENCES ad.parameter_card_version(card_sha256),
    approval_sha256 text NOT NULL
        REFERENCES ad.approval_record(approval_sha256),
    report_purpose text NOT NULL
        CHECK (report_purpose = 'campaign_performance'),
    evidence_class text NOT NULL
        CHECK (
            evidence_class IN (
                'official_ads_manager_export',
                'official_read_only_api'
            )
        ),
    acquisition_method text NOT NULL
        CHECK (
            acquisition_method IN (
                'official_daily_export',
                'official_read_only_api'
            )
        ),
    canonical_report_sha256 text NOT NULL UNIQUE,
    source_artifact_relative_path text NOT NULL,
    source_artifact_sha256 text NOT NULL,
    source_artifact_size_bytes bigint NOT NULL
        CHECK (source_artifact_size_bytes > 0),
    source_exported_at timestamptz NOT NULL,
    acquired_at timestamptz NOT NULL,
    ad_account_id text NOT NULL,
    currency text NOT NULL CHECK (currency = 'SGD'),
    account_timezone text NOT NULL,
    validator_version text NOT NULL,
    validation_json jsonb NOT NULL,
    measurement_complete boolean NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT canonical_report_sha256_format
        CHECK (canonical_report_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT source_artifact_sha256_format
        CHECK (source_artifact_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS ad.daily_fact (
    batch_id bigint NOT NULL
        REFERENCES ad.report_import_batch(batch_id)
        ON DELETE RESTRICT,
    record_key text NOT NULL,
    experiment_id text NOT NULL,
    business_date date NOT NULL,
    shop_id text NOT NULL,
    sku_id text NOT NULL,
    seller_sku text NOT NULL,
    campaign_id text NOT NULL,
    campaign_status text NOT NULL,
    ad_group_id text NOT NULL,
    ad_id text NOT NULL,
    objective text NOT NULL,
    optimization_event text NOT NULL,
    attribution_window text NOT NULL,
    product_anchor_id text NOT NULL,
    creative_id text NOT NULL,
    source_row_locator text NOT NULL,
    reported_spend_minor bigint
        CHECK (reported_spend_minor >= 0),
    cash_spend_minor bigint
        CHECK (cash_spend_minor >= 0),
    grant_applied_minor bigint
        CHECK (grant_applied_minor >= 0),
    coupon_applied_minor bigint
        CHECK (coupon_applied_minor >= 0),
    subsidy_applied_minor bigint
        CHECK (subsidy_applied_minor >= 0),
    impressions bigint
        CHECK (impressions >= 0),
    clicks bigint
        CHECK (clicks >= 0),
    conversions bigint
        CHECK (conversions >= 0),
    attributed_orders bigint
        CHECK (attributed_orders >= 0),
    attributed_gmv_minor bigint
        CHECK (attributed_gmv_minor >= 0),
    daily_budget_minor bigint
        CHECK (daily_budget_minor >= 0),
    total_budget_minor bigint
        CHECK (total_budget_minor >= 0),
    PRIMARY KEY (batch_id, record_key)
);

CREATE INDEX IF NOT EXISTS daily_fact_experiment_date_idx
    ON ad.daily_fact (experiment_id, business_date);

-- Raw imports are append-only. A later official export may revise the same
-- logical row. Latest selection is deterministic and never sums multiple
-- batches for the same experiment and stable record_key.
CREATE OR REPLACE VIEW ad.daily_fact_latest AS
SELECT
    batch_id,
    record_key,
    experiment_id,
    business_date,
    shop_id,
    sku_id,
    seller_sku,
    campaign_id,
    campaign_status,
    ad_group_id,
    ad_id,
    objective,
    optimization_event,
    attribution_window,
    product_anchor_id,
    creative_id,
    source_row_locator,
    reported_spend_minor,
    cash_spend_minor,
    grant_applied_minor,
    coupon_applied_minor,
    subsidy_applied_minor,
    impressions,
    clicks,
    conversions,
    attributed_orders,
    attributed_gmv_minor,
    daily_budget_minor,
    total_budget_minor,
    source_exported_at,
    acquired_at,
    canonical_report_sha256
FROM (
    SELECT
        fact.*,
        batch.source_exported_at,
        batch.acquired_at,
        batch.canonical_report_sha256,
        row_number() OVER (
            PARTITION BY fact.experiment_id, fact.record_key
            ORDER BY
                batch.source_exported_at DESC,
                batch.acquired_at DESC,
                fact.batch_id DESC
        ) AS version_rank
    FROM ad.daily_fact AS fact
    JOIN ad.report_import_batch AS batch
      ON batch.batch_id = fact.batch_id
    WHERE batch.measurement_complete = true
) AS ranked
WHERE version_rank = 1;

CREATE TABLE IF NOT EXISTS ad.change_log (
    change_id bigserial PRIMARY KEY,
    experiment_id text NOT NULL,
    recorded_at timestamptz NOT NULL,
    change_group text NOT NULL,
    field_path text NOT NULL,
    before_value jsonb,
    after_value jsonb,
    operator text,
    reason text NOT NULL,
    evidence_relative_path text,
    evidence_sha256 text,
    CONSTRAINT change_log_sha256_format
        CHECK (
            evidence_sha256 IS NULL
            OR evidence_sha256 ~ '^[0-9a-f]{64}$'
        )
);

CREATE INDEX IF NOT EXISTS change_log_experiment_time_idx
    ON ad.change_log (experiment_id, recorded_at);

COMMIT;
