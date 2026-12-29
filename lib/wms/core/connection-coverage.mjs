const COUNT_FIELDS = Object.freeze({
  sku: [
    'tiktok_total',
    'tiktok_identifier_present',
    'tiktok_empty_seller_sku',
    'wms_total',
    'wms_identifier_present',
    'wms_empty_identifier',
    'unique_candidates',
    'ambiguous_tiktok_records',
    'ambiguous_wms_records',
    'unmatched_tiktok_records',
    'unmatched_wms_records',
    'approved',
    'approved_target_missing',
  ],
  order: [
    'tiktok_total',
    'wms_total',
    'wms_tiktok_total',
    'wms_identifier_present',
    'wms_identifier_empty',
    'unique_candidates',
    'ambiguous_tiktok_records',
    'ambiguous_wms_records',
    'unmatched_tiktok_records',
    'unmatched_wms_records',
    'approved',
    'approved_target_missing',
  ],
  package: [
    'tiktok_total',
    'wms_total',
    'wms_identifier_present',
    'wms_identifier_empty',
    'unique_candidates',
    'ambiguous_tiktok_records',
    'ambiguous_wms_records',
    'unmatched_tiktok_records',
    'unmatched_wms_records',
    'approved',
    'approved_target_missing',
  ],
  return: [
    'tiktok_total',
    'wms_total',
    'wms_parent_order_reference_present',
    'wms_parent_order_reference_missing',
    'direct_candidates',
    'approved',
    'approved_target_missing',
  ],
  inventoryAuthority: [
    'inventory_warehouses',
    'covered_warehouses',
    'proposed',
    'approved',
    'rejected',
    'retired',
  ],
});

function count(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(Math.trunc(parsed), Number.MAX_SAFE_INTEGER)
    : 0;
}

function countsOnly(row, fields) {
  const output = {};
  for (const field of fields) {
    output[field] = count(row?.[field]);
  }
  return output;
}

export function normalizeConnectionCoverage(input = {}) {
  const inventoryAuthority = countsOnly(
    input.inventoryAuthority,
    COUNT_FIELDS.inventoryAuthority,
  );
  const returns = countsOnly(input.return, COUNT_FIELDS.return);
  return {
    sku: countsOnly(input.sku, COUNT_FIELDS.sku),
    order: countsOnly(input.order, COUNT_FIELDS.order),
    package: countsOnly(input.package, COUNT_FIELDS.package),
    return: {
      ...returns,
      direct_identifier_available: false,
      requires_parent_order_link: true,
    },
    inventoryAuthority: {
      ...inventoryAuthority,
      missing_warehouses: Math.max(
        0,
        inventoryAuthority.inventory_warehouses -
          inventoryAuthority.covered_warehouses,
      ),
    },
  };
}

