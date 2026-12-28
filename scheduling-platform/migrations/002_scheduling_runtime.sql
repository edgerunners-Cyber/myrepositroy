BEGIN;

ALTER TABLE scheduling_platform.task_run
    DROP CONSTRAINT IF EXISTS task_run_status_check;

ALTER TABLE scheduling_platform.task_run
    ADD CONSTRAINT task_run_status_check CHECK (
        status IN (
            'running', 'succeeded', 'partial', 'failed', 'blocked',
            'skipped_overlap', 'outcome_unknown'
        )
    );

CREATE TABLE IF NOT EXISTS scheduling_platform.task_schedule (
    task_id text PRIMARY KEY CHECK (
        task_id ~ '^[a-z][a-z0-9_.-]{2,119}$'
    ),
    catalog_version text NOT NULL
        REFERENCES scheduling_platform.task_catalog_release(catalog_version),
    connector_id text NOT NULL CHECK (
        connector_id ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    capability_id text NOT NULL CHECK (
        capability_id ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    dataset text NOT NULL CHECK (
        dataset ~ '^[a-z][a-z0-9_.-]{1,119}$'
    ),
    catalog_state text NOT NULL CHECK (
        catalog_state IN ('enabled', 'blocked', 'planned')
    ),
    runtime_state text NOT NULL CHECK (
        runtime_state IN (
            'scheduled', 'running', 'backoff', 'blocked', 'outcome_unknown'
        )
    ),
    interval_minutes integer NOT NULL CHECK (
        interval_minutes BETWEEN 5 AND 10080
    ),
    lease_seconds integer NOT NULL CHECK (
        lease_seconds BETWEEN 300 AND 3600
    ),
    maximum_attempts integer NOT NULL CHECK (maximum_attempts BETWEEN 1 AND 3),
    backoff_base_seconds integer NOT NULL CHECK (
        backoff_base_seconds BETWEEN 1 AND 3600
    ),
    backoff_maximum_seconds integer NOT NULL CHECK (
        backoff_maximum_seconds BETWEEN backoff_base_seconds AND 86400
    ),
    next_due_at timestamptz,
    last_due_at timestamptz,
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 3),
    lease_token uuid,
    lease_owner text,
    lease_expires_at timestamptz,
    last_heartbeat_at timestamptz,
    active_run_id uuid REFERENCES scheduling_platform.task_run(run_id),
    last_status text CHECK (
        last_status IS NULL
        OR last_status IN (
            'succeeded', 'partial', 'failed', 'blocked',
            'skipped_overlap', 'outcome_unknown'
        )
    ),
    last_error_code text CHECK (
        last_error_code IS NULL
        OR last_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    skip_reason text CHECK (
        skip_reason IS NULL
        OR (
            length(skip_reason) BETWEEN 3 AND 160
            AND skip_reason ~ '^[A-Z][A-Z0-9_.:-]+$'
        )
    ),
    last_started_at timestamptz,
    last_finished_at timestamptz,
    last_success_at timestamptz,
    last_success_run_id uuid
        REFERENCES scheduling_platform.task_run(run_id),
    last_run_id uuid
        REFERENCES scheduling_platform.task_run(run_id),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (runtime_state = 'running'
            AND lease_token IS NOT NULL
            AND lease_owner IS NOT NULL
            AND lease_expires_at IS NOT NULL
            AND active_run_id IS NOT NULL
            AND next_due_at IS NOT NULL)
        OR (runtime_state <> 'running'
            AND lease_token IS NULL
            AND lease_owner IS NULL
            AND lease_expires_at IS NULL
            AND active_run_id IS NULL)
    ),
    CHECK (
        (runtime_state IN ('scheduled', 'backoff', 'running')
            AND next_due_at IS NOT NULL)
        OR (runtime_state IN ('blocked', 'outcome_unknown')
            AND next_due_at IS NULL)
    ),
    CHECK (
        catalog_state = 'enabled'
        OR (
            runtime_state = 'blocked'
            AND next_due_at IS NULL
        )
    ),
    CHECK (
        attempt <= maximum_attempts
    )
);

CREATE INDEX IF NOT EXISTS scheduling_task_schedule_due_idx
    ON scheduling_platform.task_schedule (
        next_due_at, task_id
    )
    WHERE catalog_state = 'enabled'
      AND runtime_state IN ('scheduled', 'backoff');

CREATE INDEX IF NOT EXISTS scheduling_task_schedule_lease_idx
    ON scheduling_platform.task_schedule (lease_expires_at)
    WHERE runtime_state = 'running';

CREATE TABLE IF NOT EXISTS scheduling_platform.task_schedule_event (
    event_id uuid PRIMARY KEY,
    task_id text NOT NULL
        REFERENCES scheduling_platform.task_schedule(task_id),
    event_type text NOT NULL CHECK (
        event_type = 'manual_requeue'
    ),
    actor_ref text NOT NULL CHECK (
        actor_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$'
    ),
    reason_code text NOT NULL CHECK (
        reason_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    previous_state text NOT NULL CHECK (
        previous_state IN ('blocked', 'outcome_unknown')
    ),
    previous_run_id uuid
        REFERENCES scheduling_platform.task_run(run_id),
    previous_error_code text CHECK (
        previous_error_code IS NULL
        OR previous_error_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    scheduled_for timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scheduling_task_schedule_event_task_idx
    ON scheduling_platform.task_schedule_event (task_id, created_at DESC);

CREATE OR REPLACE FUNCTION scheduling_platform.guard_task_schedule()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'schedule task state cannot be deleted';
    END IF;
    IF NEW.task_id <> OLD.task_id
       OR NEW.connector_id <> OLD.connector_id
       OR NEW.capability_id <> OLD.capability_id
       OR NEW.dataset <> OLD.dataset THEN
        RAISE EXCEPTION 'schedule task identity is immutable';
    END IF;
    IF OLD.runtime_state = 'running'
       AND (
           NEW.lease_token IS DISTINCT FROM OLD.lease_token
           OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
           OR NEW.active_run_id IS DISTINCT FROM OLD.active_run_id
       )
       AND NEW.runtime_state = 'running' THEN
        RAISE EXCEPTION 'active schedule task lease is immutable';
    END IF;
    IF OLD.runtime_state IN ('blocked', 'outcome_unknown')
       AND NEW.runtime_state = 'scheduled'
       AND NOT EXISTS (
           SELECT 1
             FROM scheduling_platform.task_schedule_event event
            WHERE event.task_id = OLD.task_id
              AND event.event_type = 'manual_requeue'
              AND event.previous_state = OLD.runtime_state
              AND event.previous_run_id IS NOT DISTINCT FROM OLD.last_run_id
              AND event.scheduled_for = NEW.next_due_at
       ) THEN
        RAISE EXCEPTION 'schedule task requeue requires an audited manual event';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS scheduling_task_schedule_guard
    ON scheduling_platform.task_schedule;
CREATE TRIGGER scheduling_task_schedule_guard
    BEFORE UPDATE OR DELETE ON scheduling_platform.task_schedule
    FOR EACH ROW
    EXECUTE FUNCTION scheduling_platform.guard_task_schedule();

CREATE OR REPLACE FUNCTION scheduling_platform.guard_task_schedule_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'schedule task events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS scheduling_task_schedule_event_guard
    ON scheduling_platform.task_schedule_event;
CREATE TRIGGER scheduling_task_schedule_event_guard
    BEFORE UPDATE OR DELETE ON scheduling_platform.task_schedule_event
    FOR EACH ROW
    EXECUTE FUNCTION scheduling_platform.guard_task_schedule_event();

COMMENT ON TABLE scheduling_platform.task_schedule IS
    'Mutable lease, retry and completion state. No arbitrary command or credential fields.';
COMMENT ON TABLE scheduling_platform.task_schedule_event IS
    'Append-only audit records for human scheduler recovery actions.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'scheduling_platform_002_runtime',
    'Lease-based runtime, backoff, dependencies, overlap and completion state'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
