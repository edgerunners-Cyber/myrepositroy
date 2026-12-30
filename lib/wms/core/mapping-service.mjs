const DECISIONS = new Set(['approved', 'rejected', 'retired']);
const REVIEW_ACTION_DECISIONS = new Map([
  ['approve', 'approved'],
  ['reject', 'rejected'],
  ['retire', 'retired'],
]);

export function reviewDecisionForAction(action) {
  const decision = REVIEW_ACTION_DECISIONS.get(action);
  if (!decision) {
    throw new Error('Review action must be approve, reject or retire');
  }
  return decision;
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

// `$1` is the shop ID and `$2` is the source account UUID wherever this
// fragment is used. External links do not store provider ownership, so only
// links uniquely attributable through a current WMS record are in scope.
export const PROVIDER_SCOPED_EXTERNAL_LINK_SQL = `
  link.left_domain = 'wms'
  AND (
    (
      link.left_record_type = 'outbound_order'
      AND link.right_domain = 'tiktok'
      AND link.right_record_type = 'order'
      AND EXISTS (
        SELECT 1
          FROM wms.outbound_order_current_v1 current_record
         WHERE current_record.source_account_id = $2::uuid
           AND current_record.marketplace = 'TIKTOK'
           AND current_record.order_number = link.left_record_key
      )
      AND NOT EXISTS (
        SELECT 1
          FROM wms.outbound_order_current_v1 other_record
         WHERE other_record.source_account_id <> $2::uuid
           AND other_record.marketplace = 'TIKTOK'
           AND other_record.order_number = link.left_record_key
      )
    )
    OR (
      link.left_record_type = 'shipment_package'
      AND link.right_domain = 'tiktok'
      AND link.right_record_type = 'package'
      AND EXISTS (
        SELECT 1
          FROM wms.shipment_package_current_v1 current_record
         WHERE current_record.source_account_id = $2::uuid
           AND current_record.marketplace_package_id = link.left_record_key
      )
      AND NOT EXISTS (
        SELECT 1
          FROM wms.shipment_package_current_v1 other_record
         WHERE other_record.source_account_id <> $2::uuid
           AND other_record.marketplace_package_id = link.left_record_key
      )
    )
  )
`;

function requirePositiveId(value, label) {
  const normalized =
    typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
      ? Number(value)
      : value;
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new Error(`${label} must be one positive integer ID`);
  }
  return normalized;
}

function requireEvidence(value) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length === 0
  ) {
    throw new Error('evidence must be a non-empty object');
  }
  return value;
}

function reviewInput(input) {
  if (
    !input ||
    Array.isArray(input.mappingIds) ||
    Array.isArray(input.ids)
  ) {
    throw new Error('Review accepts one mapping ID only; batch review is forbidden');
  }
  const decision = requireText(input.decision, 'decision');
  if (!DECISIONS.has(decision)) {
    throw new Error('decision must be approved, rejected or retired');
  }
  return {
    entityId: requirePositiveId(input.mappingId, 'mappingId'),
    decision,
    reviewedBy: requireText(input.reviewedBy, 'reviewedBy'),
    evidence: requireEvidence(input.evidence),
    reviewedAt: input.reviewedAt ?? new Date().toISOString(),
  };
}

