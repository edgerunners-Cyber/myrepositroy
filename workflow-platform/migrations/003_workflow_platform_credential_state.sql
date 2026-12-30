BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.credential_state (
    provider text NOT NULL CHECK (
        provider ~ '^[a-z][a-z0-9_-]{1,39}$'
    ),
    account_key text NOT NULL CHECK (
        account_key ~ '^[0-9a-f]{64}$'
    ),
    version bigint NOT NULL DEFAULT 1 CHECK (
        version BETWEEN 1 AND 9223372036854775807
    ),
    active_secret_name text NOT NULL CHECK (
        active_secret_name ~ '^[a-z0-9][a-z0-9-]{1,62}$'
    ),
    previous_secret_name text CHECK (
        previous_secret_name IS NULL
        OR previous_secret_name ~ '^[a-z0-9][a-z0-9-]{1,62}$'
    ),
    rollback_expires_at timestamptz,
    refresh_lease_token uuid,
    refresh_lease_owner text,
    refresh_lease_expires_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account_key),
    CHECK (
        (previous_secret_name IS NULL AND rollback_expires_at IS NULL)
        OR (
            previous_secret_name IS NOT NULL
            AND rollback_expires_at IS NOT NULL
            AND previous_secret_name <> active_secret_name
        )
    ),
    CHECK (
        (refresh_lease_token IS NULL
            AND refresh_lease_owner IS NULL
            AND refresh_lease_expires_at IS NULL)
        OR (refresh_lease_token IS NOT NULL
            AND refresh_lease_owner IS NOT NULL
            AND refresh_lease_expires_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS workflow_credential_rollback_idx
    ON workflow_platform.credential_state (rollback_expires_at)
    WHERE previous_secret_name IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_platform.credential_version_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider text NOT NULL,
    account_key text NOT NULL,
    from_version bigint,
    to_version bigint NOT NULL,
    event_code text NOT NULL CHECK (
        event_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (provider, account_key)
        REFERENCES workflow_platform.credential_state(provider, account_key)
);

CREATE INDEX IF NOT EXISTS workflow_credential_version_event_idx
    ON workflow_platform.credential_version_event (
        provider, account_key, event_id
    );

CREATE OR REPLACE FUNCTION workflow_platform.guard_credential_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'workflow credential state cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.version <> 1 OR NEW.refresh_lease_token IS NOT NULL THEN
            RAISE EXCEPTION 'workflow credential state must begin at version 1';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.provider <> OLD.provider
       OR NEW.account_key <> OLD.account_key THEN
        RAISE EXCEPTION 'workflow credential identity is immutable';
    END IF;
    IF NEW.version < OLD.version
       OR NEW.version > OLD.version + 1 THEN
        RAISE EXCEPTION 'workflow credential version must be monotonic';
    END IF;
    IF NEW.active_secret_name IS DISTINCT FROM OLD.active_secret_name
       OR NEW.version <> OLD.version THEN
        IF NEW.version <> OLD.version + 1
           OR OLD.refresh_lease_token IS NULL
           OR NEW.refresh_lease_token IS NOT NULL THEN
            RAISE EXCEPTION 'workflow credential publish requires an active lease';
        END IF;
    ELSIF NEW.previous_secret_name IS DISTINCT FROM OLD.previous_secret_name
       AND NOT (
           NEW.previous_secret_name IS NULL
           AND OLD.rollback_expires_at <= now()
           AND OLD.refresh_lease_token IS NULL
       ) THEN
        RAISE EXCEPTION 'workflow credential rollback reference can only expire';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_credential_state_guard
    ON workflow_platform.credential_state;
CREATE TRIGGER workflow_credential_state_guard
    BEFORE INSERT OR UPDATE OR DELETE ON workflow_platform.credential_state
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_credential_state();

CREATE OR REPLACE FUNCTION workflow_platform.audit_credential_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.version <> OLD.version THEN
        INSERT INTO workflow_platform.credential_version_event (
            provider, account_key, from_version, to_version, event_code
        )
        VALUES (
            NEW.provider,
            NEW.account_key,
            CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.version END,
            NEW.version,
            CASE
                WHEN TG_OP = 'INSERT' THEN 'CREDENTIAL_BOOTSTRAPPED'
                ELSE 'CREDENTIAL_VERSION_PUBLISHED'
            END
        );
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_credential_version_audit
    ON workflow_platform.credential_state;
CREATE TRIGGER workflow_credential_version_audit
    AFTER INSERT OR UPDATE OF version ON workflow_platform.credential_state
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.audit_credential_version();

CREATE OR REPLACE FUNCTION workflow_platform.reject_credential_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'workflow credential events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_credential_event_append_only
    ON workflow_platform.credential_version_event;
CREATE TRIGGER workflow_credential_event_append_only
    BEFORE UPDATE OR DELETE ON workflow_platform.credential_version_event
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_credential_event_mutation();

COMMENT ON TABLE workflow_platform.credential_state IS
    'Provider-account token version, encrypted vault reference and shared refresh lease. Raw credentials never enter PostgreSQL.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_003_credential_state',
    'Central provider-account token versions, shared refresh lease and rollback references'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
