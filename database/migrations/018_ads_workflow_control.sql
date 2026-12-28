BEGIN;

CREATE SCHEMA IF NOT EXISTS ad_workflow;

CREATE TABLE IF NOT EXISTS ad_workflow.plan (
    plan_id text PRIMARY KEY,
    schema_version integer NOT NULL CHECK (schema_version = 1),
    plan_sha256 char(64) NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    operation text NOT NULL
        CHECK (operation IN ('gmv_max_create', 'gmv_max_stop')),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    shop_id text NOT NULL
        CHECK (shop_id = '8647084055408379024'),
    store_id text NOT NULL
        CHECK (store_id = '8647084055408379024'),
    store_authorized_bc_id text NOT NULL
        CHECK (store_authorized_bc_id = '7296330014092607489'),
    currency char(3) NOT NULL CHECK (currency = 'USD'),
    cash_cap_minor bigint NOT NULL
        CHECK (cash_cap_minor > 0 AND cash_cap_minor <= 5000),
    request_id text NOT NULL UNIQUE
        CHECK (request_id ~ '^[1-9][0-9]{0,18}$'),
    planned_days integer NOT NULL CHECK (planned_days >= 0),
    expected_operation_status text NOT NULL
        CHECK (expected_operation_status IN ('STATUS_DELIVERY_OK', 'STATUS_DISABLE')),
    target_campaign_id text,
    parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
    state text NOT NULL DEFAULT 'draft'
        CHECK (state IN (
            'draft', 'approved', 'dispatching', 'dispatched',
            'readback_pending', 'verified', 'unknown', 'failed', 'stopped'
        )),
    created_by text NOT NULL CHECK (length(trim(created_by)) > 0),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (planned_days > 0 OR operation = 'gmv_max_stop'),
    CHECK (
        (operation = 'gmv_max_create' AND target_campaign_id IS NULL)
        OR
        (
            operation = 'gmv_max_stop'
            AND target_campaign_id IS NOT NULL
            AND expected_operation_status = 'STATUS_DISABLE'
        )
    )
);

CREATE TABLE IF NOT EXISTS ad_workflow.approval (
    approval_id text PRIMARY KEY,
    schema_version integer NOT NULL CHECK (schema_version = 1),
    approval_record_sha256 char(64) NOT NULL UNIQUE
        CHECK (approval_record_sha256 ~ '^[0-9a-f]{64}$'),
    plan_id text NOT NULL REFERENCES ad_workflow.plan(plan_id),
    plan_sha256 char(64) NOT NULL CHECK (plan_sha256 ~ '^[0-9a-f]{64}$'),
    operation text NOT NULL
        CHECK (operation IN ('gmv_max_create', 'gmv_max_stop')),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    shop_id text NOT NULL
        CHECK (shop_id = '8647084055408379024'),
    store_id text NOT NULL
        CHECK (store_id = '8647084055408379024'),
    store_authorized_bc_id text NOT NULL
        CHECK (store_authorized_bc_id = '7296330014092607489'),
    target_campaign_id text,
    approved_currency char(3) NOT NULL CHECK (approved_currency = 'USD'),
    approved_cap_minor bigint NOT NULL
        CHECK (approved_cap_minor > 0 AND approved_cap_minor <= 5000),
    allowed_tool text NOT NULL
        CHECK (allowed_tool IN (
            'campaign_gmv_max_create',
            'campaign_gmv_max_status_update'
        )),
    auto_budget_enabled boolean NOT NULL CHECK (auto_budget_enabled = false),
    auto_next_round boolean NOT NULL CHECK (auto_next_round = false),
    approved_by text NOT NULL CHECK (length(trim(approved_by)) > 0),
    approved_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked', 'expired')),
    approval jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (expires_at > approved_at),
    CHECK (
        (operation = 'gmv_max_create'
            AND allowed_tool = 'campaign_gmv_max_create'
            AND target_campaign_id IS NULL)
        OR
        (operation = 'gmv_max_stop'
            AND allowed_tool = 'campaign_gmv_max_status_update'
            AND target_campaign_id IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS ad_workflow.execution (
    execution_id text PRIMARY KEY,
    plan_id text NOT NULL UNIQUE REFERENCES ad_workflow.plan(plan_id),
    approval_id text NOT NULL UNIQUE REFERENCES ad_workflow.approval(approval_id),
    request_id text NOT NULL UNIQUE,
    invocation_sha256 char(64) NOT NULL
        CHECK (invocation_sha256 ~ '^[0-9a-f]{64}$'),
    state text NOT NULL
        CHECK (state IN (
            'approved', 'dispatching', 'dispatched', 'readback_pending',
            'verified', 'unknown', 'failed', 'stopped'
        )),
    dispatch_attempts integer NOT NULL DEFAULT 0
        CHECK (dispatch_attempts >= 0 AND dispatch_attempts <= 1),
    dispatch_started_at timestamptz,
    dispatch_completed_at timestamptz,
    response_sha256 char(64)
        CHECK (response_sha256 IS NULL OR response_sha256 ~ '^[0-9a-f]{64}$'),
    response jsonb,
    external_campaign_id text,
    readback_sha256 char(64)
        CHECK (readback_sha256 IS NULL OR readback_sha256 ~ '^[0-9a-f]{64}$'),
    readback jsonb,
    last_error jsonb,
    recorded_spend_minor bigint NOT NULL DEFAULT 0
        CHECK (recorded_spend_minor >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ad_workflow.monitor_snapshot (
    monitoring_run_id text NOT NULL,
    tool_name text NOT NULL CHECK (tool_name IN (
        'campaign_gmv_max_info_get',
        'gmv_max_campaign_get',
        'gmv_max_report_get',
        'campaign_get',
        'advertiser_balance_get',
        'advertiser_transaction_get'
    )),
    advertiser_id text NOT NULL
        CHECK (advertiser_id = '7528350747533623314'),
    campaign_id text NOT NULL,
    timezone text NOT NULL,
    business_date date NOT NULL,
    currency char(3) NOT NULL CHECK (currency = 'USD'),
    raw_response_sha256 char(64) NOT NULL
        CHECK (raw_response_sha256 ~ '^[0-9a-f]{64}$'),
    metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
    dimensions jsonb NOT NULL DEFAULT '{}'::jsonb,
    gaps jsonb NOT NULL DEFAULT '[]'::jsonb,
    source_kind text NOT NULL CHECK (source_kind IN ('official_mcp', 'test')),
    captured_at timestamptz NOT NULL,
    PRIMARY KEY (monitoring_run_id, tool_name),
    CHECK (length(trim(campaign_id)) > 0),
    CHECK (length(trim(timezone)) > 0)
);

CREATE INDEX IF NOT EXISTS ads_workflow_execution_state_idx
    ON ad_workflow.execution (state, updated_at DESC);
CREATE INDEX IF NOT EXISTS ads_workflow_monitor_campaign_date_idx
    ON ad_workflow.monitor_snapshot
    (advertiser_id, campaign_id, business_date DESC, captured_at DESC);

CREATE TABLE IF NOT EXISTS ad_workflow.audit_event (
    audit_event_id bigserial PRIMARY KEY,
    plan_id text REFERENCES ad_workflow.plan(plan_id),
    execution_id text REFERENCES ad_workflow.execution(execution_id),
    event_type text NOT NULL CHECK (length(trim(event_type)) > 0),
    actor text NOT NULL CHECK (length(trim(actor)) > 0),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '018_ads_workflow_control',
    'USD 50 controlled GMV Max plan, approval, idempotent execution, readback and monitoring ledger'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
