BEGIN;

-- P1A: platform-only operating loop. Views keep the latest business version
-- of each entity. They intentionally do not allocate order-level platform
-- fees across multiple order lines.
CREATE OR REPLACE VIEW mart.order_latest AS
SELECT DISTINCT ON (shop_id, order_id)
       shop_id,
       order_id,
       status,
       order_type,
       currency,
       source_created_at,
       source_updated_at,
       paid_at,
       rts_at,
       collection_at,
       delivery_at,
       line_item_count,
       package_count,
       COALESCE(is_sample_order, false) AS is_sample_order,
       COALESCE(is_replacement_order, false) AS is_replacement_order,
       status = 'COMPLETED' AS is_completed,
       status = 'CANCELLED' AS is_cancelled,
       status = 'COMPLETED'
           AND NOT COALESCE(is_sample_order, false) AS is_commercial_completed,
       payment_original_total_product_price_minor,
       payment_platform_discount_minor,
       payment_seller_discount_minor,
       payment_sub_total_minor,
       payment_shipping_fee_minor,
       payment_tax_minor,
       payment_total_amount_minor,
       record_hash,
       fetched_at
FROM core.order_snapshot
ORDER BY shop_id, order_id, fetched_at DESC, created_at DESC, record_hash DESC;

CREATE OR REPLACE VIEW mart.order_line_latest AS
SELECT DISTINCT ON (shop_id, order_id, line_item_id)
       shop_id,
       order_id,
       line_item_id,
       product_id,
       sku_id,
       seller_sku,
       product_name,
       sku_name,
       is_gift,
       currency,
       original_price_minor,
       sale_price_minor,
       platform_discount_minor,
       seller_discount_minor,
       record_hash,
       order_record_hash,
       fetched_at
FROM core.order_line_item_snapshot
ORDER BY shop_id, order_id, line_item_id,
         fetched_at DESC, created_at DESC, record_hash DESC;

CREATE OR REPLACE VIEW mart.finance_statement_latest AS
SELECT DISTINCT ON (shop_id, statement_id)
       shop_id,
       statement_id,
       statement_at,
       payment_at,
       payment_id,
       payment_status,
       currency,
       settlement_amount_minor,
       revenue_amount_minor,
       fee_amount_minor,
       adjustment_amount_minor,
       net_sales_amount_minor,
       shipping_cost_amount_minor,
       record_hash,
       fetched_at
FROM core.finance_statement_snapshot
ORDER BY shop_id, statement_id, fetched_at DESC, created_at DESC, record_hash DESC;

CREATE OR REPLACE VIEW mart.finance_statement_transaction_latest AS
WITH transaction_latest AS (
    SELECT DISTINCT ON (shop_id, statement_id, transaction_id)
           shop_id,
           statement_id,
           transaction_id,
           transaction_type,
           currency,
           order_id,
           adjustment_id,
           adjustment_order_id,
           order_created_at,
           settlement_amount_minor,
           revenue_amount_minor,
           adjustment_amount_minor,
           shipping_cost_amount_minor,
           fee_tax_amount_minor,
           payload,
           record_hash,
           fetched_at
    FROM core.finance_statement_transaction_snapshot
    ORDER BY shop_id, statement_id, transaction_id,
             fetched_at DESC, created_at DESC, record_hash DESC
)
SELECT t.*,
       s.payment_status,
       s.statement_at,
       s.payment_at
FROM transaction_latest AS t
LEFT JOIN mart.finance_statement_latest AS s
  ON s.shop_id = t.shop_id
 AND s.statement_id = t.statement_id;

