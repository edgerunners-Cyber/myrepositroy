BEGIN;

CREATE TABLE IF NOT EXISTS business_platform.operator_request (
    request_key text PRIMARY KEY CHECK (
        length(request_key) BETWEEN 8 AND 200
        AND request_key !~ '[[:cntrl:]]'
    ),
    operation text NOT NULL CHECK (
        operation IN (
            'approval.decision',
            'operator.command',
            'safety_event.action'
        )
    ),
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
    response jsonb,
    error_code text,
    failure_http_status smallint,
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    CHECK (
        (status = 'processing'
            AND response IS NULL
            AND error_code IS NULL
            AND failure_http_status IS NULL
            AND completed_at IS NULL)
        OR
        (status = 'completed'
            AND response IS NOT NULL
            AND error_code IS NULL
            AND failure_http_status IS NULL
            AND completed_at IS NOT NULL)
        OR
        (status = 'failed'
            AND response IS NULL
            AND error_code ~ '^[A-Z][A-Z0-9_.:-]{2,119}$'
            AND failure_http_status BETWEEN 400 AND 599
            AND completed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS business_operator_request_open_idx
    ON business_platform.operator_request (created_at)
    WHERE status = 'processing';

INSERT INTO meta.schema_migration (version, description)
VALUES (
    'business_platform_005_operator_request_idempotency',
    'Persistent local operator request keys and safe responses'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