async function recordReview(client, entityType, input) {
  await client.query(
    `INSERT INTO wms.review_event (
       entity_type, entity_id, decision, reviewed_by, evidence, reviewed_at
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      entityType,
      input.entityId,
      input.decision,
      input.reviewedBy,
      JSON.stringify(input.evidence),
      input.reviewedAt,
    ],
  );
}

export class WmsMappingService {
  constructor({ pool }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('PostgreSQL pool required');
    }
    this.pool = pool;
  }

  async proposeExactSkuMappings({
    shopId,
    sourceAccountId,
    providerCode = null,
  }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    let resolvedProviderCode = providerCode;
    if (!resolvedProviderCode) {
      const provider = await this.pool.query(
        `SELECT provider_code
           FROM wms.source_account
          WHERE source_account_id = $1::uuid
            AND enabled = true`,
        [sourceAccountId],
      );
      resolvedProviderCode = provider.rows[0]?.provider_code ?? null;
    }
    requireText(resolvedProviderCode, 'providerCode');
    const result = await this.pool.query(
      `WITH tiktok_current AS (
         SELECT DISTINCT ON (shop_id, product_id, sku_id)
                shop_id, product_id, sku_id, seller_sku,
                record_hash, fetched_at
           FROM core.product_sku_snapshot
          WHERE shop_id = $1
          ORDER BY shop_id, product_id, sku_id, fetched_at DESC
       ),
       wms_current AS (
         SELECT DISTINCT ON (
                  source_account_id, external_product_id, external_sku
                )
                observation_id, source_account_id,
                external_product_id, external_sku,
                item_id, record_hash, fetched_at
           FROM wms.item_source_record
          WHERE source_account_id = $2
          ORDER BY source_account_id, external_product_id, external_sku,
                   fetched_at DESC, observation_id DESC
       ),
       exact_pairs AS (
         SELECT t.shop_id, t.product_id AS tiktok_product_id,
                t.sku_id AS tiktok_sku_id, t.seller_sku,
                t.record_hash AS tiktok_record_hash,
                t.fetched_at AS tiktok_fetched_at,
                w.external_product_id, w.external_sku, w.item_id,
                w.record_hash AS wms_record_hash,
                w.fetched_at AS wms_fetched_at,
                'external_sku_exact'::text AS evidence_type
           FROM tiktok_current t
           JOIN wms_current w
             ON w.external_sku = t.seller_sku
         UNION ALL
         SELECT t.shop_id, t.product_id,
                t.sku_id, t.seller_sku,
                t.record_hash, t.fetched_at,
                w.external_product_id, w.external_sku, w.item_id,
                w.record_hash, w.fetched_at,
                'item_identifier_' || i.identifier_type || '_exact'
           FROM tiktok_current t
           JOIN wms.item_identifier i
             ON i.identifier_value = t.seller_sku
            AND i.identifier_type IN ('sku', 'merchant_code', 'central_code')
           JOIN wms_current w
             ON w.observation_id = i.item_source_observation_id
       ),
       grouped AS (
         SELECT shop_id, tiktok_product_id, tiktok_sku_id, seller_sku,
                tiktok_record_hash, tiktok_fetched_at,
                external_product_id, external_sku, item_id,
                wms_record_hash, wms_fetched_at,
                array_agg(DISTINCT evidence_type ORDER BY evidence_type)
                  AS evidence_types
           FROM exact_pairs
          GROUP BY shop_id, tiktok_product_id, tiktok_sku_id, seller_sku,
                   tiktok_record_hash, tiktok_fetched_at,
                   external_product_id, external_sku, item_id,
                   wms_record_hash, wms_fetched_at
       ),
       ranked AS (
         SELECT g.*,
                count(*) OVER (
                  PARTITION BY shop_id, tiktok_product_id, tiktok_sku_id
                ) AS tiktok_candidate_count,
                count(*) OVER (
                  PARTITION BY source_account_id, external_product_id,
                               external_sku
                ) AS wms_candidate_count
           FROM (
             SELECT g.*, $2::text AS source_account_id
               FROM grouped g
           ) g
       )
       INSERT INTO wms.channel_catalog_mapping (
         shop_id, tiktok_product_id, tiktok_sku_id,
         provider_code, source_account_id,
         external_product_id, external_sku, item_id,
         mapping_role, status, evidence, proposed_by
       )
       SELECT r.shop_id, r.tiktok_product_id, r.tiktok_sku_id,
              $3::text, $2::uuid,
              r.external_product_id, r.external_sku, r.item_id,
              'primary', 'proposed',
              jsonb_build_object(
                'rule', 'exact_sku_match_only',
                'evidence_types', to_jsonb(r.evidence_types),
                'tiktok_record_hash', r.tiktok_record_hash,
                'tiktok_fetched_at', r.tiktok_fetched_at,
                'wms_record_hash', r.wms_record_hash,
                'wms_fetched_at', r.wms_fetched_at
              ),
              'exact_sku_match_policy'
         FROM ranked r
        WHERE r.tiktok_candidate_count = 1
          AND r.wms_candidate_count = 1
          AND NOT EXISTS (
            SELECT 1
              FROM wms.channel_catalog_mapping existing
             WHERE existing.shop_id = r.shop_id
               AND existing.tiktok_product_id = r.tiktok_product_id
               AND existing.tiktok_sku_id = r.tiktok_sku_id
               AND existing.provider_code = $3::text
               AND existing.source_account_id = $2::uuid
               AND existing.mapping_role = 'primary'
               AND existing.status IN ('proposed', 'approved')
          )
          AND NOT EXISTS (
            SELECT 1
              FROM wms.channel_catalog_mapping reviewed
             WHERE reviewed.shop_id = r.shop_id
               AND reviewed.tiktok_product_id = r.tiktok_product_id
               AND reviewed.tiktok_sku_id = r.tiktok_sku_id
               AND reviewed.provider_code = $3::text
               AND reviewed.source_account_id = $2::uuid
               AND reviewed.external_product_id = r.external_product_id
               AND reviewed.external_sku = r.external_sku
               AND reviewed.mapping_role = 'primary'
               AND reviewed.status IN ('rejected', 'retired')
          )
       ON CONFLICT DO NOTHING
       RETURNING mapping_id, shop_id, tiktok_product_id, tiktok_sku_id,
                 provider_code, source_account_id, external_product_id,
                 external_sku, item_id, status, evidence`,
      [shopId, sourceAccountId, resolvedProviderCode],
    );
    return result.rows.map((row) => ({
      mappingId: String(row.mapping_id),
      shopId: row.shop_id,
      tiktokProductId: row.tiktok_product_id,
      tiktokSkuId: row.tiktok_sku_id,
      providerCode: row.provider_code,
      sourceAccountId: row.source_account_id,
      externalProductId: row.external_product_id,
      externalSku: row.external_sku,
      itemId: row.item_id,
      status: row.status,
      evidence: row.evidence,
    }));
  }

  async proposeExactOrderLinks({ shopId, sourceAccountId }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    const result = await this.pool.query(
      `WITH tiktok_current AS (
         SELECT DISTINCT ON (shop_id, order_id)
                order_id, record_hash, fetched_at
           FROM core.order_snapshot
          WHERE shop_id = $1
          ORDER BY shop_id, order_id, fetched_at DESC,
                   created_at DESC, record_hash DESC
       ),
       wms_current AS (
         SELECT external_order_id, order_number, record_hash, fetched_at
           FROM wms.outbound_order_current_v1
          WHERE source_account_id = $2::uuid
            AND marketplace = 'TIKTOK'
            AND order_number IS NOT NULL
            AND order_number <> ''
       ),
       exact_pairs AS (
         SELECT w.order_number AS wms_record_key,
                t.order_id AS tiktok_record_key,
                w.record_hash AS wms_record_hash,
                w.fetched_at AS wms_fetched_at,
                t.record_hash AS tiktok_record_hash,
                t.fetched_at AS tiktok_fetched_at
           FROM wms_current w
           JOIN tiktok_current t
             ON t.order_id = w.order_number
       ),
       ranked AS (
         SELECT p.*,
                count(*) OVER (
                  PARTITION BY wms_record_key
                )::int AS wms_candidate_count,
                count(*) OVER (
                  PARTITION BY tiktok_record_key
                )::int AS tiktok_candidate_count
           FROM exact_pairs p
       )
       INSERT INTO wms.external_record_link (
         shop_id, left_domain, left_record_type, left_record_key,
         right_domain, right_record_type, right_record_key,
         status, evidence, valid_from, proposed_by
       )
       SELECT $1, 'wms', 'outbound_order', r.wms_record_key,
              'tiktok', 'order', r.tiktok_record_key,
              'proposed',
              jsonb_build_object(
                'rule', 'exact_order_number_only',
                'evidence_type', 'wms_order_number_to_tiktok_order_id',
                'wms_record_hash', r.wms_record_hash,
                'wms_fetched_at', r.wms_fetched_at,
                'tiktok_record_hash', r.tiktok_record_hash,
                'tiktok_fetched_at', r.tiktok_fetched_at,
                'wms_candidate_count', r.wms_candidate_count,
                'tiktok_candidate_count', r.tiktok_candidate_count
              ),
              now(),
              'exact_order_link_policy'
         FROM ranked r
        WHERE r.wms_candidate_count = 1
          AND r.tiktok_candidate_count = 1
          AND NOT EXISTS (
            SELECT 1
              FROM wms.external_record_link existing
             WHERE existing.left_domain = 'wms'
               AND existing.left_record_type = 'outbound_order'
               AND existing.left_record_key = r.wms_record_key
               AND existing.right_domain = 'tiktok'
               AND existing.right_record_type = 'order'
               AND existing.right_record_key = r.tiktok_record_key
               AND existing.status IN (
                 'proposed', 'approved', 'rejected', 'retired'
               )
          )
       ON CONFLICT DO NOTHING
       RETURNING link_id, left_record_key, right_record_key, status,
                 evidence, valid_from`,
      [shopId, sourceAccountId],
    );
    return result.rows.map((row) => ({
      linkId: String(row.link_id),
      leftDomain: 'wms',
      leftRecordType: 'outbound_order',
      rightDomain: 'tiktok',
      rightRecordType: 'order',
      status: row.status,
      evidence: row.evidence,
      validFrom: row.valid_from,
    }));
  }

  async proposeExactPackageLinks({ shopId, sourceAccountId }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    const result = await this.pool.query(
      `WITH tiktok_packages AS (
         SELECT DISTINCT ON (package_id)
                package_id, record_hash, fetched_at
           FROM (
             SELECT package_id, record_hash, fetched_at
               FROM core.order_package_snapshot
              WHERE shop_id = $1
             UNION ALL
             SELECT package_id, record_hash, fetched_at
               FROM core.fulfillment_package_snapshot
              WHERE shop_id = $1
           ) snapshots
          ORDER BY package_id, fetched_at DESC, record_hash DESC
       ),
       wms_current AS (
         SELECT external_package_id, marketplace_package_id,
                record_hash, fetched_at
           FROM wms.shipment_package_current_v1
          WHERE source_account_id = $2::uuid
            AND marketplace_package_id IS NOT NULL
            AND marketplace_package_id <> ''
       ),
       exact_pairs AS (
         SELECT w.marketplace_package_id AS wms_record_key,
                t.package_id AS tiktok_record_key,
                w.record_hash AS wms_record_hash,
                w.fetched_at AS wms_fetched_at,
                t.record_hash AS tiktok_record_hash,
                t.fetched_at AS tiktok_fetched_at
           FROM wms_current w
           JOIN tiktok_packages t
             ON t.package_id = w.marketplace_package_id
       ),
       ranked AS (
         SELECT p.*,
                count(*) OVER (
                  PARTITION BY wms_record_key
                )::int AS wms_candidate_count,
                count(*) OVER (
                  PARTITION BY tiktok_record_key
                )::int AS tiktok_candidate_count
           FROM exact_pairs p
       )
       INSERT INTO wms.external_record_link (
         shop_id, left_domain, left_record_type, left_record_key,
         right_domain, right_record_type, right_record_key,
         status, evidence, valid_from, proposed_by
       )
       SELECT $1, 'wms', 'shipment_package', r.wms_record_key,
              'tiktok', 'package', r.tiktok_record_key,
              'proposed',
              jsonb_build_object(
                'rule', 'exact_marketplace_package_id_only',
                'evidence_type', 'wms_marketplace_package_id_to_tiktok_package_id',
                'wms_record_hash', r.wms_record_hash,
                'wms_fetched_at', r.wms_fetched_at,
                'tiktok_record_hash', r.tiktok_record_hash,
                'tiktok_fetched_at', r.tiktok_fetched_at,
                'wms_candidate_count', r.wms_candidate_count,
                'tiktok_candidate_count', r.tiktok_candidate_count
              ),
              now(),
              'exact_package_link_policy'
         FROM ranked r
        WHERE r.wms_candidate_count = 1
          AND r.tiktok_candidate_count = 1
          AND NOT EXISTS (
            SELECT 1
              FROM wms.external_record_link existing
             WHERE existing.left_domain = 'wms'
               AND existing.left_record_type = 'shipment_package'
               AND existing.left_record_key = r.wms_record_key
               AND existing.right_domain = 'tiktok'
               AND existing.right_record_type = 'package'
               AND existing.right_record_key = r.tiktok_record_key
               AND existing.status IN (
                 'proposed', 'approved', 'rejected', 'retired'
               )
          )
       ON CONFLICT DO NOTHING
       RETURNING link_id, left_record_key, right_record_key, status,
                 evidence, valid_from`,
      [shopId, sourceAccountId],
    );
    return result.rows.map((row) => ({
      linkId: String(row.link_id),
      leftDomain: 'wms',
      leftRecordType: 'shipment_package',
      rightDomain: 'tiktok',
      rightRecordType: 'package',
      status: row.status,
      evidence: row.evidence,
      validFrom: row.valid_from,
    }));
  }

  async reviewSkuMapping(input) {
    const review = reviewInput(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const mapping = (await client.query(
        `SELECT mapping.mapping_id,
                mapping.tiktok_product_id,
                mapping.tiktok_sku_id,
                mapping.external_sku,
                identity.state AS sku_identity_state,
                identity.sku_key,
                identity.bound_product_id,
                latest.seller_sku,
                observed.tiktok_owner_count,
                observed.wms_owner_count
           FROM wms.channel_catalog_mapping mapping
           LEFT JOIN LATERAL (
             SELECT snapshot.seller_sku
               FROM core.product_sku_snapshot snapshot
              WHERE snapshot.shop_id = mapping.shop_id
                AND snapshot.product_id = mapping.tiktok_product_id
                AND snapshot.sku_id = mapping.tiktok_sku_id
              ORDER BY snapshot.fetched_at DESC, snapshot.record_hash DESC
              LIMIT 1
           ) latest ON true
           LEFT JOIN workflow_platform.sku_identity identity
             ON identity.sku_key = workflow_platform.normalize_sku_key(
                 mapping.external_sku
             )
           LEFT JOIN LATERAL (
             SELECT
               count(DISTINCT owner_ref)
                 FILTER (WHERE owner_domain = 'tiktok_shop')::int
                 AS tiktok_owner_count,
               count(DISTINCT owner_ref)
                 FILTER (WHERE owner_domain = 'wms_item')::int
                 AS wms_owner_count
               FROM workflow_platform.sku_identity_observation observation
              WHERE observation.sku_key
                = workflow_platform.normalize_sku_key(mapping.external_sku)
           ) observed ON true
          WHERE mapping.mapping_id = $1
          FOR UPDATE OF mapping`,
        [review.entityId],
      )).rows[0];
      if (!mapping) {
        throw new Error('SKU mapping not found or transition not allowed');
      }
      if (review.decision === 'approved') {
        if (!mapping.sku_identity_state) {
          const error = new Error(
            'WMS SKU identity has not been observed in the global registry',
          );
          error.code = 'WMS_SKU_IDENTITY_NOT_REGISTERED';
          throw error;
        }
        if (
          mapping.sku_identity_state === 'observed_conflict'
          || Number(mapping.tiktok_owner_count) > 1
          || Number(mapping.wms_owner_count) > 1
        ) {
          const error = new Error(
            'WMS SKU identity is globally conflicted',
          );
          error.code = 'WMS_SKU_IDENTITY_CONFLICT';
          throw error;
        }
        if (
          mapping.sku_identity_state === 'observed_unique'
          && (
            !mapping.seller_sku
            || mapping.sku_key
              !== mapping.seller_sku.trim().normalize('NFKC').toUpperCase()
          )
        ) {
          const error = new Error(
            'WMS SKU does not exactly match the TikTok seller SKU identity',
          );
          error.code = 'WMS_SKU_IDENTITY_MISMATCH';
          throw error;
        }
        if (
          mapping.sku_identity_state === 'bound'
          && mapping.bound_product_id !== mapping.tiktok_product_id
        ) {
          const error = new Error(
            'Bound global SKU belongs to another product',
          );
          error.code = 'WMS_SKU_PRODUCT_MISMATCH';
          throw error;
        }
        if (
          !['observed_unique', 'bound'].includes(
            mapping.sku_identity_state,
          )
        ) {
          const error = new Error(
            'WMS SKU identity is not approved for inventory binding',
          );
          error.code = 'WMS_SKU_IDENTITY_NOT_BINDABLE';
          throw error;
        }
      }
      const updated = await client.query(
        `UPDATE wms.channel_catalog_mapping
            SET status = $2,
                reviewed_by = $3,
                reviewed_at = $4,
                evidence = evidence || $5::jsonb
          WHERE mapping_id = $1
            AND (
              (status = 'proposed' AND $2 IN ('approved', 'rejected'))
              OR (status = 'approved' AND $2 = 'retired')
            )
          RETURNING mapping_id, status, reviewed_by, reviewed_at, evidence`,
        [
          review.entityId,
          review.decision,
          review.reviewedBy,
          review.reviewedAt,
          JSON.stringify({ approval: review.evidence }),
        ],
      );
      if (updated.rows.length !== 1) {
        throw new Error('SKU mapping not found or transition not allowed');
      }
      await recordReview(client, 'sku_mapping', review);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async reviewWarehouseMapping(input) {
    const review = reviewInput(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE wms.warehouse_mapping
            SET approval_status = $2,
                reviewed_by = $3,
                reviewed_at = $4,
                evidence = evidence || $5::jsonb
          WHERE mapping_id = $1
            AND (
              (approval_status = 'proposed' AND $2 IN ('approved', 'rejected'))
              OR (approval_status = 'approved' AND $2 = 'retired')
            )
          RETURNING mapping_id, approval_status, reviewed_by, reviewed_at, evidence`,
        [
          review.entityId,
          review.decision,
          review.reviewedBy,
          review.reviewedAt,
          JSON.stringify({ approval: review.evidence }),
        ],
      );
      if (updated.rows.length !== 1) {
        throw new Error('warehouse mapping not found or transition not allowed');
      }
      await recordReview(client, 'warehouse_mapping', review);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async reviewInventoryAuthority(input) {
    const review = reviewInput(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT authority_id, status, shop_id, physical_warehouse_id,
                external_warehouse_id
           FROM wms.inventory_authority
          WHERE authority_id = $1
          FOR UPDATE`,
        [review.entityId],
      );
      if (current.rows.length !== 1) {
        throw new Error('inventory authority not found');
      }
      const authority = current.rows[0];
      if (
        review.decision === 'approved' &&
        !authority.physical_warehouse_id &&
        !(typeof authority.external_warehouse_id === 'string' &&
          authority.external_warehouse_id.trim().length > 0)
      ) {
        throw new Error(
          'approved inventory authority requires warehouse scope',
        );
      }
      const updated = await client.query(
        `UPDATE wms.inventory_authority
            SET status = $2,
                reviewed_by = $3,
                reviewed_at = $4
          WHERE authority_id = $1
            AND (
              (status = 'proposed' AND $2 IN ('approved', 'rejected'))
              OR (status = 'approved' AND $2 = 'retired')
            )
          RETURNING authority_id, status, reviewed_by, reviewed_at`,
        [
          review.entityId,
          review.decision,
          review.reviewedBy,
          review.reviewedAt,
        ],
      );
      if (updated.rows.length !== 1) {
        throw new Error('inventory authority transition not allowed');
      }
      await recordReview(client, 'inventory_authority', review);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async reviewExternalRecordLink(input) {
    const review = reviewInput(input);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE wms.external_record_link
            SET status = $2,
                reviewed_by = $3,
                reviewed_at = $4,
                evidence = evidence || $5::jsonb
          WHERE link_id = $1
            AND (
              (status = 'proposed' AND $2 IN ('approved', 'rejected'))
              OR (status = 'approved' AND $2 = 'retired')
            )
          RETURNING link_id, status, reviewed_by, reviewed_at, evidence`,
        [
          review.entityId,
          review.decision,
          review.reviewedBy,
          review.reviewedAt,
          JSON.stringify({ approval: review.evidence }),
        ],
      );
      if (updated.rows.length !== 1) {
        throw new Error('external record link not found or transition not allowed');
      }
      await recordReview(client, 'external_record_link', review);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listPending({ shopId, sourceAccountId, limit = 100 }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    const bounded = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const [skuMappings, authority, links] = await Promise.all([
      this.pool.query(
        `SELECT mapping_id, shop_id, tiktok_product_id, tiktok_sku_id,
                external_product_id, external_sku, item_id, status, evidence,
                created_at
           FROM wms.channel_catalog_mapping
          WHERE shop_id = $1::text
            AND source_account_id = $2::uuid
            AND status = 'proposed'
          ORDER BY mapping_id
          LIMIT $3::int`,
        [shopId, sourceAccountId, bounded],
      ),
      this.pool.query(
        `SELECT authority_id, physical_warehouse_id, external_warehouse_id,
                inventory_segment, status, reason
           FROM wms.inventory_authority
          WHERE shop_id = $1::text
            AND source_account_id = $2::uuid
            AND status = 'proposed'
          ORDER BY authority_id
          LIMIT $3::int`,
        [shopId, sourceAccountId, bounded],
      ),
      this.pool.query(
        `SELECT link.link_id, link.left_domain, link.left_record_type,
                link.left_record_key, link.right_domain,
                link.right_record_type, link.right_record_key, link.status,
                link.evidence
           FROM wms.external_record_link link
          WHERE link.shop_id = $1::text
            AND link.status = 'proposed'
            AND ${PROVIDER_SCOPED_EXTERNAL_LINK_SQL}
          ORDER BY link.link_id
          LIMIT $3::int`,
        [shopId, sourceAccountId, bounded],
      ),
    ]);
    return {
      skuMappings: skuMappings.rows,
      inventoryAuthority: authority.rows,
      externalRecordLinks: links.rows,
      externalRecordLinksScope: 'unique_current_wms_source_account_only',
    };
  }

  async listExternalRecordLinkStatuses({ shopId, sourceAccountId }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    const result = await this.pool.query(
      `SELECT link.status, count(*)::int AS rows
         FROM wms.external_record_link link
        WHERE link.shop_id = $1::text
          AND ${PROVIDER_SCOPED_EXTERNAL_LINK_SQL}
        GROUP BY link.status
        ORDER BY link.status`,
      [shopId, sourceAccountId],
    );
    return result.rows;
  }
}
