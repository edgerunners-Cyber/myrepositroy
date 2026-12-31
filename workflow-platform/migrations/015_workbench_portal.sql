BEGIN;

CREATE SCHEMA IF NOT EXISTS workbench;

CREATE TABLE IF NOT EXISTS workbench.member_credential (
    member_id uuid PRIMARY KEY
        REFERENCES workflow_platform.member(member_id),
    login_name text NOT NULL UNIQUE CHECK (
        login_name = lower(login_name)
        AND login_name ~ '^[a-z0-9][a-z0-9._@+-]{2,99}$'
    ),
    password_hash text NOT NULL CHECK (
        password_hash ~ '^scrypt[$][0-9]+[$][0-9]+[$][0-9]+[$][A-Za-z0-9_-]+[$][0-9a-f]{128}$'
    ),
    password_changed_at timestamptz NOT NULL DEFAULT now(),
    failed_attempts integer NOT NULL DEFAULT 0 CHECK (
        failed_attempts BETWEEN 0 AND 1000
    ),
    locked_until timestamptz,
    must_change_password boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workbench_member_credential_lock_idx
    ON workbench.member_credential (locked_until)
    WHERE locked_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS workbench.member_session (
    session_id uuid PRIMARY KEY,
    member_id uuid NOT NULL
        REFERENCES workflow_platform.member(member_id),
    token_sha256 text NOT NULL UNIQUE CHECK (
        token_sha256 ~ '^[0-9a-f]{64}$'
    ),
    csrf_token_sha256 text NOT NULL CHECK (
        csrf_token_sha256 ~ '^[0-9a-f]{64}$'
    ),
    expires_at timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS workbench_member_session_active_idx
    ON workbench.member_session (member_id, expires_at)
    WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS workbench.member_invite (
    invite_id uuid PRIMARY KEY,
    login_name text NOT NULL CHECK (
        login_name = lower(login_name)
        AND login_name ~ '^[a-z0-9][a-z0-9._@+-]{2,99}$'
    ),
    display_name text NOT NULL CHECK (
        length(display_name) BETWEEN 1 AND 120
    ),
    member_role text NOT NULL CHECK (
        member_role IN ('owner', 'member')
    ),
    token_sha256 text NOT NULL UNIQUE CHECK (
        token_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_by uuid NOT NULL
        REFERENCES workflow_platform.member(member_id),
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    accepted_member_id uuid
        REFERENCES workflow_platform.member(member_id),
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (expires_at > created_at),
    CHECK (
        (accepted_at IS NULL AND accepted_member_id IS NULL)
        OR (accepted_at IS NOT NULL AND accepted_member_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS workbench_member_invite_pending_login_idx
    ON workbench.member_invite (login_name)
    WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS workbench.upload_batch (
    batch_id uuid PRIMARY KEY,
    actor_member_id uuid NOT NULL
        REFERENCES workflow_platform.member(member_id),
    workflow_code text NOT NULL CHECK (
        workflow_code ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    source_filename text NOT NULL CHECK (
        length(source_filename) BETWEEN 1 AND 255
    ),
    mime_type text NOT NULL CHECK (
        length(mime_type) BETWEEN 3 AND 120
    ),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    file_sha256 text NOT NULL CHECK (
        file_sha256 ~ '^[0-9a-f]{64}$'
    ),
    storage_ref text CHECK (
        storage_ref IS NULL OR length(storage_ref) BETWEEN 3 AND 300
    ),
    status text NOT NULL CHECK (
        status IN (
            'uploaded', 'validating', 'preview_ready',
            'awaiting_approval', 'queued', 'partial',
            'succeeded', 'blocked', 'failed'
        )
    ),
    summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(summary) = 'object'
    ),
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS workbench_upload_batch_actor_idx
    ON workbench.upload_batch (actor_member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS workbench_upload_batch_status_idx
    ON workbench.upload_batch (status, updated_at);

CREATE TABLE IF NOT EXISTS workbench.upload_row_result (
    result_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    batch_id uuid NOT NULL
        REFERENCES workbench.upload_batch(batch_id),
    row_number integer NOT NULL CHECK (row_number >= 0),
    shop_code text CHECK (
        shop_code IS NULL OR shop_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    status text NOT NULL CHECK (
        status IN (
            'accepted', 'queued', 'awaiting_approval',
            'blocked', 'duplicate', 'failed'
        )
    ),
    request_id uuid
        REFERENCES workflow_platform.request(request_id),
    error_code text CHECK (
        error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    detail text CHECK (detail IS NULL OR length(detail) <= 500),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (batch_id, row_number)
);

CREATE INDEX IF NOT EXISTS workbench_upload_row_result_batch_idx
    ON workbench.upload_row_result (batch_id, row_number);

CREATE TABLE IF NOT EXISTS workbench.audit_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_member_id uuid
        REFERENCES workflow_platform.member(member_id),
    action text NOT NULL CHECK (
        action ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    target_type text NOT NULL CHECK (
        target_type ~ '^[a-z][a-z0-9_.-]{1,79}$'
    ),
    target_id text CHECK (
        target_id IS NULL OR length(target_id) BETWEEN 1 AND 200
    ),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metadata) = 'object'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workbench_audit_event_created_idx
    ON workbench.audit_event (created_at DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS workbench_audit_event_actor_idx
    ON workbench.audit_event (actor_member_id, created_at DESC);

CREATE OR REPLACE FUNCTION workbench.reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'workbench audit events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workbench_audit_event_append_only
    ON workbench.audit_event;
CREATE TRIGGER workbench_audit_event_append_only
    BEFORE UPDATE OR DELETE ON workbench.audit_event
    FOR EACH ROW EXECUTE FUNCTION workbench.reject_audit_mutation();

COMMENT ON SCHEMA workbench IS
    'Multi-user workbench identity, sessions, invitations, upload batches and appended audit.';
COMMENT ON TABLE workbench.member_credential IS
    'Scrypt password hashes only; raw passwords and login tokens are never stored.';
COMMENT ON TABLE workbench.member_session IS
    'Session and CSRF tokens are represented only by SHA-256 digests.';
COMMENT ON TABLE workbench.upload_batch IS
    'Authenticated table upload batches with immutable source hash and safe summary.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_015_workbench_portal',
    'Multi-user workbench credentials, sessions, invitations, upload batches and append-only audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
