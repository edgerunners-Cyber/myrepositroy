BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_reference_snapshot (
    snapshot_id uuid PRIMARY KEY,
    round_id text NOT NULL CHECK (
        round_id ~ '^[A-Za-z0-9_.:-]{8,120}$'
    ),
    store_code text NOT NULL CHECK (
        store_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    market text NOT NULL CHECK (
        market ~ '^[A-Z]{2}$'
    ),
    category_id text NOT NULL CHECK (
        category_id ~ '^[0-9]{1,30}$'
    ),
    time_slot text NOT NULL CHECK (
        time_slot IN ('1D', '7D', '30D')
    ),
    currency text NOT NULL CHECK (
        currency IN ('USD', 'LOCAL')
    ),
    signal_type text NOT NULL CHECK (
        signal_type ~ '^[A-Za-z0-9_.:-]{3,120}$'
    ),
    reference_date date NOT NULL,
    profile_sha256 text NOT NULL CHECK (
        profile_sha256 ~ '^[0-9a-f]{64}$'
    ),
    profile jsonb NOT NULL CHECK (
        jsonb_typeof(profile) = 'object'
        AND profile->>'profileSha256' = profile_sha256
        AND profile->>'rawReferenceTextRetained' = 'false'
    ),
    captured_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (round_id, store_code, category_id)
);

CREATE INDEX IF NOT EXISTS optimization_reference_snapshot_round_idx
    ON workflow_platform.optimization_reference_snapshot (
        round_id, store_code, category_id
    );

CREATE OR REPLACE FUNCTION
workflow_platform.reject_optimization_reference_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'optimization reference snapshots are immutable';
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_reference_snapshot_immutable
    ON workflow_platform.optimization_reference_snapshot;
CREATE TRIGGER workflow_optimization_reference_snapshot_immutable
    BEFORE UPDATE OR DELETE
    ON workflow_platform.optimization_reference_snapshot
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.reject_optimization_reference_snapshot_mutation();

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_experiment (
    experiment_id uuid PRIMARY KEY,
    round_id text NOT NULL CHECK (
        round_id ~ '^[A-Za-z0-9_.:-]{8,120}$'
    ),
    round_number integer NOT NULL CHECK (
        round_number BETWEEN 1 AND 1000000
    ),
    store_code text NOT NULL CHECK (
        store_code ~ '^[A-Z0-9_-]{3,64}$'
    ),
    product_id text NOT NULL CHECK (
        product_id ~ '^[0-9]{1,30}$'
    ),
    request_id uuid NOT NULL UNIQUE
        REFERENCES workflow_platform.request(request_id),
    snapshot_id uuid NOT NULL
        REFERENCES workflow_platform.optimization_reference_snapshot(snapshot_id),
    reference_profile_sha256 text NOT NULL CHECK (
        reference_profile_sha256 ~ '^[0-9a-f]{64}$'
    ),
    proposal_sha256 text NOT NULL CHECK (
        proposal_sha256 ~ '^[0-9a-f]{64}$'
    ),
    before_body jsonb NOT NULL CHECK (
        jsonb_typeof(before_body) = 'object'
    ),
    before_body_sha256 text NOT NULL CHECK (
        before_body_sha256 ~ '^[0-9a-f]{64}$'
    ),
    proposed_body jsonb NOT NULL CHECK (
        jsonb_typeof(proposed_body) = 'object'
    ),
    proposed_body_sha256 text NOT NULL CHECK (
        proposed_body_sha256 ~ '^[0-9a-f]{64}$'
    ),
    state text NOT NULL DEFAULT 'planned' CHECK (
        state IN ('planned', 'submitted', 'monitoring', 'closed', 'blocked')
    ),
    outcome text CHECK (
        outcome IS NULL
        OR outcome IN ('improved', 'no_effect', 'worse')
    ),
    effective_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (round_id, store_code, product_id),
    CHECK (
        (state IN ('planned', 'submitted')
            AND outcome IS NULL
            AND effective_at IS NULL)
        OR (state = 'monitoring'
            AND outcome IS NULL
            AND effective_at IS NOT NULL)
        OR (state = 'blocked'
            AND outcome IS NULL)
        OR (state = 'closed'
            AND outcome IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS optimization_experiment_one_active_product_idx
    ON workflow_platform.optimization_experiment (store_code, product_id)
    WHERE state IN ('planned', 'submitted', 'monitoring');

CREATE INDEX IF NOT EXISTS optimization_experiment_round_idx
    ON workflow_platform.optimization_experiment (
        round_id, store_code, state, product_id
    );

CREATE INDEX IF NOT EXISTS optimization_experiment_request_idx
    ON workflow_platform.optimization_experiment (request_id);

CREATE OR REPLACE FUNCTION workflow_platform.guard_optimization_experiment()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'optimization experiments cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'planned' OR NEW.outcome IS NOT NULL
           OR NEW.effective_at IS NOT NULL THEN
            RAISE EXCEPTION 'optimization experiment must begin planned';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.experiment_id <> OLD.experiment_id
       OR NEW.round_id <> OLD.round_id
       OR NEW.round_number <> OLD.round_number
       OR NEW.store_code <> OLD.store_code
       OR NEW.product_id <> OLD.product_id
       OR NEW.request_id <> OLD.request_id
       OR NEW.snapshot_id <> OLD.snapshot_id
       OR NEW.reference_profile_sha256 <> OLD.reference_profile_sha256
       OR NEW.proposal_sha256 <> OLD.proposal_sha256
       OR NEW.before_body IS DISTINCT FROM OLD.before_body
       OR NEW.before_body_sha256 <> OLD.before_body_sha256
       OR NEW.proposed_body IS DISTINCT FROM OLD.proposed_body
       OR NEW.proposed_body_sha256 <> OLD.proposed_body_sha256
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'optimization experiment binding is immutable';
    END IF;
    IF OLD.state IN ('closed', 'blocked') THEN
        RAISE EXCEPTION 'terminal optimization experiment is immutable';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
        (OLD.state = 'planned'
            AND NEW.state IN ('submitted', 'monitoring', 'blocked'))
        OR (OLD.state = 'submitted'
            AND NEW.state IN ('monitoring', 'blocked'))
        OR (OLD.state = 'monitoring'
            AND NEW.state = 'closed')
    ) THEN
        RAISE EXCEPTION 'optimization experiment transition invalid';
    END IF;
    IF NEW.state = 'monitoring' AND NEW.effective_at IS NULL THEN
        RAISE EXCEPTION 'monitoring experiment requires effective time';
    END IF;
    IF NEW.state = 'closed' AND NEW.outcome IS NULL THEN
        RAISE EXCEPTION 'closed experiment requires outcome';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
        RAISE EXCEPTION 'optimization experiment timestamp moved backwards';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_experiment_guard
    ON workflow_platform.optimization_experiment;
CREATE TRIGGER workflow_optimization_experiment_guard
    BEFORE INSERT OR UPDATE OR DELETE
    ON workflow_platform.optimization_experiment
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.guard_optimization_experiment();

CREATE OR REPLACE FUNCTION
workflow_platform.sync_optimization_experiment_review()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.state = 'published' THEN
        UPDATE workflow_platform.optimization_experiment
           SET state = 'monitoring',
               effective_at = NEW.published_at,
               updated_at = NEW.published_at
         WHERE request_id = NEW.request_id
           AND state IN ('planned', 'submitted');
    ELSIF NEW.state IN ('rejected', 'expired') THEN
        UPDATE workflow_platform.optimization_experiment
           SET state = 'blocked',
               updated_at = NEW.finished_at
         WHERE request_id = NEW.request_id
           AND state IN ('planned', 'submitted');
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_experiment_review_sync
    ON workflow_platform.optimization_review;
CREATE TRIGGER workflow_optimization_experiment_review_sync
    AFTER UPDATE OF state
    ON workflow_platform.optimization_review
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.sync_optimization_experiment_review();

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_measurement (
    measurement_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    experiment_id uuid NOT NULL
        REFERENCES workflow_platform.optimization_experiment(experiment_id),
    checkpoint_day integer NOT NULL CHECK (
        checkpoint_day BETWEEN 0 AND 365
    ),
    window_start date NOT NULL,
    window_end date NOT NULL,
    source_watermark timestamptz NOT NULL,
    sample_state text NOT NULL CHECK (
        sample_state IN ('complete', 'partial', 'unavailable')
    ),
    metrics jsonb NOT NULL CHECK (
        jsonb_typeof(metrics) = 'object'
    ),
    metrics_sha256 text NOT NULL CHECK (
        metrics_sha256 ~ '^[0-9a-f]{64}$'
    ),
    quality_flags text[] NOT NULL DEFAULT ARRAY[]::text[],
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (window_end >= window_start)
);

CREATE INDEX IF NOT EXISTS optimization_measurement_experiment_idx
    ON workflow_platform.optimization_measurement (
        experiment_id, checkpoint_day, measurement_id DESC
    );

CREATE OR REPLACE FUNCTION workflow_platform.reject_optimization_measurement_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'optimization measurements are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_measurement_append_only
    ON workflow_platform.optimization_measurement;
CREATE TRIGGER workflow_optimization_measurement_append_only
    BEFORE UPDATE OR DELETE
    ON workflow_platform.optimization_measurement
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.reject_optimization_measurement_mutation();

COMMENT ON TABLE workflow_platform.optimization_reference_snapshot IS
    'One immutable official-market blueprint snapshot per optimization round, store and category.';
COMMENT ON TABLE workflow_platform.optimization_experiment IS
    'Per-product optimization experiment bound to one frozen reference snapshot and exact before/after bodies.';
COMMENT ON TABLE workflow_platform.optimization_measurement IS
    'Append-only D0/D7/D14/D21/D30 measurements isolated by optimization experiment.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_009_optimization_experiments',
    'Round-frozen market blueprints and isolated product optimization measurements'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
