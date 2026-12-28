BEGIN;

ALTER TABLE business_platform.business_card
    ADD COLUMN IF NOT EXISTS shop_id text;
ALTER TABLE business_platform.dispatch_outbox
    ADD COLUMN IF NOT EXISTS shop_id text;

UPDATE business_platform.business_card c
   SET shop_id = s.shop_id
  FROM business_platform.signal s
 WHERE s.signal_id = c.signal_id
   AND c.shop_id IS DISTINCT FROM s.shop_id;

UPDATE business_platform.dispatch_outbox d
   SET shop_id = c.shop_id
  FROM business_platform.business_card c
 WHERE c.card_id = d.card_id
   AND d.shop_id IS DISTINCT FROM c.shop_id;

ALTER TABLE business_platform.business_card
    DROP CONSTRAINT IF EXISTS business_card_shop_id_check;
ALTER TABLE business_platform.business_card
    ADD CONSTRAINT business_card_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );
ALTER TABLE business_platform.dispatch_outbox
    DROP CONSTRAINT IF EXISTS business_dispatch_shop_id_check;
ALTER TABLE business_platform.dispatch_outbox
    ADD CONSTRAINT business_dispatch_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );

CREATE INDEX IF NOT EXISTS business_card_shop_work_idx
    ON business_platform.business_card (shop_id, status, route, due_at NULLS LAST);
CREATE INDEX IF NOT EXISTS business_dispatch_shop_queue_idx
    ON business_platform.dispatch_outbox (shop_id, status, created_at);

CREATE OR REPLACE FUNCTION business_platform.project_card_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    signal_shop text;
BEGIN
    SELECT shop_id INTO signal_shop
      FROM business_platform.signal
     WHERE signal_id = NEW.signal_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'business card signal does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL AND NEW.shop_id IS DISTINCT FROM signal_shop THEN
        RAISE EXCEPTION 'business card shop scope does not match signal';
    END IF;
    NEW.shop_id := signal_shop;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS business_card_shop_scope
    ON business_platform.business_card;
CREATE TRIGGER business_card_shop_scope
    BEFORE INSERT OR UPDATE OF signal_id, shop_id
    ON business_platform.business_card
    FOR EACH ROW EXECUTE FUNCTION business_platform.project_card_shop_scope();

CREATE OR REPLACE FUNCTION business_platform.project_dispatch_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    card_shop text;
BEGIN
    SELECT shop_id INTO card_shop
      FROM business_platform.business_card
     WHERE card_id = NEW.card_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'business dispatch card does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL AND NEW.shop_id IS DISTINCT FROM card_shop THEN
        RAISE EXCEPTION 'business dispatch shop scope does not match card';
    END IF;
    NEW.shop_id := card_shop;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS business_dispatch_shop_scope
    ON business_platform.dispatch_outbox;
CREATE TRIGGER business_dispatch_shop_scope
    BEFORE INSERT OR UPDATE OF card_id, shop_id
    ON business_platform.dispatch_outbox
    FOR EACH ROW EXECUTE FUNCTION business_platform.project_dispatch_shop_scope();

CREATE OR REPLACE FUNCTION business_platform.guard_signal_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.shop_id IS DISTINCT FROM OLD.shop_id THEN
        RAISE EXCEPTION 'business signal shop scope is immutable';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS business_signal_shop_scope_immutable
    ON business_platform.signal;
CREATE TRIGGER business_signal_shop_scope_immutable
    BEFORE UPDATE OF shop_id
    ON business_platform.signal
    FOR EACH ROW EXECUTE FUNCTION business_platform.guard_signal_shop_scope();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_007_signal_scope_propagation',
    'Structured shop scope on business cards and dispatch outbox'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