-- Values in the API payload are decimal strings. Convert once to integer
-- minor units so every reported component reconciles to the projected total.
CREATE OR REPLACE VIEW mart.finance_statement_component_latest AS
WITH revenue_components AS (
    SELECT t.shop_id, t.statement_id, t.transaction_id, t.payment_status,
           t.currency, 'revenue'::text AS component_group,
           NULL::text AS component_bucket, item.key AS component_key,
           round((item.value #>> '{}')::numeric * 100)::bigint AS amount_minor
    FROM mart.finance_statement_transaction_latest AS t
    CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(t.payload->'revenue_breakdown') = 'object'
             THEN t.payload->'revenue_breakdown' ELSE '{}'::jsonb END
    ) AS item(key, value)
    WHERE jsonb_typeof(item.value) = 'string'
      AND item.value #>> '{}' ~ '^-?[0-9]+([.][0-9]+)?$'
), fee_tax_components AS (
    SELECT t.shop_id, t.statement_id, t.transaction_id, t.payment_status,
           t.currency, 'fee_tax'::text AS component_group,
           bucket.key AS component_bucket, leaf.key AS component_key,
           round((leaf.value #>> '{}')::numeric * 100)::bigint AS amount_minor
    FROM mart.finance_statement_transaction_latest AS t
    CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(t.payload->'fee_tax_breakdown') = 'object'
             THEN t.payload->'fee_tax_breakdown' ELSE '{}'::jsonb END
    ) AS bucket(key, value)
    CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(bucket.value) = 'object'
             THEN bucket.value ELSE '{}'::jsonb END
    ) AS leaf(key, value)
    WHERE jsonb_typeof(leaf.value) = 'string'
      AND leaf.value #>> '{}' ~ '^-?[0-9]+([.][0-9]+)?$'
), shipping_components AS (
    SELECT t.shop_id, t.statement_id, t.transaction_id, t.payment_status,
           t.currency, 'shipping'::text AS component_group,
           NULL::text AS component_bucket, item.key AS component_key,
           round((item.value #>> '{}')::numeric * 100)::bigint AS amount_minor
    FROM mart.finance_statement_transaction_latest AS t
    CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(t.payload->'shipping_cost_breakdown') = 'object'
             THEN t.payload->'shipping_cost_breakdown' ELSE '{}'::jsonb END
    ) AS item(key, value)
    WHERE jsonb_typeof(item.value) = 'string'
      AND item.value #>> '{}' ~ '^-?[0-9]+([.][0-9]+)?$'
)
SELECT * FROM revenue_components
UNION ALL
SELECT * FROM fee_tax_components
UNION ALL
SELECT * FROM shipping_components;

CREATE OR REPLACE VIEW mart.unsettled_transaction_latest AS
SELECT DISTINCT ON (shop_id, transaction_id)
       shop_id,
       transaction_id,
       transaction_type,
       status,
       currency,
       order_id,
       order_created_at,
       estimated_settlement_at,
       unsettled_reason,
       estimated_settlement_amount_minor,
       estimated_revenue_amount_minor,
       estimated_adjustment_amount_minor,
       estimated_fee_tax_amount_minor,
       estimated_shipping_cost_amount_minor,
       record_hash,
       fetched_at
FROM core.finance_unsettled_transaction_snapshot
ORDER BY shop_id, transaction_id,
         fetched_at DESC, created_at DESC, record_hash DESC;

CREATE OR REPLACE VIEW mart.completed_refund_latest AS
SELECT DISTINCT ON (shop_id, return_id)
       shop_id,
       return_id,
       order_id,
       return_type,
       return_status,
       currency,
       refund_amount_minor,
       refund_subtotal_minor,
       refund_shipping_fee_minor,
       refund_tax_minor,
       source_created_at,
       source_updated_at,
       record_hash,
       fetched_at
FROM core.return_snapshot
WHERE return_status = 'RETURN_OR_REFUND_REQUEST_COMPLETE'
  AND return_type IN ('RETURN_AND_REFUND', 'REFUND')
ORDER BY shop_id, return_id, fetched_at DESC, created_at DESC, record_hash DESC;

CREATE OR REPLACE VIEW mart.refund_line_item_latest AS
WITH line_latest AS (
    SELECT DISTINCT ON (shop_id, return_id, return_line_item_id)
           shop_id,
           return_id,
           return_line_item_id,
           order_line_item_id,
           sku_id,
           seller_sku,
           sku_name,
           product_name,
           currency,
           refund_amount_minor,
           refund_subtotal_minor,
           refund_shipping_fee_minor,
           refund_tax_minor
    FROM core.return_line_item_snapshot
    ORDER BY shop_id, return_id, return_line_item_id,
             fetched_at DESC, created_at DESC, item_record_hash DESC
)
SELECT l.*,
       r.order_id,
       r.return_type,
       r.return_status
FROM line_latest AS l
JOIN mart.completed_refund_latest AS r
  ON r.shop_id = l.shop_id
 AND r.return_id = l.return_id;

-- Product sales exclude free-sample orders and free gift lines. A line count
-- is reported as "lines", never as units because the source has no quantity.
CREATE OR REPLACE VIEW mart.completed_commercial_line_sales AS
SELECT o.shop_id,
       o.order_id,
       o.paid_at,
       o.currency,
       l.line_item_id,
       l.product_id,
       l.sku_id,
       l.seller_sku,
       l.product_name,
       l.sku_name,
       l.original_price_minor AS gross_catalog_value_minor,
       l.platform_discount_minor,
       l.seller_discount_minor,
       l.sale_price_minor AS buyer_product_subtotal_minor
FROM mart.order_latest AS o
JOIN mart.order_line_latest AS l
  ON l.shop_id = o.shop_id
 AND l.order_id = o.order_id
WHERE o.is_commercial_completed
  AND NOT COALESCE(l.is_gift, false);

CREATE OR REPLACE VIEW mart.sku_product_performance AS
WITH sales AS (
    SELECT shop_id, currency, sku_id,
           max(seller_sku) AS seller_sku,
           max(sku_name) AS sku_name,
           max(product_name) AS product_name,
           count(DISTINCT order_id)::integer AS sold_orders,
           count(*)::integer AS sold_lines,
           sum(gross_catalog_value_minor)::bigint AS gross_catalog_value_minor,
           sum(platform_discount_minor)::bigint AS platform_discount_minor,
           sum(seller_discount_minor)::bigint AS seller_discount_minor,
           sum(buyer_product_subtotal_minor)::bigint AS buyer_product_subtotal_minor
    FROM mart.completed_commercial_line_sales
    GROUP BY shop_id, currency, sku_id
), refunds AS (
    SELECT shop_id, currency, sku_id,
           max(seller_sku) AS seller_sku,
           max(sku_name) AS sku_name,
           max(product_name) AS product_name,
           count(DISTINCT return_id)::integer AS completed_refunds,
           count(*)::integer AS refunded_lines,
           sum(refund_subtotal_minor)::bigint AS refund_product_subtotal_minor,
           sum(refund_amount_minor)::bigint AS refund_total_minor
    FROM mart.refund_line_item_latest
    GROUP BY shop_id, currency, sku_id
)
SELECT COALESCE(s.shop_id, r.shop_id) AS shop_id,
       COALESCE(s.currency, r.currency) AS currency,
       COALESCE(s.sku_id, r.sku_id) AS sku_id,
       COALESCE(s.seller_sku, r.seller_sku) AS seller_sku,
       COALESCE(s.sku_name, r.sku_name) AS sku_name,
       COALESCE(s.product_name, r.product_name) AS product_name,
       COALESCE(s.sold_orders, 0) AS sold_orders,
       COALESCE(s.sold_lines, 0) AS sold_lines,
       s.gross_catalog_value_minor,
       s.platform_discount_minor,
       s.seller_discount_minor,
       s.buyer_product_subtotal_minor,
       COALESCE(r.completed_refunds, 0) AS completed_refunds,
       COALESCE(r.refunded_lines, 0) AS refunded_lines,
       r.refund_product_subtotal_minor,
       r.refund_total_minor
FROM sales AS s
FULL OUTER JOIN refunds AS r
  ON r.shop_id = s.shop_id
 AND r.currency = s.currency
 AND r.sku_id IS NOT DISTINCT FROM s.sku_id;

INSERT INTO meta.schema_migration (version, description)
VALUES (
    '010_platform_minimal_analytics',
    'P1A platform-only operating loop views: latest facts, finance bridge and SKU product performance'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
