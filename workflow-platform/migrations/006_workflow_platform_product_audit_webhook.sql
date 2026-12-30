BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS optimization_review_one_pending_product_idx
    ON workflow_platform.optimization_review (store_code, product_id)
    WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS workflow_platform.product_audit_webhook (
    notification_id text PRIMARY KEY CHECK (
        length(notification_id) BETWEEN 3 AND 200
        AND notification_id !~* '://'
    ),
    event_type integer NOT NULL CHECK (event_type = 37),
    shop_id text NOT NULL CHECK (shop_id ~ '^[0-9]{1,30}$'),
    product_id text NOT NULL CHECK (product_id ~ '^[0-9]{1,30}$'),
    audit_status text NOT NULL CHECK (
        audit_status IN (
            'NONE', 'AUDITING', 'FAILED', 'PRE_APPROVED', 'APPROVED'
        )
    ),
    update_time bigint,
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS product_audit_webhook_product_idx
    ON workflow_platform.product_audit_webhook (
        shop_id, product_id, received_at DESC
    );

CREATE OR REPLACE FUNCTION workflow_platform.reject_webhook_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'product audit webhook ledger cannot be deleted';
    END IF;
    IF NEW.notification_id <> OLD.notification_id
       OR NEW.event_type <> OLD.event_type
       OR NEW.shop_id <> OLD.shop_id
       OR NEW.product_id <> OLD.product_id
       OR NEW.audit_status <> OLD.audit_status
       OR NEW.update_time IS DISTINCT FROM OLD.update_time
       OR NEW.received_at <> OLD.received_at THEN
        RAISE EXCEPTION 'product audit webhook ledger binding is immutable';
    END IF;
    IF OLD.processed_at IS NOT NULL THEN
        RAISE EXCEPTION 'processed product audit webhook is immutable';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_product_audit_webhook_guard
    ON workflow_platform.product_audit_webhook;
CREATE TRIGGER workflow_product_audit_webhook_guard
    BEFORE UPDATE OR DELETE ON workflow_platform.product_audit_webhook
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_webhook_mutation();

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_006_product_audit_webhook',
    'Idempotent verified product audit webhook ledger for optimization review reconciliation'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
