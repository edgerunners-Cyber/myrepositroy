BEGIN;

-- Provider-neutral, allowlisted projections for WMS-adjacent read-only data
-- that does not fit the core warehouse, inventory, fulfillment, or return
-- tables. This table is still provider/account/run scoped and never stores
-- raw official payloads, costs, contact data, or bank details.
CREATE TABLE IF NOT EXISTS wms.provider_auxiliary_observation (
    observation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_code text NOT NULL REFERENCES wms.provider(provider_code),
    source_account_id uuid NOT NULL REFERENCES wms.source_account(source_account_id),
    dataset text NOT NULL CHECK (dataset ~ '^[a-z][a-z0-9_]{1,63}$'),
    entity_id text NOT NULL,
    related_id text NOT NULL DEFAULT '',
    scope text NOT NULL DEFAULT '',
    period_start date,
    period_end date,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
        jsonb_typeof(payload) = 'object'
    ),
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    fetched_at timestamptz NOT NULL,
    official_updated_at timestamptz,
    run_id uuid NOT NULL REFERENCES wms.sync_run(run_id),
    source_endpoint text NOT NULL,
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    adapter_version text NOT NULL,
    schema_version integer NOT NULL CHECK (schema_version > 0),
    UNIQUE (
        source_account_id,
        dataset,
        entity_id,
        scope,
        run_id
    )
);

CREATE INDEX IF NOT EXISTS wms_provider_auxiliary_lookup_idx
    ON wms.provider_auxiliary_observation (
        source_account_id, dataset, period_start, period_end,
        fetched_at DESC, observation_id DESC
    );

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '060_wms_provider_auxiliary_observation',
    'Provider-neutral allowlisted observations for WMS-adjacent read-only data'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
