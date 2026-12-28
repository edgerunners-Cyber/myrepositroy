BEGIN;

-- A GRR line can be referenced by more than one return-order view in the
-- same snapshot. Preserve both return-scoped observations, while still
-- preventing duplicate receipt lines inside one return and one run.
DO $$
DECLARE
    item record;
BEGIN
    FOR item IN
        SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'wms'
           AND t.relname = 'return_receipt_line_observation'
           AND c.contype = 'u'
           AND (
               SELECT array_agg(a.attname::text ORDER BY a.attname)
                 FROM unnest(c.conkey) AS key(attnum)
                 JOIN pg_attribute a
                   ON a.attrelid = c.conrelid
                  AND a.attnum = key.attnum
           ) = ARRAY[
               'external_grr_id',
               'external_receipt_line_id',
               'run_id',
               'source_account_id'
           ]
    LOOP
        EXECUTE format(
            'ALTER TABLE wms.return_receipt_line_observation '
            'DROP CONSTRAINT %I',
            item.conname
        );
    END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS wms_return_receipt_line_run_scope_idx
    ON wms.return_receipt_line_observation (
        source_account_id,
        COALESCE(external_return_id, ''),
        external_grr_id,
        external_receipt_line_id,
        run_id
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '037_wms_return_receipt_run_scope',
    'Scope return receipt-line uniqueness to source account, return, GRR line and run'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
