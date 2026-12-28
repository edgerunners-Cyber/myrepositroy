BEGIN;

ALTER TABLE business_platform.operator_request
    ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE business_platform.operator_request
    ADD COLUMN IF NOT EXISTS failure_http_status smallint;
ALTER TABLE business_platform.operator_request
    ADD COLUMN IF NOT EXISTS completed_at timestamptz;

UPDATE business_platform.operator_request
   SET completed_at = created_at
 WHERE status = 'completed'
   AND completed_at IS NULL;

DO $$
DECLARE
    constraint_row record;
BEGIN
    FOR constraint_row IN
        SELECT conname
          FROM pg_constraint
         WHERE conrelid = 'business_platform.operator_request'::regclass
           AND contype = 'c'
           AND (
               pg_get_constraintdef(oid) LIKE '%status%'
               OR pg_get_constraintdef(oid) LIKE '%response%'
               OR pg_get_constraintdef(oid) LIKE '%error_code%'
               OR pg_get_constraintdef(oid) LIKE '%failure_http_status%'
               OR pg_get_constraintdef(oid) LIKE '%completed_at%'
           )
    LOOP
        EXECUTE format(
            'ALTER TABLE business_platform.operator_request DROP CONSTRAINT %I',
            constraint_row.conname
        );
    END LOOP;
END;
$$;

ALTER TABLE business_platform.operator_request
    ADD CONSTRAINT operator_request_status_check CHECK (
        status IN ('processing', 'completed', 'failed')
    );
ALTER TABLE business_platform.operator_request
    ADD CONSTRAINT operator_request_terminal_state_check CHECK (
        (
            status = 'processing'
            AND response IS NULL
            AND error_code IS NULL
            AND failure_http_status IS NULL
            AND completed_at IS NULL
        )
        OR (
            status = 'completed'
            AND response IS NOT NULL
            AND error_code IS NULL
            AND failure_http_status IS NULL
            AND completed_at IS NOT NULL
        )
        OR (
            status = 'failed'
            AND response IS NULL
            AND error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
            AND failure_http_status BETWEEN 400 AND 599
            AND completed_at IS NOT NULL
        )
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_006_operator_request_failure_state',
    'Upgrade pre-existing operator request rows and constraints to the safe failed state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
