BEGIN;

CREATE TABLE IF NOT EXISTS tool_factory.workflow_manifest (
    manifest_id uuid PRIMARY KEY,
    workflow_code text NOT NULL CHECK (
        workflow_code ~ '^[a-z][a-z0-9_.-]{2,79}$'
    ),
    manifest_version text NOT NULL CHECK (
        manifest_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$'
    ),
    manifest_sha256 text NOT NULL CHECK (
        manifest_sha256 ~ '^[0-9a-f]{64}$'
    ),
    source_binding_status text NOT NULL CHECK (
        source_binding_status IN (
            'not_bound', 'bound_unverified', 'bound_verified'
        )
    ),
    source_project_ref text NOT NULL CHECK (
        length(source_project_ref) BETWEEN 1 AND 300
        AND source_project_ref !~* '^[a-z]+://'
        AND source_project_ref NOT LIKE '%..%'
        AND source_project_ref NOT LIKE '%token=%'
        AND source_project_ref NOT LIKE '%signature=%'
    ),
    orchestration_owner text NOT NULL CHECK (
        orchestration_owner IN ('business_platform')
    ),
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
    atom_count integer NOT NULL CHECK (atom_count BETWEEN 1 AND 100),
    external_write_atoms integer NOT NULL CHECK (
        external_write_atoms BETWEEN 0 AND atom_count
    ),
    executable_atoms integer NOT NULL DEFAULT 0 CHECK (executable_atoms = 0),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    registered_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workflow_code, manifest_version),
    UNIQUE (workflow_code, manifest_sha256)
);

CREATE UNIQUE INDEX IF NOT EXISTS workflow_manifest_sha_idx
    ON tool_factory.workflow_manifest (manifest_sha256);

CREATE TABLE IF NOT EXISTS tool_factory.workflow_tool (
    workflow_code text NOT NULL,
    manifest_version text NOT NULL,
    capability_order integer NOT NULL CHECK (
        capability_order BETWEEN 1 AND 100
    ),
    tool_name text NOT NULL
        REFERENCES tool_factory.tool_registry(tool_name),
    capability_class text NOT NULL CHECK (
        capability_class IN ('read', 'external_write')
    ),
    factory_registration text NOT NULL CHECK (
        factory_registration IN ('proposed', 'blocked')
    ),
    official_document_id text NOT NULL CHECK (
        official_document_id ~ '^[0-9a-f]{24}$'
    ),
    official_method text CHECK (
        official_method IS NULL
        OR official_method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')
    ),
    official_path_template text CHECK (
        official_path_template IS NULL
        OR (
            length(official_path_template) BETWEEN 1 AND 300
            AND official_path_template LIKE '/%'
            AND official_path_template NOT LIKE '%?%'
            AND official_path_template NOT LIKE '%://%'
        )
    ),
    contract_status text NOT NULL CHECK (
        contract_status IN (
            'official_document_present',
            'official_catalog_stub',
            'handler_unverified'
        )
    ),
    handler_status text NOT NULL CHECK (
        handler_status IN (
            'not_bound', 'bound_unverified', 'bound_verified'
        )
    ),
    requires_approval boolean NOT NULL,
    maximum_attempts integer NOT NULL CHECK (maximum_attempts = 1),
    sensitive_outputs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        jsonb_typeof(sensitive_outputs) = 'array'
    ),
    external_writes integer NOT NULL DEFAULT 0 CHECK (external_writes = 0),
    registered_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workflow_code, manifest_version, tool_name),
    FOREIGN KEY (workflow_code, manifest_version)
        REFERENCES tool_factory.workflow_manifest(
            workflow_code, manifest_version
        ),
    UNIQUE (workflow_code, manifest_version, capability_order),
    CHECK (
        capability_class = 'external_write'
        AND requires_approval = true
        OR capability_class = 'read'
        AND requires_approval = false
    ),
    CHECK (
        factory_registration = 'blocked'
        OR (
            factory_registration = 'proposed'
            AND contract_status = 'official_document_present'
            AND official_method IS NOT NULL
            AND official_path_template IS NOT NULL
        )
    )
);

CREATE INDEX IF NOT EXISTS workflow_tool_name_idx
    ON tool_factory.workflow_tool (tool_name, workflow_code);

CREATE OR REPLACE FUNCTION tool_factory.reject_workflow_manifest_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'tool workflow manifests are immutable';
END;
$$;

DROP TRIGGER IF EXISTS workflow_manifest_immutable
    ON tool_factory.workflow_manifest;
CREATE TRIGGER workflow_manifest_immutable
    BEFORE UPDATE OR DELETE ON tool_factory.workflow_manifest
    FOR EACH ROW
    EXECUTE FUNCTION tool_factory.reject_workflow_manifest_mutation();

CREATE OR REPLACE FUNCTION tool_factory.reject_workflow_tool_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'tool workflow registrations are immutable';
END;
$$;

DROP TRIGGER IF EXISTS workflow_tool_immutable
    ON tool_factory.workflow_tool;
CREATE TRIGGER workflow_tool_immutable
    BEFORE UPDATE OR DELETE ON tool_factory.workflow_tool
    FOR EACH ROW
    EXECUTE FUNCTION tool_factory.reject_workflow_tool_mutation();

CREATE OR REPLACE FUNCTION tool_factory.guard_workflow_tool_registration()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    current_registration text;
BEGIN
    SELECT registration_status
      INTO current_registration
      FROM tool_factory.tool_registry
     WHERE tool_name = NEW.tool_name;
    IF current_registration IS DISTINCT FROM 'proposed' THEN
        RAISE EXCEPTION
            'workflow onboarding can only bind proposed tool registrations';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_tool_requires_proposed_registry
    ON tool_factory.workflow_tool;
CREATE TRIGGER workflow_tool_requires_proposed_registry
    BEFORE INSERT ON tool_factory.workflow_tool
    FOR EACH ROW
    EXECUTE FUNCTION tool_factory.guard_workflow_tool_registration();

COMMENT ON TABLE tool_factory.workflow_manifest IS
    'Immutable onboarding inventory for legacy workflows; never grants execution authority.';
COMMENT ON TABLE tool_factory.workflow_tool IS
    'Atomic proposed tools derived from workflow manifests. Source adapters must be reviewed and promoted separately.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'tool_factory_007_workflow_onboarding',
    'Immutable workflow manifests and proposed atomic tool onboarding without execution authority'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
