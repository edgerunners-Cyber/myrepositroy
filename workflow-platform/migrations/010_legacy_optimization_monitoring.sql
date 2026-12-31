BEGIN;

ALTER TABLE workflow_platform.optimization_experiment
    ALTER COLUMN snapshot_id DROP NOT NULL;
ALTER TABLE workflow_platform.optimization_experiment
    ALTER COLUMN reference_profile_sha256 DROP NOT NULL;
ALTER TABLE workflow_platform.optimization_experiment
    ADD COLUMN IF NOT EXISTS monitor_source text NOT NULL
        DEFAULT 'frozen_snapshot';

ALTER TABLE workflow_platform.optimization_experiment
    DROP CONSTRAINT IF EXISTS optimization_experiment_monitor_source_check;
ALTER TABLE workflow_platform.optimization_experiment
    ADD CONSTRAINT optimization_experiment_monitor_source_check CHECK (
        monitor_source IN (
            'frozen_snapshot',
            'legacy_review_backfill'
        )
        AND (
            (
                monitor_source = 'frozen_snapshot'
                AND snapshot_id IS NOT NULL
                AND reference_profile_sha256 IS NOT NULL
            )
            OR monitor_source = 'legacy_review_backfill'
        )
    );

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
       OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id
       OR NEW.reference_profile_sha256 IS DISTINCT FROM
          OLD.reference_profile_sha256
       OR NEW.monitor_source <> OLD.monitor_source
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

WITH legacy AS (
    SELECT
        request.request_id,
        request.shop_code AS store_code,
        request.plan->'toolPlan'->>'productId' AS product_id,
        request.plan->>'referenceProfileSha256' AS reference_profile_sha256,
        request.plan->>'proposalSha256' AS proposal_sha256,
        request.payload->'current' AS current_body,
        request.plan->'toolPlan'->'body' AS proposed_body,
        review.state AS review_state,
        review.published_at,
        review.finished_at,
        review.created_at AS review_created_at,
        request.created_at AS request_created_at,
        review.review_id
    FROM workflow_platform.optimization_review review
    JOIN workflow_platform.request request
      ON request.request_id = review.request_id
    WHERE review.state IN ('pending', 'published')
      AND request.workflow_code = 'product_link_optimization'
),
normalized AS (
    SELECT
        legacy.*,
        jsonb_build_object(
            'save_mode', 'LISTING',
            'title', COALESCE(current_body->>'title', ''),
            'description', COALESCE(current_body->>'description', ''),
            'search_terms', COALESCE(
                current_body->'searchTerms',
                '[]'::jsonb
            )
        ) AS before_body,
        regexp_replace(
            (
                SELECT source_ref
                FROM workflow_platform.request request
                WHERE request.request_id = legacy.request_id
            ),
            ':' || store_code || ':' || product_id || '$',
            ''
        ) AS round_id
    FROM legacy
)
INSERT INTO workflow_platform.optimization_experiment (
    experiment_id,
    round_id,
    round_number,
    store_code,
    product_id,
    request_id,
    snapshot_id,
    reference_profile_sha256,
    proposal_sha256,
    before_body,
    before_body_sha256,
    proposed_body,
    proposed_body_sha256,
    state,
    created_at,
    updated_at,
    monitor_source
)
SELECT
    gen_random_uuid(),
    round_id,
    1,
    store_code,
    product_id,
    request_id,
    NULL,
    reference_profile_sha256,
    proposal_sha256,
    before_body,
    encode(sha256(convert_to(before_body::text, 'UTF8')), 'hex'),
    proposed_body,
    encode(sha256(convert_to(proposed_body::text, 'UTF8')), 'hex'),
    'planned',
    LEAST(request_created_at, review_created_at),
    LEAST(request_created_at, review_created_at),
    'legacy_review_backfill'
FROM normalized
ON CONFLICT (request_id) DO NOTHING;

UPDATE workflow_platform.optimization_experiment experiment
   SET state = 'submitted',
       updated_at = GREATEST(experiment.updated_at, review.created_at)
  FROM workflow_platform.optimization_review review
 WHERE review.request_id = experiment.request_id
   AND experiment.monitor_source = 'legacy_review_backfill'
   AND experiment.state = 'planned'
   AND review.state = 'pending';

UPDATE workflow_platform.optimization_experiment experiment
   SET state = 'monitoring',
       effective_at = review.published_at,
       updated_at = review.published_at
  FROM workflow_platform.optimization_review review
 WHERE review.request_id = experiment.request_id
   AND experiment.monitor_source = 'legacy_review_backfill'
   AND experiment.state IN ('planned', 'submitted')
   AND review.state = 'published';

COMMENT ON COLUMN workflow_platform.optimization_experiment.monitor_source IS
    'frozen_snapshot for new rounds; legacy_review_backfill preserves exact pre-migration requests and review times.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_010_legacy_optimization_monitoring',
    'Backfill published and pending link optimizations into isolated monitoring experiments'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
