BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.listing_presale_renewal (
    renewal_id uuid PRIMARY KEY,
    store_code text NOT NULL CHECK (
        store_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    product_id text NOT NULL CHECK (
        product_id ~ '^[0-9]{1,30}$'
    ),
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    duration_days integer NOT NULL CHECK (
        duration_days BETWEEN 3 AND 30
    ),
    sku_count integer NOT NULL CHECK (
        sku_count BETWEEN 1 AND 100
    ),
    state text NOT NULL DEFAULT 'active' CHECK (
        state IN ('active', 'stopped')
    ),
    cycle_started_at timestamptz NOT NULL,
    next_due_at timestamptz NOT NULL,
    last_confirmed_at timestamptz,
    stop_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_code, product_id),
    CHECK (
        (state = 'active' AND stop_reason IS NULL)
        OR (state = 'stopped' AND stop_reason IS NOT NULL)
    ),
    CHECK (next_due_at > cycle_started_at)
);

CREATE INDEX IF NOT EXISTS listing_presale_renewal_due_idx
    ON workflow_platform.listing_presale_renewal (next_due_at, renewal_id)
    WHERE state = 'active';

CREATE TABLE IF NOT EXISTS workflow_platform.listing_presale_renewal_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    renewal_id uuid NOT NULL
        REFERENCES workflow_platform.listing_presale_renewal(renewal_id),
    event_code text NOT NULL CHECK (
        event_code IN (
            'created',
            'manual_renewal_confirmed',
            'stopped'
        )
    ),
    previous_due_at timestamptz,
    next_due_at timestamptz,
    actor text NOT NULL CHECK (
        actor ~ '^[A-Za-z0-9_.:-]{3,120}$'
    ),
    reason text NOT NULL CHECK (
        length(reason) BETWEEN 3 AND 500
    ),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS listing_presale_renewal_event_idx
    ON workflow_platform.listing_presale_renewal_event (
        renewal_id, event_id
    );

CREATE OR REPLACE FUNCTION workflow_platform.guard_listing_presale_renewal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'listing presale renewals cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'active' OR NEW.next_due_at <= NEW.cycle_started_at THEN
            RAISE EXCEPTION 'listing presale renewal must begin active';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.renewal_id <> OLD.renewal_id
       OR NEW.store_code <> OLD.store_code
       OR NEW.product_id <> OLD.product_id
       OR NEW.request_id <> OLD.request_id
       OR NEW.duration_days <> OLD.duration_days
       OR NEW.sku_count <> OLD.sku_count
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'listing presale renewal identity is immutable';
    END IF;
    IF OLD.state = 'stopped' THEN
        RAISE EXCEPTION 'stopped listing presale renewal is immutable';
    END IF;
    IF NEW.next_due_at < OLD.next_due_at THEN
        RAISE EXCEPTION 'listing presale next due moved backwards';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'listing presale timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS listing_presale_renewal_guard
    ON workflow_platform.listing_presale_renewal;
CREATE TRIGGER listing_presale_renewal_guard
    BEFORE INSERT OR UPDATE OR DELETE
    ON workflow_platform.listing_presale_renewal
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.guard_listing_presale_renewal();

CREATE OR REPLACE FUNCTION workflow_platform.reject_listing_presale_renewal_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'listing presale renewal events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS listing_presale_renewal_event_append_only
    ON workflow_platform.listing_presale_renewal_event;
CREATE TRIGGER listing_presale_renewal_event_append_only
    BEFORE UPDATE OR DELETE
    ON workflow_platform.listing_presale_renewal_event
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.reject_listing_presale_renewal_event_mutation();

COMMENT ON TABLE workflow_platform.listing_presale_renewal IS
    'Manual monthly presale renewal schedule for products created through the listing workflow.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_013_listing_presale_renewals',
    'Track manual monthly presale renewals without unsafe online presale edits'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