const SKU_SQL = `
  WITH tiktok_current AS (
    SELECT DISTINCT ON (shop_id, product_id, sku_id)
           product_id, sku_id, seller_sku
      FROM core.product_sku_snapshot
     WHERE shop_id = $1
     ORDER BY shop_id, product_id, sku_id, fetched_at DESC,
              created_at DESC, record_hash DESC
  ),
  wms_current AS (
    SELECT DISTINCT ON (
             source_account_id, external_product_id, external_sku
           )
           observation_id, external_product_id, external_sku, item_id
      FROM wms.item_source_record
     WHERE source_account_id = $2::uuid
     ORDER BY source_account_id, external_product_id, external_sku,
              fetched_at DESC, observation_id DESC
  ),
  pair_members AS (
    SELECT t.product_id || ':' || t.sku_id AS tiktok_key,
           w.external_product_id || ':' || w.external_sku AS wms_key
      FROM tiktok_current t
      JOIN wms_current w
        ON w.external_sku = t.seller_sku
      WHERE t.seller_sku IS NOT NULL AND t.seller_sku <> ''
    UNION ALL
    SELECT t.product_id || ':' || t.sku_id,
           w.external_product_id || ':' || w.external_sku
      FROM tiktok_current t
      JOIN wms.item_identifier i
        ON i.identifier_value = t.seller_sku
       AND i.identifier_type IN ('sku', 'merchant_code', 'central_code')
      JOIN wms_current w
        ON w.observation_id = i.item_source_observation_id
      WHERE t.seller_sku IS NOT NULL AND t.seller_sku <> ''
  ),
  pairs AS (
    SELECT DISTINCT tiktok_key, wms_key FROM pair_members
  ),
  pair_counts AS (
    SELECT tiktok_key, wms_key,
           count(*) OVER (PARTITION BY tiktok_key) AS tiktok_candidates,
           count(*) OVER (PARTITION BY wms_key) AS wms_candidates
      FROM pairs
  ),
  approved_mappings AS (
    SELECT tiktok_product_id, tiktok_sku_id, item_id,
           external_product_id, external_sku
      FROM wms.channel_catalog_mapping
     WHERE shop_id = $1
       AND source_account_id = $2::uuid
       AND provider_code = $3
       AND mapping_role = 'primary'
       AND status = 'approved'
  )
  SELECT
    (SELECT count(*)::int FROM tiktok_current) AS tiktok_total,
    (SELECT count(*)::int FROM tiktok_current
      WHERE seller_sku IS NOT NULL AND seller_sku <> '') AS tiktok_identifier_present,
    (SELECT count(*)::int FROM tiktok_current
      WHERE seller_sku IS NULL OR seller_sku = '') AS tiktok_empty_seller_sku,
    (SELECT count(*)::int FROM wms_current) AS wms_total,
    (SELECT count(*)::int FROM wms_current
      WHERE external_sku IS NOT NULL AND external_sku <> '') AS wms_identifier_present,
    (SELECT count(*)::int FROM wms_current
      WHERE external_sku IS NULL OR external_sku = '') AS wms_empty_identifier,
    (SELECT count(*)::int FROM pair_counts
      WHERE tiktok_candidates = 1 AND wms_candidates = 1) AS unique_candidates,
    (SELECT count(*)::int FROM (
       SELECT tiktok_key FROM pair_counts
        GROUP BY tiktok_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_tiktok_records,
    (SELECT count(*)::int FROM (
       SELECT wms_key FROM pair_counts
        GROUP BY wms_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_wms_records,
    (SELECT count(*)::int FROM tiktok_current t
      WHERE t.seller_sku IS NOT NULL AND t.seller_sku <> ''
        AND NOT EXISTS (
          SELECT 1 FROM pairs p
           WHERE p.tiktok_key = t.product_id || ':' || t.sku_id
        )) AS unmatched_tiktok_records,
    (SELECT count(*)::int FROM wms_current w
      WHERE w.external_sku IS NOT NULL AND w.external_sku <> ''
        AND NOT EXISTS (
          SELECT 1 FROM pairs p
           WHERE p.wms_key = w.external_product_id || ':' || w.external_sku
        )) AS unmatched_wms_records,
    (SELECT count(*)::int FROM approved_mappings) AS approved,
    (SELECT count(*)::int FROM approved_mappings a
      WHERE NOT EXISTS (
              SELECT 1 FROM tiktok_current t
               WHERE t.product_id = a.tiktok_product_id
                 AND t.sku_id = a.tiktok_sku_id
            )
         OR NOT EXISTS (
              SELECT 1 FROM wms_current w
               WHERE w.external_product_id = a.external_product_id
                 AND w.external_sku = a.external_sku
            )) AS approved_target_missing
`;

