BEGIN;

CREATE OR REPLACE FUNCTION business_platform.reject_object_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'business_platform.object is immutable';
END;
$$;

DROP TRIGGER IF EXISTS business_object_immutable
    ON business_platform.object;
CREATE TRIGGER business_object_immutable
    BEFORE UPDATE OR DELETE ON business_platform.object
    FOR EACH ROW EXECUTE FUNCTION business_platform.reject_object_mutation();

CREATE OR REPLACE FUNCTION business_platform.guard_dispatch_binding()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    card_row business_platform.business_card%ROWTYPE;
    approval_row business_platform.approval_request%ROWTYPE;
BEGIN
    SELECT * INTO card_row
      FROM business_platform.business_card
     WHERE card_id = NEW.card_id;
    IF NOT FOUND OR card_row.card_sha256 <> NEW.card_sha256 THEN
        RAISE EXCEPTION 'dispatch card hash does not match business card';
    END IF;
    IF NOT card_row.requires_approval OR card_row.status <> 'ready' THEN
        RAISE EXCEPTION 'business card is not ready for dispatch';
    END IF;
    SELECT * INTO approval_row
      FROM business_platform.approval_request
     WHERE card_id = NEW.card_id
       AND card_sha256 = NEW.card_sha256
       AND status = 'approved'
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY decided_at DESC
     LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'approved exact card hash is required for dispatch';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS business_dispatch_exact_approval
    ON business_platform.dispatch_outbox;
CREATE TRIGGER business_dispatch_exact_approval
    BEFORE INSERT ON business_platform.dispatch_outbox
    FOR EACH ROW EXECUTE FUNCTION business_platform.guard_dispatch_binding();

CREATE OR REPLACE FUNCTION business_platform.reject_dispatch_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'business dispatch outbox cannot be deleted';
    END IF;
    IF NEW.dispatch_id <> OLD.dispatch_id
       OR NEW.card_id <> OLD.card_id
       OR NEW.card_sha256 <> OLD.card_sha256
       OR NEW.dispatch_key <> OLD.dispatch_key
       OR NEW.payload_id <> OLD.payload_id THEN
        RAISE EXCEPTION 'business dispatch binding is immutable';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS business_dispatch_immutable_binding
    ON business_platform.dispatch_outbox;
CREATE TRIGGER business_dispatch_immutable_binding
    BEFORE UPDATE OR DELETE ON business_platform.dispatch_outbox
    FOR EACH ROW EXECUTE FUNCTION business_platform.reject_dispatch_mutation();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_002_hardening',
    'Immutable objects, exact approved card dispatch gate and outbox binding'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
