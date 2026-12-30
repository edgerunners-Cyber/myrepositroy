BEGIN;

ALTER TABLE workflow_platform.request
    DROP CONSTRAINT IF EXISTS workflow_store_context_required;
ALTER TABLE workflow_platform.request
    ADD CONSTRAINT workflow_store_context_required CHECK (
        (
            node_code !~ '^(listing|tap)\.'
            AND shop_code IS NULL
        )
        OR (
            node_code ~ '^(listing|tap)\.'
            AND shop_code IS NOT NULL
        )
        OR node_code ~ '^internal\.'
    );

CREATE OR REPLACE FUNCTION workflow_platform.normalize_sku_key(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
    SELECT upper(normalize(btrim(value), NFKC))
$$;

CREATE TABLE IF NOT EXISTS workflow_platform.sku_identity_owner (
    owner_domain text NOT NULL CHECK (
        owner_domain IN (
            'tiktok_shop', 'wms_item', 'wms_identifier', 'wms_mapping'
        )
    ),
    owner_ref text NOT NULL CHECK (
        length(owner_ref) BETWEEN 3 AND 500
        AND owner_ref !~* '://'
    ),
    sku_key text NOT NULL CHECK (
        length(sku_key) BETWEEN 1 AND 200
        AND sku_key = upper(sku_key)
    ),
    display_sku text NOT NULL CHECK (
        length(display_sku) BETWEEN 1 AND 500
    ),
    first_observed_at timestamptz NOT NULL,
    last_observed_at timestamptz NOT NULL,
    PRIMARY KEY (owner_domain, owner_ref, sku_key)
);

CREATE INDEX IF NOT EXISTS sku_identity_owner_key_idx
    ON workflow_platform.sku_identity_owner (sku_key, owner_domain, owner_ref);

CREATE TABLE IF NOT EXISTS workflow_platform.sku_identity (
    sku_key text PRIMARY KEY CHECK (
        length(sku_key) BETWEEN 1 AND 200
        AND sku_key = upper(sku_key)
    ),
    display_sku text NOT NULL CHECK (
        length(display_sku) BETWEEN 1 AND 500
    ),
    state text NOT NULL CHECK (
        state IN (
            'observed_unique', 'observed_conflict',
            'reserved', 'bound', 'retired'
        )
    ),
    owner_count integer NOT NULL DEFAULT 0 CHECK (
        owner_count BETWEEN 0 AND 1000000
    ),
    reservation_owner text UNIQUE CHECK (
        reservation_owner IS NULL
        OR reservation_owner ~ '^sku-reservation:[A-Za-z0-9-]{8,80}:[0-9]{1,6}$'
    ),
    reserved_shop_code text,
    reserved_product_name text,
    bound_product_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (state IN ('observed_unique', 'observed_conflict')
            AND owner_count >= 1
            AND reservation_owner IS NULL
            AND reserved_shop_code IS NULL
            AND reserved_product_name IS NULL
            AND bound_product_id IS NULL)
        OR (state IN ('reserved', 'retired')
            AND owner_count = 0
            AND reservation_owner IS NOT NULL
            AND reserved_shop_code IS NOT NULL
            AND reserved_product_name IS NOT NULL
            AND bound_product_id IS NULL)
        OR (state = 'bound'
            AND owner_count = 0
            AND reservation_owner IS NOT NULL
            AND reserved_shop_code IS NOT NULL
            AND reserved_product_name IS NOT NULL
            AND bound_product_id ~ '^[0-9]{1,30}$')
    )
);

CREATE INDEX IF NOT EXISTS sku_identity_state_idx
    ON workflow_platform.sku_identity (state, updated_at);

