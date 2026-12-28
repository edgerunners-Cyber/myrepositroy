BEGIN;

ALTER TABLE operations.case_file
    ADD COLUMN IF NOT EXISTS shop_id text;

UPDATE operations.case_file c
   SET shop_id = s.shop_id
  FROM operations.signal s
 WHERE s.signal_id = c.signal_id
   AND c.shop_id IS DISTINCT FROM s.shop_id;

ALTER TABLE operations.case_file
    DROP CONSTRAINT IF EXISTS case_file_shop_id_check;
ALTER TABLE operations.case_file
    ADD CONSTRAINT case_file_shop_id_check CHECK (
        shop_id IS NULL OR shop_id ~ '^[0-9]{1,30}$'
    );

CREATE INDEX IF NOT EXISTS case_file_shop_status_idx
    ON operations.case_file (shop_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION operations.project_case_shop_scope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    signal_shop text;
BEGIN
    SELECT shop_id INTO signal_shop
      FROM operations.signal
     WHERE signal_id = NEW.signal_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'operations case signal does not exist';
    END IF;
    IF NEW.shop_id IS NOT NULL
       AND signal_shop IS NOT NULL
       AND NEW.shop_id IS DISTINCT FROM signal_shop THEN
        RAISE EXCEPTION 'operations case shop scope does not match signal';
    END IF;
    NEW.shop_id := COALESCE(signal_shop, NEW.shop_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS case_file_shop_scope
    ON operations.case_file;
CREATE TRIGGER case_file_shop_scope
    BEFORE INSERT OR UPDATE OF signal_id, shop_id
    ON operations.case_file
    FOR EACH ROW EXECUTE FUNCTION operations.project_case_shop_scope();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'operations_platform_002_case_shop_scope',
    'Structured shop scope projected from operations signals to case files'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
