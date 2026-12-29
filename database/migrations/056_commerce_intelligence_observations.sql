BEGIN;

-- Safe, queryable projections over official product, SKU, video, opportunity,
-- coupon and listing-readiness APIs. Raw responses remain in the immutable
-- object store and meta.api_response. Public opportunity labels are explicitly
-- allowlisted; listing/coupon prose, media URLs, creator identity and other
-- non-allowlisted fields never enter these tables.
CREATE TABLE IF NOT EXISTS core.commerce_entity_observation (
    observation_id bigserial PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    shop_id text NOT NULL,
    domain text NOT NULL CHECK (
        domain IN (
            'product_performance',
            'sku_performance',
            'video_performance',
            'video_overview',
            'opportunity',
            'coupon',
            'listing_prerequisite'
        )
    ),
    entity_id text NOT NULL,
    related_id text NOT NULL DEFAULT '',
    window_start date,
    window_end date,
    scope text NOT NULL DEFAULT '',
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL CHECK (
        source_object_sha256 ~ '^[0-9a-f]{64}$'
    ),
    run_id uuid NOT NULL,
    observed_at timestamptz NOT NULL,
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    metrics jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(metrics) = 'object'
    ),
    context jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(context) = 'object'
    )
);

ALTER TABLE core.commerce_entity_observation
    ADD COLUMN IF NOT EXISTS fetched_at timestamptz;
UPDATE core.commerce_entity_observation
   SET fetched_at = observed_at
 WHERE fetched_at IS NULL;
ALTER TABLE core.commerce_entity_observation
    ALTER COLUMN fetched_at SET NOT NULL;
ALTER TABLE core.commerce_entity_observation
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- PostgreSQL UNIQUE cannot use expressions in a table constraint. Keep the
-- natural uniqueness guarantee in an index that treats an open window as ''.
CREATE UNIQUE INDEX IF NOT EXISTS commerce_entity_observation_identity_idx
    ON core.commerce_entity_observation (
        region,
        shop_id,
        domain,
        entity_id,
        related_id,
        scope,
        COALESCE(window_start, DATE '1900-01-01'),
        COALESCE(window_end, DATE '1900-01-01'),
        record_hash
    );

CREATE INDEX IF NOT EXISTS commerce_entity_observation_lookup_idx
    ON core.commerce_entity_observation (
        region, shop_id, domain, observed_at DESC
    );

CREATE TABLE IF NOT EXISTS core.commerce_metric_fact (
    metric_fact_id bigserial PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    shop_id text NOT NULL,
    domain text NOT NULL,
    entity_id text NOT NULL,
    related_id text NOT NULL DEFAULT '',
    window_start date,
    window_end date,
    scope text NOT NULL DEFAULT '',
    metric_path text NOT NULL,
    metric_value text NOT NULL,
    value_kind text NOT NULL CHECK (
        value_kind IN ('number', 'boolean', 'string')
    ),
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL CHECK (
        source_object_sha256 ~ '^[0-9a-f]{64}$'
    ),
    run_id uuid NOT NULL,
    observed_at timestamptz NOT NULL,
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        region,
        shop_id,
        domain,
        entity_id,
        related_id,
        scope,
        record_hash,
        metric_path
    )
);

ALTER TABLE core.commerce_metric_fact
    ADD COLUMN IF NOT EXISTS fetched_at timestamptz;
UPDATE core.commerce_metric_fact
   SET fetched_at = observed_at
 WHERE fetched_at IS NULL;
ALTER TABLE core.commerce_metric_fact
    ALTER COLUMN fetched_at SET NOT NULL;
ALTER TABLE core.commerce_metric_fact
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS commerce_metric_fact_lookup_idx
    ON core.commerce_metric_fact (
        region, shop_id, domain, window_start, window_end, metric_path
    );

CREATE TABLE IF NOT EXISTS core.product_diagnosis_observation (
    diagnosis_id bigserial PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    shop_id text NOT NULL,
    product_id text NOT NULL,
    field text,
    issue_code text,
    quality_tier text,
    current_tier text,
    remaining_recommendations integer,
    suggestion_counts jsonb NOT NULL DEFAULT
        '{"seo_words":0,"smart_texts":0,"images":0}'::jsonb CHECK (
            jsonb_typeof(suggestion_counts) = 'object'
        ),
    diagnosis_key text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL CHECK (
        source_object_sha256 ~ '^[0-9a-f]{64}$'
    ),
    run_id uuid NOT NULL,
    observed_at timestamptz NOT NULL,
    fetched_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        region,
        shop_id,
        product_id,
        record_hash,
        diagnosis_key
    )
);

ALTER TABLE core.product_diagnosis_observation
    ADD COLUMN IF NOT EXISTS suggestion_counts jsonb NOT NULL DEFAULT
        '{"seo_words":0,"smart_texts":0,"images":0}'::jsonb;
ALTER TABLE core.product_diagnosis_observation
    ADD COLUMN IF NOT EXISTS fetched_at timestamptz;
UPDATE core.product_diagnosis_observation
   SET fetched_at = observed_at
 WHERE fetched_at IS NULL;
ALTER TABLE core.product_diagnosis_observation
    ALTER COLUMN fetched_at SET NOT NULL;
ALTER TABLE core.product_diagnosis_observation
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS product_diagnosis_lookup_idx
    ON core.product_diagnosis_observation (
        region, shop_id, product_id, observed_at DESC
    );

CREATE OR REPLACE VIEW core.commerce_entity_observation_integrity_v1 AS
SELECT observation_id,
       region,
       shop_id,
       domain,
       entity_id,
       related_id,
       window_start,
       window_end,
       scope,
       record_hash,
       source_object_sha256,
       run_id,
       observed_at,
       fetched_at,
       created_at,
       metrics,
       context,
       jsonb_build_object(
           'domain', domain,
           'entity_id', entity_id,
           'related_id', related_id,
           'scope', scope,
           'window_start', window_start,
           'window_end', window_end,
           'metrics', metrics,
           'context', context
       ) AS payload
  FROM core.commerce_entity_observation;

CREATE OR REPLACE VIEW core.product_diagnosis_observation_integrity_v1 AS
SELECT diagnosis_id,
       region,
       shop_id,
       product_id,
       field,
       issue_code,
       quality_tier,
       current_tier,
       remaining_recommendations,
       suggestion_counts,
       diagnosis_key,
       record_hash,
       source_object_sha256,
       run_id,
       observed_at,
       fetched_at,
       created_at,
       jsonb_build_object(
           'product_id', product_id,
           'field', field,
           'issue_code', issue_code,
           'quality_tier', quality_tier,
           'current_tier', current_tier,
           'remaining_recommendations', remaining_recommendations,
           'suggestion_counts', suggestion_counts,
           'diagnosis_key', diagnosis_key
       ) AS payload
  FROM core.product_diagnosis_observation;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '056_commerce_intelligence_observations',
    'Safe product, SKU, video, demand, coupon and diagnosis observations'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