const ORDER_SQL = `
  WITH tiktok_current AS (
    SELECT DISTINCT ON (shop_id, order_id) order_id
      FROM core.order_snapshot
     WHERE shop_id = $1
     ORDER BY shop_id, order_id, fetched_at DESC,
              created_at DESC, record_hash DESC
  ),
  wms_current AS (
    SELECT external_order_id, marketplace, order_number
      FROM wms.outbound_order_current_v1
     WHERE source_account_id = $2::uuid
       AND provider_code = $3
  ),
  eligible AS (
    SELECT external_order_id, order_number
      FROM wms_current
     WHERE marketplace = 'TIKTOK'
       AND order_number IS NOT NULL AND order_number <> ''
  ),
  pairs AS (
    SELECT e.order_number AS wms_key, t.order_id AS tiktok_key
      FROM eligible e
      JOIN tiktok_current t ON t.order_id = e.order_number
  ),
  pair_counts AS (
    SELECT wms_key, tiktok_key,
           count(*) OVER (PARTITION BY tiktok_key) AS tiktok_candidates,
           count(*) OVER (PARTITION BY wms_key) AS wms_candidates
      FROM pairs
  ),
  links AS (
    SELECT left_record_key, right_record_key
      FROM wms.external_record_link
     WHERE shop_id = $1
       AND left_domain = 'wms' AND left_record_type = 'outbound_order'
       AND right_domain = 'tiktok' AND right_record_type = 'order'
       AND status = 'approved'
  )
  SELECT
    (SELECT count(*)::int FROM tiktok_current) AS tiktok_total,
    (SELECT count(*)::int FROM wms_current) AS wms_total,
    (SELECT count(*)::int FROM wms_current
      WHERE marketplace = 'TIKTOK') AS wms_tiktok_total,
    (SELECT count(*)::int FROM wms_current
      WHERE marketplace = 'TIKTOK'
        AND order_number IS NOT NULL AND order_number <> '') AS wms_identifier_present,
    (SELECT count(*)::int FROM wms_current
      WHERE marketplace = 'TIKTOK'
        AND (order_number IS NULL OR order_number = '')) AS wms_identifier_empty,
    (SELECT count(*)::int FROM pair_counts
      WHERE wms_candidates = 1 AND tiktok_candidates = 1) AS unique_candidates,
    (SELECT count(*)::int FROM (
       SELECT tiktok_key FROM pair_counts
        GROUP BY tiktok_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_tiktok_records,
    (SELECT count(*)::int FROM (
       SELECT wms_key FROM pair_counts
        GROUP BY wms_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_wms_records,
    (SELECT count(*)::int FROM tiktok_current t
      WHERE NOT EXISTS (
        SELECT 1 FROM pairs p WHERE p.tiktok_key = t.order_id
      )) AS unmatched_tiktok_records,
    (SELECT count(*)::int FROM eligible e
      WHERE NOT EXISTS (
        SELECT 1 FROM pairs p WHERE p.wms_key = e.order_number
      )) AS unmatched_wms_records,
    (SELECT count(*)::int FROM links) AS approved,
    (SELECT count(*)::int FROM links l
      WHERE NOT EXISTS (
              SELECT 1 FROM tiktok_current t
               WHERE t.order_id = l.right_record_key
            )
         OR NOT EXISTS (
              SELECT 1 FROM wms_current w
               WHERE w.order_number = l.left_record_key
            )) AS approved_target_missing
`;

