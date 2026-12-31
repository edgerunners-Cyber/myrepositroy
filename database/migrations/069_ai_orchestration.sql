BEGIN;

CREATE SCHEMA IF NOT EXISTS ai_platform;

CREATE TABLE IF NOT EXISTS ai_platform.event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_type text NOT NULL CHECK (
        event_type ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    domain text NOT NULL CHECK (
        domain ~ '^[a-z][a-z0-9_.-]{1,79}$'
    ),
    entity_type text NOT NULL CHECK (
        entity_type ~ '^[a-z][a-z0-9_.-]{1,79}$'
    ),
    entity_id text NOT NULL CHECK (
        length(entity_id) BETWEEN 1 AND 200
    ),
    dedupe_key text NOT NULL UNIQUE CHECK (
        length(dedupe_key) BETWEEN 8 AND 300
    ),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(payload) = 'object'
    ),
    status text NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'processing', 'succeeded', 'failed')
    ),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    locked_by text,
    lock_expires_at timestamptz,
    last_error_code text CHECK (
        last_error_code IS NULL
        OR last_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    CHECK (
        (status = 'processing' AND locked_by IS NOT NULL AND lock_expires_at IS NOT NULL)
        OR (status <> 'processing' AND locked_by IS NULL AND lock_expires_at IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS ai_event_due_idx
    ON ai_platform.event (status, available_at, event_id)
    WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS ai_event_entity_idx
    ON ai_platform.event (domain, entity_type, entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_platform.run (
    run_id uuid PRIMARY KEY,
    event_id bigint NOT NULL REFERENCES ai_platform.event(event_id),
    agent_code text NOT NULL CHECK (
        agent_code ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    model text NOT NULL CHECK (length(model) BETWEEN 1 AND 120),
    prompt_version text NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 120),
    status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
    input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
    output_sha256 text CHECK (
        output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'
    ),
    summary text,
    analysis jsonb CHECK (
        analysis IS NULL OR jsonb_typeof(analysis) = 'object'
    ),
    error_code text CHECK (
        error_code IS NULL
        OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_run_event_idx
    ON ai_platform.run (event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_run_agent_idx
    ON ai_platform.run (agent_code, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_platform.action_proposal (
    proposal_id uuid PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES ai_platform.run(run_id),
    domain text NOT NULL CHECK (
        domain ~ '^[a-z][a-z0-9_.-]{1,79}$'
    ),
    action_type text NOT NULL CHECK (
        action_type ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    target_type text NOT NULL CHECK (
        target_type ~ '^[a-z][a-z0-9_.-]{1,79}$'
    ),
    target_id text NOT NULL CHECK (
        length(target_id) BETWEEN 1 AND 200
    ),
    parameters jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(parameters) = 'object'
    ),
    rationale text NOT NULL CHECK (length(rationale) BETWEEN 1 AND 2000),
    requires_approval boolean NOT NULL DEFAULT true CHECK (
        requires_approval = true
    ),
    status text NOT NULL DEFAULT 'pending_approval' CHECK (
        status IN ('pending_approval', 'accepted', 'rejected', 'superseded')
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_action_pending_idx
    ON ai_platform.action_proposal (status, domain, created_at DESC);

COMMENT ON SCHEMA ai_platform IS
    'Event-driven AI orchestration for grounded analysis, auditable runs and approval-gated action proposals.';
COMMENT ON TABLE ai_platform.event IS
    'Durable event inbox. Producers can insert and pg_notify; Workers claim with leases.';
COMMENT ON TABLE ai_platform.action_proposal IS
    'AI recommendations are proposals only and always require human approval before external side effects.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '069_ai_orchestration',
    'Event-driven AI orchestration inbox, run audit and approval-gated action proposals'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
