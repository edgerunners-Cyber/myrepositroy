BEGIN;

CREATE TABLE IF NOT EXISTS meta.collection_page (
    envelope_id uuid PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    connector_id text NOT NULL,
    connector_version text NOT NULL,
    source_system text NOT NULL,
    source_account_ref text NOT NULL,
    operation_id text NOT NULL,
    endpoint text NOT NULL,
    dataset text NOT NULL,
    resource jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(resource) = 'object'
    ),
    fetched_at timestamptz NOT NULL,
    http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    api_code integer,
    api_message_sha256 text CHECK (
        api_message_sha256 IS NULL
        OR api_message_sha256 ~ '^[0-9a-f]{64}$'
    ),
    request_id text,
    page_number integer NOT NULL CHECK (page_number >= 1),
    next_cursor_sha256 text CHECK (
        next_cursor_sha256 IS NULL
        OR next_cursor_sha256 ~ '^[0-9a-f]{64}$'
    ),
    raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
    raw_byte_length bigint NOT NULL CHECK (raw_byte_length >= 0),
    payload_id bigint NOT NULL
        REFERENCES meta.encrypted_payload(payload_id),
    records_received integer NOT NULL CHECK (records_received >= 0),
    records_inserted integer NOT NULL CHECK (records_inserted >= 0),
    records_updated integer NOT NULL CHECK (records_updated >= 0),
    records_unchanged integer NOT NULL CHECK (records_unchanged >= 0),
    records_invalid integer NOT NULL CHECK (records_invalid >= 0),
    status text NOT NULL CHECK (status IN ('accepted', 'rejected')),
    rejection_code text,
    accepted_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (status = 'accepted' AND rejection_code IS NULL)
        OR (status = 'rejected' AND rejection_code IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS collection_page_run_idx
    ON meta.collection_page (run_id, accepted_at);
CREATE INDEX IF NOT EXISTS collection_page_source_idx
    ON meta.collection_page (
        source_system, source_account_ref, dataset, fetched_at DESC
    );

CREATE TABLE IF NOT EXISTS meta.collection_change_event (
    change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    envelope_id uuid NOT NULL REFERENCES meta.collection_page(envelope_id),
    dataset text NOT NULL,
    source_account_ref text NOT NULL,
    entity_key text NOT NULL,
    change_type text NOT NULL CHECK (
        change_type IN ('inserted', 'updated')
    ),
    changed_fields text[] NOT NULL CHECK (cardinality(changed_fields) > 0),
    before_sha256 text CHECK (
        before_sha256 IS NULL OR before_sha256 ~ '^[0-9a-f]{64}$'
    ),
    after_sha256 text NOT NULL CHECK (after_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (change_type = 'inserted' AND before_sha256 IS NULL)
        OR (change_type = 'updated' AND before_sha256 IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS collection_change_entity_idx
    ON meta.collection_change_event (
        dataset, source_account_ref, entity_key, recorded_at DESC
    );

CREATE OR REPLACE FUNCTION meta.reject_collection_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'collection page and change history are append-only';
END;
$$;

DROP TRIGGER IF EXISTS collection_page_append_only
    ON meta.collection_page;
CREATE TRIGGER collection_page_append_only
    BEFORE UPDATE OR DELETE ON meta.collection_page
    FOR EACH ROW EXECUTE FUNCTION meta.reject_collection_history_mutation();

DROP TRIGGER IF EXISTS collection_change_append_only
    ON meta.collection_change_event;
CREATE TRIGGER collection_change_append_only
    BEFORE UPDATE OR DELETE ON meta.collection_change_event
    FOR EACH ROW EXECUTE FUNCTION meta.reject_collection_history_mutation();

COMMENT ON TABLE meta.collection_page IS
    'Validated standard collection envelopes; raw response remains encrypted.';
COMMENT ON TABLE meta.collection_change_event IS
    'Append-only normalized record change index without sensitive values.';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '039_standard_collection_ingestion',
    'Standard collection envelope pages, diagnostics and change history'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
