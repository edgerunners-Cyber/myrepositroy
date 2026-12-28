BEGIN;

ALTER TABLE business_platform.business_card
    ADD COLUMN IF NOT EXISTS display_summary text;

UPDATE business_platform.business_card
   SET display_summary = policy_code
 WHERE display_summary IS NULL;

ALTER TABLE business_platform.business_card
    ALTER COLUMN display_summary SET NOT NULL;

ALTER TABLE business_platform.business_card
    DROP CONSTRAINT IF EXISTS business_card_display_summary_safe;
ALTER TABLE business_platform.business_card
    ADD CONSTRAINT business_card_display_summary_safe CHECK (
        length(display_summary) BETWEEN 1 AND 240
        AND display_summary !~ '[[:cntrl:]]'
        AND display_summary !~* '@'
        AND display_summary !~* 'https?://'
        AND display_summary !~* 'signature='
    );

CREATE TABLE IF NOT EXISTS business_platform.safety_event (
    safety_event_id uuid PRIMARY KEY,
    dispatch_id uuid NOT NULL UNIQUE
        REFERENCES business_platform.dispatch_outbox(dispatch_id),
    execution_id uuid NOT NULL UNIQUE,
    card_id uuid NOT NULL
        REFERENCES business_platform.business_card(card_id),
    kind text NOT NULL CHECK (kind = 'outcome_unknown'),
    status text NOT NULL CHECK (
        status IN (
            'open',
            'readback_requested',
            'confirmed_applied',
            'confirmed_not_applied',
            'closed'
        )
    ),
    readback_reference jsonb NOT NULL CHECK (
        jsonb_typeof(readback_reference) = 'object'
    ),
    evidence_sha256 text CHECK (
        evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'
    ),
    resolution_reason_sha256 text CHECK (
        resolution_reason_sha256 IS NULL
        OR resolution_reason_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);

CREATE INDEX IF NOT EXISTS business_safety_event_status_idx
    ON business_platform.safety_event (status, created_at);

CREATE OR REPLACE FUNCTION business_platform.reject_safety_event_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'business safety event cannot be deleted';
END;
$$;

DROP TRIGGER IF EXISTS business_safety_event_no_delete
    ON business_platform.safety_event;
CREATE TRIGGER business_safety_event_no_delete
    BEFORE DELETE ON business_platform.safety_event
    FOR EACH ROW EXECUTE FUNCTION business_platform.reject_safety_event_delete();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_003_safety_events',
    'Public-safe card summaries and outcome-unknown safety events'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
