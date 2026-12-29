BEGIN;

ALTER TABLE wms.controlled_write_plan
    ADD COLUMN IF NOT EXISTS capability_contract_version text;

ALTER TABLE wms.controlled_write_plan
    ADD COLUMN IF NOT EXISTS capability_contract_sha256 text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'wms_controlled_write_contract_binding_check'
    ) THEN
        ALTER TABLE wms.controlled_write_plan
            ADD CONSTRAINT wms_controlled_write_contract_binding_check
            CHECK (
                (
                    capability_contract_version IS NULL
                    AND capability_contract_sha256 IS NULL
                )
                OR (
                    capability_contract_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[.][0-9]+$'
                    AND capability_contract_sha256 ~ '^[0-9a-f]{64}$'
                )
            );
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS wms_controlled_write_recovery_idx
    ON wms.controlled_write_plan (
        status, expires_at, execution_attempted_at
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '062_wms_write_contract_binding',
    'Bind controlled WMS plans to reviewed capability schema versions'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
