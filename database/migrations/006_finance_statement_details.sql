BEGIN;

-- Statement detail totals are written only after every page has been read.
-- A completed cursor is written in the same transaction, so interrupted runs
-- can resume without pretending that a partial detail set is complete.
CREATE TABLE IF NOT EXISTS core.finance_statement_total_snapshot (
    shop_id text NOT NULL,
    statement_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    statement_created_at timestamptz,
    status text,
    currency char(3),
    payable_amount_minor bigint,
    total_reserve_amount_minor bigint,
    total_settlement_amount_minor bigint,
    total_revenue_amount_minor bigint,
    total_shipping_cost_amount_minor bigint,
    total_fee_tax_amount_minor bigint,
    total_adjustment_amount_minor bigint,
    transaction_count integer NOT NULL CHECK (transaction_count >= 0),
    page_count integer NOT NULL CHECK (page_count >= 1),
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, statement_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_statement_total_latest_idx
    ON core.finance_statement_total_snapshot
       (shop_id, statement_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS core.finance_statement_transaction_snapshot (
    shop_id text NOT NULL,
    statement_id text NOT NULL,
    transaction_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    transaction_type text,
    currency char(3),
    order_id text,
    adjustment_id text,
    adjustment_order_id text,
    order_created_at timestamptz,
    settlement_amount_minor bigint,
    revenue_amount_minor bigint,
    adjustment_amount_minor bigint,
    shipping_cost_amount_minor bigint,
    fee_tax_amount_minor bigint,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, statement_id, transaction_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_statement_transaction_latest_idx
    ON core.finance_statement_transaction_snapshot
       (shop_id, statement_id, transaction_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_statement_transaction_order_idx
    ON core.finance_statement_transaction_snapshot
       (shop_id, order_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_statement_transaction_type_idx
    ON core.finance_statement_transaction_snapshot
       (shop_id, transaction_type, order_created_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '006_finance_statement_details',
    'Statement-level settlement totals and versioned transaction detail breakdowns'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
