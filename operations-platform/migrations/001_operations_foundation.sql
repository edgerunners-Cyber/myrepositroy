BEGIN;

CREATE SCHEMA IF NOT EXISTS operations;

CREATE TABLE IF NOT EXISTS operations.signal (
    signal_id uuid PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE CHECK (
        length(idempotency_key) BETWEEN 1 AND 300
        AND idempotency_key !~ '[[:cntrl:]]'
    ),
    category text NOT NULL CHECK (
        category IN (
            'mapping_blocked',
            'outcome_unknown',
            'readback_failed',
            'dispatch_error',
            'result_delivery_failed',
            'collection_anomaly'
        )
    ),
    severity text NOT NULL CHECK (
        severity IN ('info', 'warning', 'error', 'critical')
    ),
    source_system text NOT NULL CHECK (
        source_system IN (
            'tiktok',
            'boostware',
            'data_platform',
            'business_platform',
            'tool_factory',
            'operations_platform'
        )
    ),
    shop_id text CHECK (shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'),
    evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    safe_summary text NOT NULL CHECK (
        length(safe_summary) BETWEEN 1 AND 240
        AND safe_summary !~ '[[:cntrl:]]'
        AND safe_summary !~ '@'
        AND safe_summary !~* 'https?://'
        AND safe_summary !~* 'signature='
        AND safe_summary !~* 'token='
    ),
    observed_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS operations_signal_category_idx
    ON operations.signal (category, observed_at DESC);

CREATE TABLE IF NOT EXISTS operations.case_file (
    case_id uuid PRIMARY KEY,
    signal_id uuid NOT NULL UNIQUE REFERENCES operations.signal(signal_id),
    policy_code text NOT NULL CHECK (
        policy_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    status text NOT NULL CHECK (
        status IN (
            'open',
            'recovering',
            'awaiting_business_card',
            'awaiting_human',
            'resolved',
            'closed'
        )
    ),
    automatic_attempts integer NOT NULL DEFAULT 0 CHECK (
        automatic_attempts BETWEEN 0 AND 1
    ),
    business_card_id uuid,
    resolution_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);

CREATE INDEX IF NOT EXISTS operations_case_status_idx
    ON operations.case_file (status, created_at);

CREATE TABLE IF NOT EXISTS operations.action_log (
    action_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    case_id uuid NOT NULL REFERENCES operations.case_file(case_id),
    action_code text NOT NULL CHECK (
        action_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    actor_role text NOT NULL CHECK (
        actor_role IN (
            'operations_worker',
            'business_platform',
            'human_operator',
            'system'
        )
    ),
    outcome text NOT NULL CHECK (
        outcome IN ('started', 'succeeded', 'blocked', 'escalated', 'failed')
    ),
    evidence_sha256 text CHECK (
        evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metadata) = 'object'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS operations_action_case_idx
    ON operations.action_log (case_id, action_id);

CREATE OR REPLACE FUNCTION operations.reject_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'operations audit records are append-only';
END;
$$;

DROP TRIGGER IF EXISTS operations_action_log_append_only
    ON operations.action_log;
CREATE TRIGGER operations_action_log_append_only
    BEFORE UPDATE OR DELETE ON operations.action_log
    FOR EACH ROW EXECUTE FUNCTION operations.reject_log_mutation();

DROP TRIGGER IF EXISTS operations_signal_append_only
    ON operations.signal;
CREATE TRIGGER operations_signal_append_only
    BEFORE UPDATE OR DELETE ON operations.signal
    FOR EACH ROW EXECUTE FUNCTION operations.reject_log_mutation();

COMMENT ON SCHEMA operations IS
    'Signal triage, bounded read-only recovery and escalation. Never writes externally.';
COMMENT ON TABLE operations.action_log IS
    'Append-only operational evidence. No raw customer text, PII or credentials.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'operations_platform_001_foundation',
    'Operations signals, case lifecycle, bounded recovery and append-only audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
