BEGIN;

-- Append-only observations can legitimately return to an earlier business
-- state (A -> B -> A). A content-hash-only unique key blocks that third
-- version. Keep one-row-per-run uniqueness and let the sync layer suppress
-- unchanged hashes. Drop only unique constraints/indexes that contain
-- record_hash and do not contain run_id.
DO $$
DECLARE
    item record;
BEGIN
    FOR item IN
        SELECT
            c.conrelid::regclass AS table_name,
            c.conname AS constraint_name
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'wms'
          AND c.contype = 'u'
          AND EXISTS (
              SELECT 1
              FROM unnest(c.conkey) AS key(attnum)
              JOIN pg_attribute a
                ON a.attrelid = c.conrelid
               AND a.attnum = key.attnum
              WHERE a.attname = 'record_hash'
          )
          AND NOT EXISTS (
              SELECT 1
              FROM unnest(c.conkey) AS key(attnum)
              JOIN pg_attribute a
                ON a.attrelid = c.conrelid
               AND a.attnum = key.attnum
              WHERE a.attname = 'run_id'
          )
    LOOP
        EXECUTE format(
            'ALTER TABLE %s DROP CONSTRAINT %I',
            item.table_name,
            item.constraint_name
        );
    END LOOP;

    FOR item IN
        SELECT
            n.nspname AS schema_name,
            i.relname AS index_name
        FROM pg_index x
        JOIN pg_class t ON t.oid = x.indrelid
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'wms'
          AND x.indisunique
          AND NOT x.indisprimary
          AND NOT EXISTS (
              SELECT 1
              FROM unnest(x.indkey::smallint[]) AS key(attnum)
              JOIN pg_attribute a
                ON a.attrelid = t.oid
               AND a.attnum = key.attnum
              WHERE a.attname = 'record_hash'
          ) IS FALSE
          AND NOT EXISTS (
              SELECT 1
              FROM unnest(x.indkey::smallint[]) AS key(attnum)
              JOIN pg_attribute a
                ON a.attrelid = t.oid
               AND a.attnum = key.attnum
              WHERE a.attname = 'run_id'
          )
    LOOP
        EXECUTE format(
            'DROP INDEX %I.%I',
            item.schema_name,
            item.index_name
        );
    END LOOP;
END;
$$;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '031_wms_allow_hash_reversion',
    'Allow append-only WMS records to return to an earlier content hash while retaining run uniqueness'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
