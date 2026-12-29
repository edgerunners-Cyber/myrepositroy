BEGIN;

-- A non-secret onboarding ledger for warehouse systems that are distinct from
-- Boostware. Credentials remain in the provider-specific hidden DPAPI vault.
CREATE TABLE IF NOT EXISTS wms.provider_onboarding (
    onboarding_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name text NOT NULL CHECK (
        length(btrim(display_name)) BETWEEN 2 AND 120
    ),
    system_category text NOT NULL DEFAULT 'external_wms' CHECK (
        system_category IN (
            'external_wms',
            'third_party_warehouse',
            'erp_warehouse',
            'other'
        )
    ),
    provider_code text UNIQUE CHECK (
        provider_code IS NULL OR (
            provider_code ~ '^[a-z][a-z0-9_]{1,63}$'
            AND provider_code <> 'boostware'
        )
    ),
    region text NOT NULL DEFAULT 'SG' CHECK (region ~ '^[A-Z]{2}$'),
    timezone text NOT NULL DEFAULT 'Asia/Singapore',
    default_currency text NOT NULL DEFAULT 'SGD' CHECK (
        default_currency ~ '^[A-Z]{3}$'
    ),
    stage text NOT NULL DEFAULT 'profile' CHECK (
        stage IN (
            'profile',
            'protocol',
            'credentials',
            'verification',
            'ready',
            'active',
            'paused'
        )
    ),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metadata) = 'object'
    ),
    verification_evidence_sha256 text CHECK (
        verification_evidence_sha256 IS NULL
        OR verification_evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_by text NOT NULL,
    updated_by text NOT NULL,
    activated_at timestamptz,
    paused_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT wms_provider_onboarding_stage_identity_check CHECK (
        stage = 'profile' OR provider_code IS NOT NULL
    ),
    CONSTRAINT wms_provider_onboarding_verified_stage_check CHECK (
        stage NOT IN ('ready', 'active')
        OR verification_evidence_sha256 IS NOT NULL
    )
);

CREATE TABLE IF NOT EXISTS wms.provider_onboarding_event (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    onboarding_id uuid NOT NULL REFERENCES wms.provider_onboarding(onboarding_id),
    event_type text NOT NULL CHECK (
        event_type IN (
            'draft_created',
            'identity_assigned',
            'protocol_registered',
            'account_registered',
            'verification_recorded',
            'ready',
            'activated',
            'paused',
            'resumed'
        )
    ),
    from_stage text,
    to_stage text NOT NULL,
    actor_ref text NOT NULL,
    reason_code text NOT NULL,
    evidence_sha256 text CHECK (
        evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wms_provider_onboarding_stage_idx
    ON wms.provider_onboarding (stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS wms_provider_onboarding_event_idx
    ON wms.provider_onboarding_event (onboarding_id, created_at DESC);

ALTER TABLE wms.provider_onboarding_event
    DROP CONSTRAINT IF EXISTS provider_onboarding_event_event_type_check;
ALTER TABLE wms.provider_onboarding_event
    ADD CONSTRAINT provider_onboarding_event_event_type_check CHECK (
        event_type IN (
            'draft_created',
            'identity_assigned',
            'protocol_registered',
            'account_registered',
            'verification_recorded',
            'ready',
            'activated',
            'paused',
            'resumed'
        )
    );

CREATE OR REPLACE FUNCTION wms.reject_provider_onboarding_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'wms.provider_onboarding_event is append-only';
END;
$$;

DROP TRIGGER IF EXISTS wms_provider_onboarding_event_immutable
    ON wms.provider_onboarding_event;
CREATE TRIGGER wms_provider_onboarding_event_immutable
BEFORE UPDATE OR DELETE ON wms.provider_onboarding_event
FOR EACH ROW
EXECUTE FUNCTION wms.reject_provider_onboarding_event_mutation();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '058_wms_provider_onboarding',
    'Hard-gated onboarding ledger for warehouse systems distinct from Boostware'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
