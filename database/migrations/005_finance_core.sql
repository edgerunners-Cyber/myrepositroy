BEGIN;

-- Raw responses remain in the restricted immutable object store. These
-- snapshots keep versioned, analysis-friendly finance projections. Monetary
-- values use integer minor units; the original decimal text stays in payload.
CREATE TABLE IF NOT EXISTS core.finance_statement_snapshot (
    shop_id text NOT NULL,
    statement_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    statement_at timestamptz,
    payment_at timestamptz,
    payment_id text,
    payment_status text,
    currency char(3),
    settlement_amount_minor bigint,
    revenue_amount_minor bigint,
    fee_amount_minor bigint,
    adjustment_amount_minor bigint,
    net_sales_amount_minor bigint,
    shipping_cost_amount_minor bigint,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, statement_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_statement_latest_idx
    ON core.finance_statement_snapshot
       (shop_id, statement_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_statement_time_idx
    ON core.finance_statement_snapshot
       (shop_id, statement_at DESC);
CREATE INDEX IF NOT EXISTS finance_statement_payment_idx
    ON core.finance_statement_snapshot
       (shop_id, payment_status, payment_at DESC);

CREATE TABLE IF NOT EXISTS core.finance_transaction_snapshot (
    shop_id text NOT NULL,
    transaction_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    transaction_type text,
    status text,
    currency char(3),
    amount_minor bigint,
    occurred_at timestamptz,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, transaction_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_transaction_latest_idx
    ON core.finance_transaction_snapshot
       (shop_id, transaction_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_transaction_time_idx
    ON core.finance_transaction_snapshot
       (shop_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS finance_transaction_type_idx
    ON core.finance_transaction_snapshot
       (shop_id, transaction_type, status, occurred_at DESC);

CREATE TABLE IF NOT EXISTS core.finance_unsettled_transaction_snapshot (
    shop_id text NOT NULL,
    transaction_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    transaction_type text,
    status text,
    currency char(3),
    order_id text,
    adjustment_id text,
    adjustment_order_id text,
    order_created_at timestamptz,
    order_delivered_at timestamptz,
    estimated_settlement_source text,
    estimated_settlement_at timestamptz,
    unsettled_reason text,
    estimated_settlement_amount_minor bigint,
    estimated_revenue_amount_minor bigint,
    estimated_adjustment_amount_minor bigint,
    estimated_fee_tax_amount_minor bigint,
    estimated_shipping_cost_amount_minor bigint,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, transaction_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_unsettled_latest_idx
    ON core.finance_unsettled_transaction_snapshot
       (shop_id, transaction_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_unsettled_order_idx
    ON core.finance_unsettled_transaction_snapshot
       (shop_id, order_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_unsettled_type_idx
    ON core.finance_unsettled_transaction_snapshot
       (shop_id, transaction_type, status, order_created_at DESC);

CREATE TABLE IF NOT EXISTS core.finance_payment_snapshot (
    shop_id text NOT NULL,
    payment_id text NOT NULL,
    record_hash text NOT NULL CHECK (record_hash ~ '^[0-9a-f]{64}$'),
    source_object_sha256 text NOT NULL REFERENCES meta.source_object(sha256),
    run_id uuid NOT NULL REFERENCES meta.ingestion_run(run_id),
    fetched_at timestamptz NOT NULL,
    status text,
    created_at_source timestamptz,
    paid_at timestamptz,
    payment_currency char(3),
    payment_amount_minor bigint,
    settlement_currency char(3),
    settlement_amount_minor bigint,
    original_payment_currency char(3),
    original_payment_amount_minor bigint,
    exchange_rate numeric,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shop_id, payment_id, record_hash)
);

CREATE INDEX IF NOT EXISTS finance_payment_latest_idx
    ON core.finance_payment_snapshot
       (shop_id, payment_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS finance_payment_time_idx
    ON core.finance_payment_snapshot
       (shop_id, created_at_source DESC);
CREATE INDEX IF NOT EXISTS finance_payment_status_idx
    ON core.finance_payment_snapshot
       (shop_id, status, paid_at DESC);

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '005_finance_core',
    'Versioned finance statements, transactions, unsettled items and payments with minor-unit amounts'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
