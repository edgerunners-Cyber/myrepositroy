BEGIN;

CREATE SCHEMA IF NOT EXISTS collaboration_platform;

CREATE OR REPLACE FUNCTION collaboration_platform.is_sha256_array(
    value jsonb,
    allow_empty boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
    SELECT jsonb_typeof(value) = 'array'
       AND jsonb_array_length(value) <= 50
       AND (allow_empty OR jsonb_array_length(value) >= 1)
       AND NOT EXISTS (
           SELECT 1
             FROM jsonb_array_elements(value) evidence
            WHERE jsonb_typeof(evidence) <> 'string'
               OR (evidence #>> '{}') !~ '^[0-9a-f]{64}$'
       );
$$;

CREATE TABLE IF NOT EXISTS collaboration_platform.catalog_release (
    release_id uuid PRIMARY KEY,
    catalog_version text NOT NULL UNIQUE CHECK (
        catalog_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$'),
    category_count integer NOT NULL CHECK (category_count BETWEEN 1 AND 100),
    route_count integer NOT NULL CHECK (route_count BETWEEN 1 AND 100),
    external_notification_route_count integer NOT NULL DEFAULT 0
        CHECK (external_notification_route_count = 0),
    approval_authority_count integer NOT NULL DEFAULT 0
        CHECK (approval_authority_count = 0),
    dispatch_authority_count integer NOT NULL DEFAULT 0
        CHECK (dispatch_authority_count = 0),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    catalog jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
    active boolean NOT NULL DEFAULT true,
    published_at timestamptz NOT NULL DEFAULT now(),
    superseded_at timestamptz,
    CHECK (
        (active = true AND superseded_at IS NULL)
        OR (active = false AND superseded_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS collaboration_catalog_active_idx
    ON collaboration_platform.catalog_release ((active))
    WHERE active = true;

CREATE TABLE IF NOT EXISTS collaboration_platform.todo (
    todo_id uuid PRIMARY KEY,
    dedupe_key text NOT NULL UNIQUE CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
    source_domain text NOT NULL CHECK (
        source_domain ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    source_entity_id text NOT NULL CHECK (
        source_entity_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{1,179}$'
    ),
    category text NOT NULL CHECK (
        category IN (
            'approval_pending',
            'safety_event',
            'operations_escalation',
            'knowledge_review',
            'agent_proposal',
            'data_or_collection_incident'
        )
    ),
    priority text NOT NULL CHECK (
        priority IN ('low', 'normal', 'high', 'critical')
    ),
    status text NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'acknowledged', 'completed', 'dismissed')
    ),
    scope_region text NOT NULL CHECK (scope_region = 'SG'),
    scope_shop_id text CHECK (
        scope_shop_id IS NULL OR scope_shop_id ~ '^[0-9]{8,32}$'
    ),
    summary_code text NOT NULL CHECK (
        summary_code ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    evidence_sha256s jsonb NOT NULL CHECK (
        collaboration_platform.is_sha256_array(evidence_sha256s)
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    CHECK (
        (status IN ('open', 'acknowledged') AND resolved_at IS NULL)
        OR (status IN ('completed', 'dismissed') AND resolved_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS collaboration_todo_work_idx
    ON collaboration_platform.todo (
        status, priority, category, created_at
    );
CREATE INDEX IF NOT EXISTS collaboration_todo_shop_idx
    ON collaboration_platform.todo (
        scope_shop_id, status, created_at DESC
    );

CREATE TABLE IF NOT EXISTS collaboration_platform.route_intent (
    route_intent_id uuid PRIMARY KEY,
    todo_id uuid NOT NULL UNIQUE
        REFERENCES collaboration_platform.todo(todo_id),
    route_code text NOT NULL CHECK (
        route_code ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    target_queue text NOT NULL CHECK (
        target_queue IN (
            'human_review_queue',
            'operations_queue',
            'knowledge_review_queue',
            'data_steward_queue'
        )
    ),
    delivery_mode text NOT NULL CHECK (delivery_mode = 'internal_pull'),
    status text NOT NULL DEFAULT 'ready' CHECK (status = 'ready'),
    evidence_sha256s jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        collaboration_platform.is_sha256_array(evidence_sha256s, true)
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS collaboration_route_queue_idx
    ON collaboration_platform.route_intent (
        target_queue, status, created_at
    );

CREATE TABLE IF NOT EXISTS collaboration_platform.todo_action (
    action_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    todo_id uuid NOT NULL
        REFERENCES collaboration_platform.todo(todo_id),
    action_code text NOT NULL CHECK (
        action_code IN (
            'todo_created',
            'todo_acknowledged',
            'todo_completed',
            'todo_dismissed',
            'route_requested'
        )
    ),
    actor_role text NOT NULL CHECK (
        actor_role IN (
            'collaboration_platform',
            'human_operator',
            'system'
        )
    ),
    from_status text CHECK (
        from_status IS NULL
        OR from_status IN (
            'open', 'acknowledged', 'completed', 'dismissed'
        )
    ),
    to_status text NOT NULL CHECK (
        to_status IN ('open', 'acknowledged', 'completed', 'dismissed')
    ),
    route_code text CHECK (
        route_code IS NULL
        OR route_code ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    reason_code text CHECK (
        reason_code IS NULL
        OR reason_code ~ '^[A-Z][A-Z0-9_.:-]{2,79}$'
    ),
    evidence_sha256s jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        collaboration_platform.is_sha256_array(evidence_sha256s, true)
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS collaboration_todo_action_idx
    ON collaboration_platform.todo_action (todo_id, action_id);

CREATE OR REPLACE FUNCTION collaboration_platform.guard_catalog_release()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'collaboration catalog releases cannot be deleted';
    END IF;
    IF OLD.active = true AND NEW.active = false THEN
        IF NEW.release_id <> OLD.release_id
           OR NEW.catalog_version <> OLD.catalog_version
           OR NEW.catalog_sha256 <> OLD.catalog_sha256
           OR NEW.category_count <> OLD.category_count
           OR NEW.route_count <> OLD.route_count
           OR NEW.external_notification_route_count
                <> OLD.external_notification_route_count
           OR NEW.approval_authority_count <> OLD.approval_authority_count
           OR NEW.dispatch_authority_count <> OLD.dispatch_authority_count
           OR NEW.external_writes <> OLD.external_writes
           OR NEW.catalog IS DISTINCT FROM OLD.catalog
           OR NEW.published_at <> OLD.published_at
           OR NEW.superseded_at IS NULL THEN
            RAISE EXCEPTION 'collaboration catalog release is immutable';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'collaboration catalog release is immutable';
END;
$$;

DROP TRIGGER IF EXISTS collaboration_catalog_guard
    ON collaboration_platform.catalog_release;
CREATE TRIGGER collaboration_catalog_guard
    BEFORE UPDATE OR DELETE ON collaboration_platform.catalog_release
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.guard_catalog_release();

CREATE OR REPLACE FUNCTION collaboration_platform.guard_todo()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    actor text := COALESCE(
        NULLIF(current_setting('collaboration.actor_role', true), ''),
        'system'
    );
    reason text := NULLIF(
        current_setting('collaboration.reason_code', true),
        ''
    );
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'collaboration todos cannot be deleted';
    END IF;
    IF NEW.todo_id <> OLD.todo_id
       OR NEW.dedupe_key <> OLD.dedupe_key
       OR NEW.source_domain <> OLD.source_domain
       OR NEW.source_entity_id <> OLD.source_entity_id
       OR NEW.category <> OLD.category
       OR NEW.priority <> OLD.priority
       OR NEW.scope_region <> OLD.scope_region
       OR NEW.scope_shop_id IS DISTINCT FROM OLD.scope_shop_id
       OR NEW.summary_code <> OLD.summary_code
       OR NEW.evidence_sha256s IS DISTINCT FROM OLD.evidence_sha256s
       OR NEW.external_writes <> OLD.external_writes
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'collaboration todo binding is immutable';
    END IF;
    IF OLD.status IN ('completed', 'dismissed') THEN
        RAISE EXCEPTION 'finished collaboration todo is immutable';
    END IF;
    IF OLD.status = 'open'
       AND NEW.status NOT IN (
           'open', 'acknowledged', 'completed', 'dismissed'
       ) THEN
        RAISE EXCEPTION 'collaboration todo transition invalid';
    ELSIF OLD.status = 'acknowledged'
          AND NEW.status NOT IN (
              'acknowledged', 'completed', 'dismissed'
          ) THEN
        RAISE EXCEPTION 'collaboration todo transition invalid';
    END IF;
    IF NEW.status <> OLD.status THEN
        INSERT INTO collaboration_platform.todo_action (
            todo_id, action_code, actor_role, from_status, to_status,
            reason_code, evidence_sha256s, external_writes
        )
        VALUES (
            NEW.todo_id,
            CASE NEW.status
                WHEN 'acknowledged' THEN 'todo_acknowledged'
                WHEN 'completed' THEN 'todo_completed'
                WHEN 'dismissed' THEN 'todo_dismissed'
                ELSE 'todo_created'
            END,
            CASE
                WHEN actor IN ('human_operator', 'system') THEN actor
                ELSE 'system'
            END,
            OLD.status,
            NEW.status,
            CASE
                WHEN reason ~ '^[A-Z][A-Z0-9_.:-]{2,79}$' THEN reason
                ELSE NULL
            END,
            NEW.evidence_sha256s,
            0
        );
        IF NEW.updated_at < OLD.updated_at THEN
            RAISE EXCEPTION 'collaboration todo timestamp moved backwards';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS collaboration_todo_guard
    ON collaboration_platform.todo;
CREATE TRIGGER collaboration_todo_guard
    BEFORE UPDATE OR DELETE ON collaboration_platform.todo
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.guard_todo();

CREATE OR REPLACE FUNCTION collaboration_platform.audit_todo_created()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO collaboration_platform.todo_action (
        todo_id, action_code, actor_role, from_status, to_status,
        evidence_sha256s, external_writes
    )
    VALUES (
        NEW.todo_id,
        'todo_created',
        'collaboration_platform',
        NULL,
        NEW.status,
        NEW.evidence_sha256s,
        0
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS collaboration_todo_created_audit
    ON collaboration_platform.todo;
CREATE TRIGGER collaboration_todo_created_audit
    AFTER INSERT ON collaboration_platform.todo
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.audit_todo_created();

CREATE OR REPLACE FUNCTION collaboration_platform.guard_route_intent()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    todo_category text;
BEGIN
    IF TG_OP = 'UPDATE' OR TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'collaboration route intents are append-only';
    END IF;
    SELECT category
      INTO todo_category
      FROM collaboration_platform.todo
     WHERE todo_id = NEW.todo_id;
    IF todo_category IS NULL THEN
        RAISE EXCEPTION 'collaboration route todo not found';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM collaboration_platform.catalog_release release,
               LATERAL jsonb_array_elements(release.catalog -> 'routes') route
         WHERE release.active = true
           AND route ->> 'routeCode' = NEW.route_code
           AND route ->> 'internalQueue' = NEW.target_queue
           AND route ->> 'deliveryMode' = 'internal_pull'
           AND route -> 'allowedCategories' ? todo_category
    ) THEN
        RAISE EXCEPTION 'collaboration route intent outside active catalog';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS collaboration_route_intent_guard
    ON collaboration_platform.route_intent;
CREATE TRIGGER collaboration_route_intent_guard
    BEFORE INSERT OR UPDATE OR DELETE ON collaboration_platform.route_intent
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.guard_route_intent();

CREATE OR REPLACE FUNCTION collaboration_platform.audit_route_intent()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    current_status text;
    actor text := COALESCE(
        NULLIF(current_setting('collaboration.actor_role', true), ''),
        'collaboration_platform'
    );
BEGIN
    SELECT status
      INTO current_status
      FROM collaboration_platform.todo
     WHERE todo_id = NEW.todo_id;
    INSERT INTO collaboration_platform.todo_action (
        todo_id, action_code, actor_role, from_status, to_status,
        route_code, evidence_sha256s, external_writes
    )
    VALUES (
        NEW.todo_id,
        'route_requested',
        CASE
            WHEN actor IN ('human_operator', 'system') THEN actor
            ELSE 'collaboration_platform'
        END,
        current_status,
        current_status,
        NEW.route_code,
        NEW.evidence_sha256s,
        0
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS collaboration_route_intent_audit
    ON collaboration_platform.route_intent;
CREATE TRIGGER collaboration_route_intent_audit
    AFTER INSERT ON collaboration_platform.route_intent
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.audit_route_intent();

CREATE OR REPLACE FUNCTION collaboration_platform.reject_action_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'collaboration todo actions are append-only';
END;
$$;

DROP TRIGGER IF EXISTS collaboration_todo_action_append_only
    ON collaboration_platform.todo_action;
CREATE TRIGGER collaboration_todo_action_append_only
    BEFORE UPDATE OR DELETE ON collaboration_platform.todo_action
    FOR EACH ROW
    EXECUTE FUNCTION collaboration_platform.reject_action_mutation();

COMMENT ON SCHEMA collaboration_platform IS
    'Internal collaboration projection over authoritative platforms. No approval, dispatch, messaging or external write authority.';
COMMENT ON TABLE collaboration_platform.todo IS
    'Restricted internal to-do projection with evidence hashes only. Never copies raw business payloads or buyer PII.';
COMMENT ON TABLE collaboration_platform.route_intent IS
    'Pull-only internal queue routing intent. Never sends external notifications.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'collaboration_platform_001_foundation',
    'Internal collaboration catalog, restricted todos, pull-only routes and append-only audit'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
