BEGIN;

ALTER TABLE core.product_sku_snapshot
    ADD COLUMN IF NOT EXISTS tax_exclusive_price_minor bigint,
    ADD COLUMN IF NOT EXISTS sale_price_minor bigint,
    ADD COLUMN IF NOT EXISTS starting_bid_price_minor bigint;

-- Preserve the original numeric source columns. These integer columns are the
-- analytics contract and use the same currency-exponent rules as order money.
UPDATE core.product_sku_snapshot
SET
    tax_exclusive_price_minor = CASE
        WHEN tax_exclusive_price IS NULL THEN NULL
        WHEN currency IN (
            'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG',
            'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
        ) THEN (tax_exclusive_price * 1)::bigint
        WHEN currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND')
            THEN (tax_exclusive_price * 1000)::bigint
        WHEN currency ~ '^[A-Z]{3}$'
            THEN (tax_exclusive_price * 100)::bigint
        ELSE NULL
    END,
    sale_price_minor = CASE
        WHEN sale_price IS NULL THEN NULL
        WHEN currency IN (
            'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG',
            'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
        ) THEN (sale_price * 1)::bigint
        WHEN currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND')
            THEN (sale_price * 1000)::bigint
        WHEN currency ~ '^[A-Z]{3}$'
            THEN (sale_price * 100)::bigint
        ELSE NULL
    END,
    starting_bid_price_minor = CASE
        WHEN starting_bid_price IS NULL THEN NULL
        WHEN currency IN (
            'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG',
            'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
        ) THEN (starting_bid_price * 1)::bigint
        WHEN currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND')
            THEN (starting_bid_price * 1000)::bigint
        WHEN currency ~ '^[A-Z]{3}$'
            THEN (starting_bid_price * 100)::bigint
        ELSE NULL
    END;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '004_product_minor_amounts',
    'Integer minor-unit product prices while preserving numeric source amounts'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
