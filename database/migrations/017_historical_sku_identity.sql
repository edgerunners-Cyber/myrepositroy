BEGIN;

-- Keep the official Product ID and SKU ID pair intact. Order history is a
-- separate identity source and never fabricates a current catalog listing.
CREATE OR REPLACE VIEW mart.shop_sku_identity AS
WITH current_product AS (
    SELECT DISTINCT ON (shop_id, product_id)
           shop_id,
           product_id,
           payload
      FROM core.product_snapshot
     ORDER BY shop_id, product_id, fetched_at DESC,
              created_at DESC, record_hash DESC
), current_catalog_sku AS (
    SELECT DISTINCT
           p.shop_id,
           p.product_id,
           NULLIF(BTRIM(e.sku->>'id'), '') AS sku_id
      FROM current_product AS p
      CROSS JOIN LATERAL jsonb_array_elements(
          CASE
              WHEN jsonb_typeof(p.payload->'skus') = 'array'
                  THEN p.payload->'skus'
              ELSE '[]'::jsonb
          END
      ) AS e(sku)
     WHERE NULLIF(BTRIM(e.sku->>'id'), '') IS NOT NULL
), order_line_latest AS (
    SELECT DISTINCT ON (shop_id, order_id, line_item_id)
           shop_id,
           product_id,
           sku_id
      FROM core.order_line_item_snapshot
     ORDER BY shop_id, order_id, line_item_id,
              fetched_at DESC, created_at DESC, record_hash DESC
), order_history AS (
    SELECT DISTINCT
           shop_id,
           product_id,
           sku_id
      FROM order_line_latest
     WHERE NULLIF(BTRIM(product_id), '') IS NOT NULL
       AND NULLIF(BTRIM(sku_id), '') IS NOT NULL
)
SELECT COALESCE(c.shop_id, h.shop_id) AS shop_id,
       COALESCE(c.product_id, h.product_id) AS product_id,
       COALESCE(c.sku_id, h.sku_id) AS sku_id,
       (c.sku_id IS NOT NULL) AS in_current_catalog,
       (h.sku_id IS NOT NULL) AS in_official_order_history,
       CASE
           WHEN c.sku_id IS NOT NULL THEN 'current_catalog'
           ELSE 'official_order_history_only'
       END AS identity_source
  FROM current_catalog_sku AS c
  FULL OUTER JOIN order_history AS h
    ON h.shop_id = c.shop_id
   AND h.product_id = c.product_id
   AND h.sku_id = c.sku_id;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '017_historical_sku_identity',
    'Dynamic Product ID plus SKU ID identity with explicit official order-history-only identities'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
