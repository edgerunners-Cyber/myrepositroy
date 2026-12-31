BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.shop_authorization_profile (
    shop_id text PRIMARY KEY CHECK (shop_id ~ '^[0-9]{6,30}$'),
    shop_code text NOT NULL UNIQUE CHECK (shop_code ~ '^[A-Z0-9]{8,32}$'),
    shop_name text NOT NULL CHECK (
        length(shop_name) BETWEEN 1 AND 200
    ),
    region text NOT NULL CHECK (region IN ('SG', 'MY', 'PH')),
    shop_cipher text NOT NULL CHECK (
        length(shop_cipher) BETWEEN 8 AND 512
    ),
    token_secret_name text NOT NULL CHECK (
        token_secret_name ~ '^shop-token-(sg|my)(-[0-9]{6,30})?$'
    ),
    token_source text NOT NULL CHECK (
        token_source IN ('region', 'shop')
    ),
    credential_status text NOT NULL CHECK (
        credential_status IN ('authorized', 'needs_reverify', 'revoked')
    ),
    granted_scopes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        jsonb_typeof(granted_scopes) = 'array'
    ),
    runtime_profile_status text NOT NULL CHECK (
        runtime_profile_status IN (
            'identity_verified', 'profile_pending', 'ready'
        )
    ),
    currency text CHECK (
        currency IS NULL OR currency ~ '^[A-Z]{3}$'
    ),
    warehouse_id text CHECK (
        warehouse_id IS NULL OR warehouse_id ~ '^[0-9]{1,30}$'
    ),
    is_primary_shop boolean NOT NULL DEFAULT false,
    authorization_source text NOT NULL CHECK (
        authorization_source = 'beebird_oauth'
    ),
    verified_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS shop_authorization_primary_region_idx
    ON workflow_platform.shop_authorization_profile (region)
    WHERE is_primary_shop = true;
CREATE INDEX IF NOT EXISTS shop_authorization_status_idx
    ON workflow_platform.shop_authorization_profile (
        credential_status, region, runtime_profile_status
    );

CREATE OR REPLACE FUNCTION workflow_platform.guard_shop_authorization_profile()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'shop authorization profiles cannot be deleted';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.shop_id <> OLD.shop_id
           OR NEW.region <> OLD.region
           OR NEW.authorization_source <> OLD.authorization_source THEN
            RAISE EXCEPTION 'shop authorization identity is immutable';
        END IF;
        NEW.updated_at = now();
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_shop_authorization_profile_guard
    ON workflow_platform.shop_authorization_profile;
CREATE TRIGGER workflow_shop_authorization_profile_guard
    BEFORE INSERT OR UPDATE OR DELETE
    ON workflow_platform.shop_authorization_profile
    FOR EACH ROW
    EXECUTE FUNCTION workflow_platform.guard_shop_authorization_profile();

COMMENT ON TABLE workflow_platform.shop_authorization_profile IS
    'Verified TikTok Shop authorization identities and token-vault references. Never stores access or refresh tokens.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_007_shop_authorization_registry',
    'Unified multi-shop authorization registry with vault references and runtime profile status'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