const PACKAGE_SQL = `
  WITH tiktok_packages AS (
    SELECT package_id
      FROM (
        SELECT package_id
          FROM core.order_package_snapshot
         WHERE shop_id = $1
        UNION ALL
        SELECT package_id
          FROM core.fulfillment_package_snapshot
         WHERE shop_id = $1
      ) snapshots
     GROUP BY package_id
  ),
  wms_current AS (
    SELECT external_package_id, marketplace_package_id
      FROM wms.shipment_package_current_v1
     WHERE source_account_id = $2::uuid
       AND provider_code = $3
  ),
  eligible AS (
    SELECT external_package_id, marketplace_package_id
      FROM wms_current
     WHERE marketplace_package_id IS NOT NULL
       AND marketplace_package_id <> ''
  ),
  pairs AS (
    SELECT e.marketplace_package_id AS wms_key,
           t.package_id AS tiktok_key
      FROM eligible e
      JOIN tiktok_packages t
        ON t.package_id = e.marketplace_package_id
  ),
  pair_counts AS (
    SELECT wms_key, tiktok_key,
           count(*) OVER (PARTITION BY tiktok_key) AS tiktok_candidates,
           count(*) OVER (PARTITION BY wms_key) AS wms_candidates
      FROM pairs
  ),
  links AS (
    SELECT left_record_key, right_record_key
      FROM wms.external_record_link
     WHERE shop_id = $1
       AND left_domain = 'wms' AND left_record_type = 'shipment_package'
       AND right_domain = 'tiktok' AND right_record_type = 'package'
       AND status = 'approved'
  )
  SELECT
    (SELECT count(*)::int FROM tiktok_packages) AS tiktok_total,
    (SELECT count(*)::int FROM wms_current) AS wms_total,
    (SELECT count(*)::int FROM wms_current
      WHERE marketplace_package_id IS NOT NULL
        AND marketplace_package_id <> '') AS wms_identifier_present,
    (SELECT count(*)::int FROM wms_current
      WHERE marketplace_package_id IS NULL
         OR marketplace_package_id = '') AS wms_identifier_empty,
    (SELECT count(*)::int FROM pair_counts
      WHERE wms_candidates = 1 AND tiktok_candidates = 1) AS unique_candidates,
    (SELECT count(*)::int FROM (
       SELECT tiktok_key FROM pair_counts
        GROUP BY tiktok_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_tiktok_records,
    (SELECT count(*)::int FROM (
       SELECT wms_key FROM pair_counts
        GROUP BY wms_key HAVING count(*) > 1
     ) ambiguous) AS ambiguous_wms_records,
    (SELECT count(*)::int FROM tiktok_packages t
      WHERE NOT EXISTS (
        SELECT 1 FROM pairs p WHERE p.tiktok_key = t.package_id
      )) AS unmatched_tiktok_records,
    (SELECT count(*)::int FROM eligible e
      WHERE NOT EXISTS (
        SELECT 1 FROM pairs p WHERE p.wms_key = e.marketplace_package_id
      )) AS unmatched_wms_records,
    (SELECT count(*)::int FROM links) AS approved,
    (SELECT count(*)::int FROM links l
      WHERE NOT EXISTS (
              SELECT 1 FROM tiktok_packages t
               WHERE t.package_id = l.right_record_key
            )
         OR NOT EXISTS (
              SELECT 1 FROM wms_current w
               WHERE w.marketplace_package_id = l.left_record_key
            )) AS approved_target_missing
`;

const RETURN_SQL = `
  WITH tiktok_returns AS (
    SELECT DISTINCT ON (shop_id, return_id) return_id
      FROM core.return_snapshot
     WHERE shop_id = $1
     ORDER BY shop_id, return_id, fetched_at DESC,
              created_at DESC, record_hash DESC
  ),
  wms_returns AS (
    SELECT external_return_id, external_original_order_id
      FROM wms.return_order_current_v1
     WHERE source_account_id = $2::uuid
       AND provider_code = $3
  ),
  links AS (
    SELECT left_record_key, right_record_key
      FROM wms.external_record_link
     WHERE shop_id = $1
       AND left_domain = 'wms' AND left_record_type = 'return_order'
       AND right_domain = 'tiktok' AND right_record_type = 'return'
       AND status = 'approved'
  )
  SELECT
    (SELECT count(*)::int FROM tiktok_returns) AS tiktok_total,
    (SELECT count(*)::int FROM wms_returns) AS wms_total,
    (SELECT count(*)::int FROM wms_returns
      WHERE external_original_order_id IS NOT NULL
        AND external_original_order_id <> '') AS wms_parent_order_reference_present,
    (SELECT count(*)::int FROM wms_returns
      WHERE external_original_order_id IS NULL
         OR external_original_order_id = '') AS wms_parent_order_reference_missing,
    0::int AS direct_candidates,
    (SELECT count(*)::int FROM links) AS approved,
    (SELECT count(*)::int FROM links l
      WHERE NOT EXISTS (
              SELECT 1 FROM tiktok_returns t
               WHERE t.return_id = l.right_record_key
            )
         OR NOT EXISTS (
              SELECT 1 FROM wms_returns w
               WHERE w.external_return_id = l.left_record_key
            )) AS approved_target_missing
`;

