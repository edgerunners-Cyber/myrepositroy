BEGIN;

CREATE TABLE IF NOT EXISTS workflow_platform.optimization_decision (
    decision_id uuid PRIMARY KEY,
    experiment_id uuid NOT NULL
        REFERENCES workflow_platform.optimization_experiment(experiment_id),
    checkpoint_day integer NOT NULL CHECK (
        checkpoint_day IN (7, 14, 21, 30)
    ),
    baseline_measurement_id bigint NOT NULL
        REFERENCES workflow_platform.optimization_measurement(measurement_id),
    current_measurement_id bigint NOT NULL
        REFERENCES workflow_platform.optimization_measurement(measurement_id),
    decision text NOT NULL CHECK (
        decision IN ('improved', 'no_effect', 'inconclusive', 'worse')
    ),
    action text NOT NULL CHECK (
        action IN ('hold', 'reoptimize', 'manual_review')
    ),
    basis jsonb NOT NULL CHECK (
        jsonb_typeof(basis) = 'object'
    ),
    basis_sha256 text NOT NULL CHECK (
        basis_sha256 ~ '^[0-9a-f]{64}$'
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (
        experiment_id,
        checkpoint_day,
        baseline_measurement_id,
        current_measurement_id
    ),
    CHECK (
        (decision IN ('no_effect', 'worse')
            AND action = 'reoptimize')
        OR (decision = 'improved'
            AND action = 'hold')
        OR (decision = 'inconclusive'
            AND action = 'manual_review')
    )
);

CREATE INDEX IF NOT EXISTS optimization_decision_experiment_idx
    ON workflow_platform.optimization_decision (
        experiment_id, checkpoint_day, decision_id DESC
    );

CREATE OR REPLACE FUNCTION workflow_platform.reject_optimization_decision_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'optimization decisions are append-only';
END;
$$;

DROP TRIGGER IF EXISTS workflow_optimization_decision_append_only
    ON workflow_platform.optimization_decision;
CREATE TRIGGER workflow_optimization_decision_append_only
    BEFORE UPDATE OR DELETE
    ON workflow_platform.optimization_decision
    FOR EACH ROW EXECUTE FUNCTION
    workflow_platform.reject_optimization_decision_mutation();

COMMENT ON TABLE workflow_platform.optimization_decision IS
    'Append-only seven-day optimization decisions bound to exact baseline and current measurements.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'workflow_platform_011_optimization_decisions',
    'Append-only optimization measurement decisions and actions'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
