BEGIN;

CREATE SCHEMA IF NOT EXISTS meta;
CREATE SCHEMA IF NOT EXISTS raw;
CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS mart;
CREATE SCHEMA IF NOT EXISTS quality;

CREATE TABLE IF NOT EXISTS meta.schema_migration (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now(),
    description text NOT NULL
);

CREATE TABLE IF NOT EXISTS meta.ingestion_run (
    run_id uuid PRIMARY KEY,
    region text NOT NULL CHECK (region ~ '^[A-Z]{2}$'),
    command text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'partial')),
    started_at timestamptz NOT NULL,
    completed_at timestamptz,
    error_message text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS meta.source_object (
    sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    object_rel_path text NOT NULL UNIQUE,
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    content_type text NOT NULL DEFAULT 'application/json',
    immutable boolean NOT NULL DEFAULT true CHECK (immutable),
    first_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meta.api_response (
    event_id uuid PRIMARY KEY,
    object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid REFERENCES meta.ingestion_run(run_id),
    region text CHECK (region IS NULL OR region ~ '^[A-Z]{2}$'),
    shop_id text,
    source_name text,
    request_method text NOT NULL CHECK (request_method IN ('GET', 'POST')),
    endpoint text NOT NULL,
    query_params jsonb NOT NULL DEFAULT '{}'::jsonb,
    request_body jsonb,
    fetched_at timestamptz NOT NULL,
    duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    attempt integer CHECK (attempt IS NULL OR attempt > 0),
    http_status integer NOT NULL,
    api_code bigint,
    api_message text,
    request_id text,
    ingested_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_response_run_idx
    ON meta.api_response (run_id, fetched_at);
CREATE INDEX IF NOT EXISTS api_response_endpoint_idx
    ON meta.api_response (endpoint, fetched_at DESC);
CREATE INDEX IF NOT EXISTS api_response_status_idx
    ON meta.api_response (http_status, api_code);

CREATE TABLE IF NOT EXISTS meta.authorized_shop (
    shop_id text PRIMARY KEY,
    region text NOT NULL CHECK (region IN ('MY', 'SG')),
    shop_name text NOT NULL,
    seller_type text,
    shop_code text,
    shop_cipher text NOT NULL,
    selected boolean NOT NULL DEFAULT false,
    authorized boolean NOT NULL DEFAULT true,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    source_object_sha256 text REFERENCES meta.source_object(sha256)
);

CREATE UNIQUE INDEX IF NOT EXISTS authorized_shop_one_selected_idx
    ON meta.authorized_shop (region)
    WHERE selected;

CREATE TABLE IF NOT EXISTS meta.collection_cursor (
    endpoint_key text NOT NULL,
    shop_id text NOT NULL,
    scope_key text NOT NULL DEFAULT '',
    cursor JSONB,
    watermark timestamptz,
    last_success_at timestamptz,
    last_response_sha256 text REFERENCES meta.source_object(sha256),
    consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (endpoint_key, shop_id, scope_key)
);

CREATE TABLE IF NOT EXISTS meta.api_document (
    document_id text PRIMARY KEY,
    title text NOT NULL,
    api_path text,
    http_method text CHECK (http_method IS NULL OR http_method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
    document_path text,
    source_updated_at timestamptz,
    content_length integer NOT NULL CHECK (content_length >= 0),
    read_only_candidate boolean NOT NULL DEFAULT false,
    approved_for_collection boolean NOT NULL DEFAULT false,
    catalog_synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meta.api_collection_plan (
    plan_key text PRIMARY KEY,
    document_id text NOT NULL REFERENCES meta.api_document(document_id),
    domain text NOT NULL,
    priority integer NOT NULL CHECK (priority > 0),
    enabled boolean NOT NULL DEFAULT false,
    required_scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
    parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
    notes text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quality.issue (
    issue_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid REFERENCES meta.ingestion_run(run_id),
    domain text NOT NULL,
    table_name text NOT NULL,
    record_key text,
    rule_code text NOT NULL,
    severity text NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'fatal')),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS quality_issue_open_idx
    ON quality.issue (created_at DESC)
    WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS quality.run_metric (
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    domain text NOT NULL,
    metric_name text NOT NULL,
    metric_value numeric NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, domain, metric_name)
);

INSERT INTO meta.schema_migration (version, description)
VALUES ('001_foundation', 'Immutable object index, ingestion control, quality and layered schemas')
ON CONFLICT (version) DO NOTHING;

COMMIT;
