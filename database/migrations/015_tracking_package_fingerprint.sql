BEGIN;

ALTER TABLE core.order_tracking_collection_state
    ADD COLUMN IF NOT EXISTS last_package_fingerprint text
        CHECK (
            last_package_fingerprint IS NULL
            OR last_package_fingerprint ~ '^[0-9a-f]{32}$'
        );

WITH latest_packages AS (
    SELECT DISTINCT ON (shop_id, package_id)
           shop_id, package_id, record_hash, order_ids
    FROM core.fulfillment_package_snapshot
    ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC,
             record_hash DESC
),
package_orders AS (
    SELECT DISTINCT
           p.shop_id, o.order_id, p.package_id, p.record_hash
    FROM latest_packages p
    CROSS JOIN LATERAL unnest(p.order_ids) AS o(order_id)
),
order_fingerprints AS (
    SELECT shop_id,
           order_id,
           md5(
             jsonb_agg(
               jsonb_build_array(package_id, record_hash)
               ORDER BY package_id, record_hash
             )::text
           ) AS package_fingerprint
    FROM package_orders
    GROUP BY shop_id, order_id
)
UPDATE core.order_tracking_collection_state s
SET last_package_fingerprint = f.package_fingerprint
FROM order_fingerprints f
WHERE s.shop_id = f.shop_id
  AND s.order_id = f.order_id
  AND s.last_package_fingerprint IS NULL;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '015_tracking_package_fingerprint',
    'Track immutable package content changes without collection-time noise'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
