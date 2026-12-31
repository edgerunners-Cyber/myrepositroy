BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.shop_warehouse_selection_event (
    selection_id uuid PRIMARY KEY,
    shop_id text NOT NULL CHECK (
        shop_id ~ '^[0-9]{6,30}$'
    ),
    shop_code text NOT NULL CHECK (
        shop_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    previous_warehouse_id text,
    selected_warehouse_id text NOT NULL CHECK (
        selected_warehouse_id ~ '^[0-9]{1,30}$'
    ),
    selected_warehouse_name text NOT NULL CHECK (
        length(selected_warehouse_name) BETWEEN 1 AND 200
    ),
    selection_source text NOT NULL CHECK (
        selection_source IN (
            'official_default',
            'official_boostware',
            'profile_override'
        )
    ),
    selected_by text NOT NULL CHECK (
        selected_by ~ '^[A-Za-z0-9_.:-]{3,120}$'
    ),
    reason text NOT NULL CHECK (
        length(reason) BETWEEN 3 AND 500
    ),
    candidate_snapshot_sha256 text NOT NULL CHECK (
        candidate_snapshot_sha256 ~ '^[0-9a-f]{64}$'
    ),
    selected_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS shop_warehouse_selection_shop_idx
    ON workflow_platform.shop_warehouse_selection_event (
        shop_code, selected_at DESC, selection_id DESC
    );

CREATE OR REPLACE FUNCTION workflow_platform.reject_shop_warehouse_selection_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'shop warehouse selection events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS shop_warehouse_selection_event_append_only
    ON workflow_platform.shop_warehouse_selection_event;
CREATE TRIGGER shop_warehouse_selection_event_append_only
    BEFORE UPDATE OR DELETE
    ON workflow_platform.shop_warehouse_selection_event
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.reject_shop_warehouse_selection_event_mutation();

COMMENT ON TABLE workflow_platform.shop_warehouse_selection_event IS
    'Append-only provenance for explicit shop warehouse selections.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_012_shop_warehouse_selection_events',
    'Append-only provenance for explicit listing warehouse selections'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
