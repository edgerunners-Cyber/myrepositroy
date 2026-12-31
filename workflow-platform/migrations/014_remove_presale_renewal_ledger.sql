BEGIN;

DROP TABLE IF EXISTS workflow_platform.listing_presale_renewal_event;
DROP TABLE IF EXISTS workflow_platform.listing_presale_renewal;

DROP FUNCTION IF EXISTS
workflow_platform.reject_listing_presale_renewal_event_mutation();
DROP FUNCTION IF EXISTS workflow_platform.guard_listing_presale_renewal();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_014_remove_presale_renewal_ledger',
    'Remove unused manual presale renewal ledger while keeping creation-time presale defaults'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
