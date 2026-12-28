BEGIN;

-- Ads account ownership is not proven for any Shop. Keep collection state
-- scoped to the official advertiser instead of borrowing shop_id.
CREATE TABLE IF NOT EXISTS ads.incremental_collection_state (
    scope_key text PRIMARY KEY,
    advertiser_id text NOT NULL,
    tool_name text NOT NULL,
    scope jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_attempt_at timestamptz,
    last_success_at timestamptz,
    last_reconcile_success_at timestamptz,
    last_success_business_date date,
    last_window_start date,
    last_window_end date,
    last_run_id uuid REFERENCES meta.ingestion_run(run_id),
    consecutive_failures integer NOT NULL DEFAULT 0
        CHECK (consecutive_failures >= 0),
    last_error text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ads_incremental_state_tool_idx
    ON ads.incremental_collection_state (tool_name, last_success_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '016_ads_official_incremental',
    'Advertiser-scoped official Ads incremental windows, reconciliation and failure state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