CREATE TABLE IF NOT EXISTS workflow_platform.sku_identity_event (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku_key text NOT NULL
        REFERENCES workflow_platform.sku_identity(sku_key),
    event_code text NOT NULL CHECK (
        event_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
    ),
    from_state text,
    to_state text NOT NULL,
    reservation_owner text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sku_identity_event_key_idx
    ON workflow_platform.sku_identity_event (sku_key, event_id);

CREATE OR REPLACE VIEW workflow_platform.sku_identity_observation AS
WITH sources AS (
    SELECT
        'tiktok_shop'::text AS owner_domain,
        concat_ws(':', shop_id, product_id, sku_id) AS owner_ref,
        workflow_platform.normalize_sku_key(seller_sku) AS sku_key,
        btrim(seller_sku) AS display_sku,
        fetched_at
    FROM core.product_sku_snapshot
    WHERE length(btrim(COALESCE(seller_sku, ''))) BETWEEN 1 AND 500
      AND length(workflow_platform.normalize_sku_key(seller_sku)) <= 200

    UNION ALL

    SELECT
        'wms_item'::text,
        concat_ws(
            ':', source.provider_code, source.source_account_id::text,
            source.external_product_id, source.external_sku
        ),
        workflow_platform.normalize_sku_key(identifier.identifier_value),
        btrim(identifier.identifier_value),
        source.fetched_at
    FROM wms.item_identifier identifier
    JOIN wms.item_source_record source
      ON source.observation_id = identifier.item_source_observation_id
    WHERE identifier.identifier_type IN ('sku', 'merchant_code', 'central_code')
      AND length(btrim(COALESCE(identifier.identifier_value, ''))) BETWEEN 1 AND 500
      AND length(
          workflow_platform.normalize_sku_key(identifier.identifier_value)
      ) <= 200

    UNION ALL

    SELECT
        'wms_item'::text,
        concat_ws(
            ':', provider_code,
            source_account_id::text, external_product_id, external_sku
        ),
        workflow_platform.normalize_sku_key(external_sku),
        btrim(external_sku),
        created_at
    FROM wms.channel_catalog_mapping
    WHERE length(btrim(COALESCE(external_sku, ''))) BETWEEN 1 AND 500
      AND length(workflow_platform.normalize_sku_key(external_sku)) <= 200

    UNION ALL

    SELECT
        'wms_item'::text,
        concat_ws(
            ':', provider_code, source_account_id::text,
            external_product_id, external_sku
        ),
        workflow_platform.normalize_sku_key(external_sku),
        btrim(external_sku),
        fetched_at
    FROM wms.item_source_record
    WHERE length(btrim(COALESCE(external_sku, ''))) BETWEEN 1 AND 500
      AND length(workflow_platform.normalize_sku_key(external_sku)) <= 200
)
SELECT
    owner_domain,
    owner_ref,
    sku_key,
    min(display_sku) AS display_sku,
    min(fetched_at) AS first_observed_at,
    max(fetched_at) AS last_observed_at
FROM sources
GROUP BY owner_domain, owner_ref, sku_key;

CREATE OR REPLACE FUNCTION workflow_platform.guard_sku_identity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'global SKU identities cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state NOT IN (
            'observed_unique', 'observed_conflict', 'reserved'
        ) THEN
            RAISE EXCEPTION 'global SKU identity must begin observed or reserved';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.sku_key <> OLD.sku_key THEN
        RAISE EXCEPTION 'global SKU key is immutable';
    END IF;
    IF OLD.state IN ('observed_unique', 'observed_conflict') THEN
        IF NEW.reservation_owner IS NOT NULL
           OR NEW.reserved_shop_code IS NOT NULL
           OR NEW.reserved_product_name IS NOT NULL
           OR NEW.bound_product_id IS NOT NULL
           OR NEW.state NOT IN ('observed_unique', 'observed_conflict') THEN
            RAISE EXCEPTION 'observed global SKU identity cannot be repurposed';
        END IF;
        RETURN NEW;
    END IF;
    IF NOT (
        (OLD.state = 'reserved' AND NEW.state IN ('bound', 'retired'))
        OR (OLD.state = 'bound' AND NEW.state = 'retired')
        OR NEW.state = OLD.state
    ) THEN
        RAISE EXCEPTION 'global SKU identity transition invalid';
    END IF;
    IF NEW.reservation_owner IS DISTINCT FROM OLD.reservation_owner
       OR NEW.reserved_shop_code IS DISTINCT FROM OLD.reserved_shop_code
       OR NEW.reserved_product_name IS DISTINCT FROM OLD.reserved_product_name THEN
        RAISE EXCEPTION 'global SKU reservation binding is immutable';
    END IF;
    IF OLD.state = 'reserved' AND NEW.state = 'bound'
       AND NEW.bound_product_id IS NULL THEN
        RAISE EXCEPTION 'bound global SKU requires product id';
    END IF;
    IF OLD.bound_product_id IS NOT NULL
       AND NEW.bound_product_id IS DISTINCT FROM OLD.bound_product_id THEN
        RAISE EXCEPTION 'global SKU product binding is immutable';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'global SKU timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_sku_identity_guard
    ON workflow_platform.sku_identity;
