BEGIN;

CREATE TABLE IF NOT EXISTS ad_workflow.plan_review (
    plan_id text PRIMARY KEY
        REFERENCES ad_workflow.plan(plan_id),
    plan_sha256 char(64) NOT NULL CHECK (
        plan_sha256 ~ '^[0-9a-f]{64}$'
    ),
    decision text NOT NULL CHECK (
        decision IN ('changes_requested', 'rejected')
    ),
    reviewer_member_id uuid NOT NULL,
    comment text NOT NULL CHECK (
        length(trim(comment)) BETWEEN 1 AND 2000
    ),
    requested_changes jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(requested_changes) = 'object'
    ),
    replacement_plan_id text
        REFERENCES ad_workflow.plan(plan_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        decision = 'changes_requested'
        OR replacement_plan_id IS NULL
    )
);

CREATE INDEX IF NOT EXISTS ads_workflow_plan_review_created_idx
    ON ad_workflow.plan_review (created_at DESC, plan_id);
CREATE INDEX IF NOT EXISTS ads_workflow_plan_review_reviewer_idx
    ON ad_workflow.plan_review (reviewer_member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ads_workflow_plan_review_replacement_idx
    ON ad_workflow.plan_review (replacement_plan_id)
    WHERE replacement_plan_id IS NOT NULL;

COMMENT ON TABLE ad_workflow.plan_review IS
    'Immutable negative review decisions for Ads plans; changes create a replacement draft plan and never mutate the original exact plan.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '066_ad_workflow_plan_review',
    'Ads plan review, changes requested, replacement draft linkage and rejection audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
