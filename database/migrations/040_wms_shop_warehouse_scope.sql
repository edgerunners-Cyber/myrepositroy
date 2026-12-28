BEGIN;

CREATE TABLE IF NOT EXISTS wms.shop_warehouse_scope (
    scope_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    shop_id text NOT NULL CHECK (shop_id ~ '^[0-9]{1,30}$'),
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL
        REFERENCES wms.source_account(source_account_id),
    external_warehouse_id text NOT NULL CHECK (
        length(btrim(external_warehouse_id)) BETWEEN 1 AND 200
        AND external_warehouse_id !~ '[[:cntrl:]]'
    ),
    purpose text NOT NULL CHECK (purpose IN ('sales', 'return')),
    approval_status text NOT NULL DEFAULT 'proposed' CHECK (
        approval_status IN ('proposed', 'approved', 'rejected', 'retired')
    ),
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_to timestamptz,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(evidence) = 'object'
    ),
    proposed_by text NOT NULL CHECK (
        length(btrim(proposed_by)) BETWEEN 1 AND 200
        AND proposed_by !~ '[[:cntrl:]]'
    ),
    reviewed_by text,
    reviewed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    CHECK (
        approval_status = 'proposed'
        OR (
            reviewed_by IS NOT NULL
            AND length(btrim(reviewed_by)) > 0
            AND reviewed_at IS NOT NULL
            AND evidence <> '{}'::jsonb
        )
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS wms_shop_warehouse_scope_current_idx
    ON wms.shop_warehouse_scope (
        shop_id,
        provider_code,
        source_account_id,
        external_warehouse_id,
        purpose
    )
    WHERE approval_status IN ('proposed', 'approved');

CREATE INDEX IF NOT EXISTS wms_shop_warehouse_scope_sales_idx
    ON wms.shop_warehouse_scope (
        shop_id,
        provider_code,
        source_account_id,
        purpose,
        approval_status,
        valid_from,
        valid_to
    );

CREATE TABLE IF NOT EXISTS wms.shop_warehouse_scope_review_event (
    review_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope_id uuid NOT NULL
        REFERENCES wms.shop_warehouse_scope(scope_id),
    decision text NOT NULL CHECK (
        decision IN ('approved', 'rejected', 'retired')
    ),
    reviewed_by text NOT NULL CHECK (
        length(btrim(reviewed_by)) BETWEEN 1 AND 200
        AND reviewed_by !~ '[[:cntrl:]]'
    ),
    evidence jsonb NOT NULL CHECK (
        jsonb_typeof(evidence) = 'object'
        AND evidence <> '{}'::jsonb
    ),
    reviewed_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wms_shop_warehouse_scope_review_idx
    ON wms.shop_warehouse_scope_review_event (
        scope_id, reviewed_at DESC, review_event_id DESC
    );

DROP TRIGGER IF EXISTS wms_shop_warehouse_scope_review_append_only
    ON wms.shop_warehouse_scope_review_event;
CREATE TRIGGER wms_shop_warehouse_scope_review_append_only
    BEFORE UPDATE OR DELETE ON wms.shop_warehouse_scope_review_event
    FOR EACH ROW EXECUTE FUNCTION wms.reject_review_event_mutation();

CREATE OR REPLACE VIEW wms.shop_sellable_warehouse_scope AS
SELECT
    scope_id,
    shop_id,
    provider_code,
    source_account_id,
    external_warehouse_id,
    purpose,
    valid_from,
    valid_to,
    reviewed_by,
    reviewed_at
FROM wms.shop_warehouse_scope
WHERE approval_status = 'approved'
  AND purpose = 'sales'
  AND valid_from <= now()
  AND (valid_to IS NULL OR valid_to > now());

COMMENT ON TABLE wms.shop_warehouse_scope IS
    'Explicit shop-to-WMS warehouse scope by sales or return purpose; approval is never inferred from warehouse name.';
COMMENT ON TABLE wms.shop_warehouse_scope_review_event IS
    'Append-only audit history for shop warehouse scope decisions.';
COMMENT ON VIEW wms.shop_sellable_warehouse_scope IS
    'Only currently approved sales-purpose warehouse scopes eligible for sales fulfillment and sales inventory candidates.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '040_wms_shop_warehouse_scope',
    'Scope WMS warehouses to shops for sales and return purposes with explicit approval'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
