BEGIN;

ALTER TABLE wms.reconciliation_run
    DROP CONSTRAINT IF EXISTS reconciliation_run_reconciliation_kind_check;

ALTER TABLE wms.reconciliation_run
    ADD CONSTRAINT reconciliation_run_reconciliation_kind_check CHECK (
        reconciliation_kind IN (
            'inventory', 'inbound', 'outbound_order', 'shipment', 'return'
        )
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '034_wms_inbound_reconciliation',
    'Allow read-only inbound reconciliation runs'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
