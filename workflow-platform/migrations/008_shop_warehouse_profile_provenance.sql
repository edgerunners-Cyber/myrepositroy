BEGIN;

ALTER TABLE workflow_platform.shop_authorization_profile
    ADD COLUMN IF NOT EXISTS warehouse_candidates jsonb NOT NULL
        DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS warehouse_selection_source text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'shop_warehouse_candidates_array'
           AND conrelid =
               'workflow_platform.shop_authorization_profile'::regclass
    ) THEN
        ALTER TABLE workflow_platform.shop_authorization_profile
            ADD CONSTRAINT shop_warehouse_candidates_array
            CHECK (jsonb_typeof(warehouse_candidates) = 'array');
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conname = 'shop_warehouse_selection_source_valid'
           AND conrelid =
               'workflow_platform.shop_authorization_profile'::regclass
    ) THEN
        ALTER TABLE workflow_platform.shop_authorization_profile
            ADD CONSTRAINT shop_warehouse_selection_source_valid
            CHECK (
                warehouse_selection_source IS NULL
                OR warehouse_selection_source IN (
                    'legacy_rule',
                    'official_default',
                    'official_boostware',
                    'profile_override'
                )
            );
    END IF;
END;
$$;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_008_shop_warehouse_profile_provenance',
    'Official warehouse candidates and selection provenance for shop runtime profiles'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