CREATE TRIGGER workflow_sku_identity_guard
    BEFORE INSERT OR UPDATE OR DELETE ON workflow_platform.sku_identity
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.guard_sku_identity();

CREATE OR REPLACE FUNCTION workflow_platform.audit_sku_identity_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO workflow_platform.sku_identity_event (
        sku_key, event_code, from_state, to_state, reservation_owner
    )
    VALUES (
        NEW.sku_key,
        CASE
            WHEN TG_OP = 'INSERT' THEN 'SKU_IDENTITY_CREATED'
            ELSE 'SKU_IDENTITY_' || upper(NEW.state)
        END,
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END,
        NEW.state,
        NEW.reservation_owner
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_sku_identity_audit
    ON workflow_platform.sku_identity;
CREATE TRIGGER workflow_sku_identity_audit
    AFTER INSERT OR UPDATE OF state ON workflow_platform.sku_identity
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.audit_sku_identity_event();

CREATE OR REPLACE FUNCTION workflow_platform.reject_sku_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'global SKU identity events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_sku_identity_event_append_only
    ON workflow_platform.sku_identity_event;
CREATE TRIGGER workflow_sku_identity_event_append_only
    BEFORE UPDATE OR DELETE ON workflow_platform.sku_identity_event
    FOR EACH ROW EXECUTE FUNCTION workflow_platform.reject_sku_event_mutation();

INSERT INTO workflow_platform.sku_identity_owner (
    owner_domain,
    owner_ref,
    sku_key,
    display_sku,
    first_observed_at,
    last_observed_at
)
SELECT
    owner_domain,
    owner_ref,
    sku_key,
    display_sku,
    first_observed_at,
    last_observed_at
FROM workflow_platform.sku_identity_observation
ON CONFLICT (owner_domain, owner_ref, sku_key) DO UPDATE
SET
    display_sku = EXCLUDED.display_sku,
    first_observed_at = LEAST(
        workflow_platform.sku_identity_owner.first_observed_at,
        EXCLUDED.first_observed_at
    ),
    last_observed_at = GREATEST(
        workflow_platform.sku_identity_owner.last_observed_at,
        EXCLUDED.last_observed_at
    );

DELETE FROM workflow_platform.sku_identity_owner
WHERE owner_domain NOT IN ('tiktok_shop', 'wms_item');

INSERT INTO workflow_platform.sku_identity (
    sku_key,
    display_sku,
    state,
    owner_count,
    created_at,
    updated_at
)
SELECT
    grouped.sku_key,
    grouped.display_sku,
    CASE
        WHEN grouped.tiktok_owners <= 1 AND grouped.wms_owners <= 1
            THEN 'observed_unique'
        ELSE 'observed_conflict'
    END,
    grouped.owner_count,
    grouped.first_observed_at,
    grouped.last_observed_at
FROM (
    SELECT
        sku_key,
        min(display_sku) AS display_sku,
        count(*)::int AS owner_count,
        count(*) FILTER (WHERE owner_domain = 'tiktok_shop')::int
            AS tiktok_owners,
        count(*) FILTER (WHERE owner_domain = 'wms_item')::int
            AS wms_owners,
        min(first_observed_at) AS first_observed_at,
        max(last_observed_at) AS last_observed_at
    FROM workflow_platform.sku_identity_owner
    GROUP BY sku_key
) grouped
ON CONFLICT (sku_key) DO UPDATE
SET
    display_sku = EXCLUDED.display_sku,
    state = EXCLUDED.state,
    owner_count = EXCLUDED.owner_count,
    updated_at = EXCLUDED.updated_at
WHERE workflow_platform.sku_identity.reservation_owner IS NULL;

COMMENT ON TABLE workflow_platform.sku_identity IS
    'Permanent global SKU namespace. Every generated seller_sku is reserved before send and can never be reused across stores, products, providers or history.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_004_global_sku_identity',
    'Permanent global SKU namespace, observed owner conflicts and reservation/binding audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