const AUTHORITY_SQL = `
  WITH inventory_warehouses AS (
    SELECT external_warehouse_id, physical_warehouse_id
      FROM wms.inventory_balance_current_v1
     WHERE source_account_id = $2::uuid
     GROUP BY external_warehouse_id, physical_warehouse_id
  ),
  authority AS (
    SELECT status, external_warehouse_id, physical_warehouse_id
      FROM wms.inventory_authority
     WHERE shop_id = $1
       AND source_account_id = $2::uuid
       AND provider_code = $3
  )
  SELECT
    (SELECT count(*)::int FROM inventory_warehouses) AS inventory_warehouses,
    (SELECT count(*)::int FROM inventory_warehouses w
      WHERE EXISTS (
        SELECT 1 FROM authority a
         WHERE a.status = 'approved'
           AND (
             a.external_warehouse_id = w.external_warehouse_id
             OR (
               a.physical_warehouse_id IS NOT NULL
               AND a.physical_warehouse_id = w.physical_warehouse_id
             )
           )
      )) AS covered_warehouses,
    (SELECT count(*)::int FROM authority
      WHERE status = 'proposed') AS proposed,
    (SELECT count(*)::int FROM authority
      WHERE status = 'approved') AS approved,
    (SELECT count(*)::int FROM authority
      WHERE status = 'rejected') AS rejected,
    (SELECT count(*)::int FROM authority
      WHERE status = 'retired') AS retired
`;

export async function auditWmsConnectionCoverage({
  pool,
  shopId,
  sourceAccountId,
  providerCode = 'boostware',
}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('PostgreSQL pool required');
  }
  if (typeof shopId !== 'string' || shopId.trim().length === 0) {
    throw new Error('shopId must be a non-empty string');
  }
  if (
    typeof sourceAccountId !== 'string' ||
    sourceAccountId.trim().length === 0
  ) {
    throw new Error('sourceAccountId must be a non-empty string');
  }
  if (
    typeof providerCode !== 'string'
    || !/^[a-z][a-z0-9_]{1,63}$/.test(providerCode)
  ) {
    throw new Error('providerCode must be a valid WMS provider code');
  }
  const [sku, order, packages, returns, inventoryAuthority] =
    await Promise.all([
      pool.query(SKU_SQL, [shopId, sourceAccountId, providerCode]),
      pool.query(ORDER_SQL, [shopId, sourceAccountId, providerCode]),
      pool.query(PACKAGE_SQL, [shopId, sourceAccountId, providerCode]),
      pool.query(RETURN_SQL, [shopId, sourceAccountId, providerCode]),
      pool.query(AUTHORITY_SQL, [shopId, sourceAccountId, providerCode]),
    ]);
  return normalizeConnectionCoverage({
    sku: sku.rows[0],
    order: order.rows[0],
    package: packages.rows[0],
    return: returns.rows[0],
    inventoryAuthority: inventoryAuthority.rows[0],
  });
}

export const wmsConnectionCoverageInternals = Object.freeze({
  SKU_SQL,
  ORDER_SQL,
  PACKAGE_SQL,
  RETURN_SQL,
  AUTHORITY_SQL,
});
