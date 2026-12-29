BEGIN;

CREATE TABLE IF NOT EXISTS wms.controlled_write_plan (
    plan_id uuid PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    capability_id text NOT NULL,
    tool_name text NOT NULL,
    target_ref text NOT NULL,
    arguments jsonb NOT NULL CHECK (jsonb_typeof(arguments) = 'object'),
    readback jsonb NOT NULL CHECK (jsonb_typeof(readback) = 'object'),
    plan_hash text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (
        status IN (
            'proposed',
            'approved',
            'dispatching',
            'succeeded',
            'failed',
            'outcome_unknown',
            'readback_mismatch',
            'rejected',
            'expired'
        )
    ),
    requested_by text NOT NULL,
    approved_by text,
    approved_at timestamptz,
    expires_at timestamptz,
    execution_attempted_at timestamptz,
    response_sha256 text CHECK (
        response_sha256 IS NULL OR response_sha256 ~ '^[0-9a-f]{64}$'
    ),
    readback_response_sha256 text CHECK (
        readback_response_sha256 IS NULL
        OR readback_response_sha256 ~ '^[0-9a-f]{64}$'
    ),
    outcome_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        status NOT IN ('approved', 'dispatching', 'succeeded', 'failed',
                       'outcome_unknown', 'readback_mismatch')
        OR (approved_by IS NOT NULL AND approved_at IS NOT NULL
            AND approved_by <> requested_by)
    )
);

CREATE INDEX IF NOT EXISTS wms_controlled_write_plan_status_idx
    ON wms.controlled_write_plan (
        provider_code, source_account_id, status, created_at DESC
    );

CREATE TABLE IF NOT EXISTS wms.controlled_write_event (
    event_id uuid PRIMARY KEY,
    plan_id uuid NOT NULL REFERENCES wms.controlled_write_plan(plan_id),
    event_type text NOT NULL,
    actor_ref text NOT NULL,
    reason_code text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(details) = 'object'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wms_controlled_write_event_plan_idx
    ON wms.controlled_write_event (plan_id, created_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '061_wms_controlled_write_plans',
    'Provider-neutral exact-plan, approval, single-send and readback ledger'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
