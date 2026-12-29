import { findEnabledWmsContext } from '../operations.mjs';
import { PROVIDER_SCOPED_EXTERNAL_LINK_SQL } from './mapping-service.mjs';

const PROVIDER_REVIEW_EVENT_SQL = `
  SELECT event.entity_type, event.decision, count(*)::int AS rows
    FROM wms.review_event event
   WHERE (
     (
       event.entity_type = 'sku_mapping'
       AND EXISTS (
         SELECT 1
           FROM wms.channel_catalog_mapping mapping
          WHERE mapping.mapping_id = event.entity_id
            AND mapping.shop_id = $1::text
            AND mapping.source_account_id = $2::uuid
            AND mapping.provider_code = $3
       )
     )
     OR (
       event.entity_type = 'warehouse_mapping'
       AND EXISTS (
         SELECT 1
           FROM wms.warehouse_mapping mapping
          WHERE mapping.mapping_id = event.entity_id
            AND mapping.source_account_id = $2::uuid
            AND mapping.provider_code = $3
       )
     )
     OR (
       event.entity_type = 'inventory_authority'
       AND EXISTS (
         SELECT 1
           FROM wms.inventory_authority authority
          WHERE authority.authority_id = event.entity_id
            AND authority.shop_id = $1::text
            AND authority.source_account_id = $2::uuid
            AND authority.provider_code = $3
       )
     )
     OR (
       event.entity_type = 'external_record_link'
       AND EXISTS (
         SELECT 1
           FROM wms.external_record_link link
          WHERE link.link_id = event.entity_id
            AND link.shop_id = $1::text
            AND ${PROVIDER_SCOPED_EXTERNAL_LINK_SQL}
       )
     )
   )
   GROUP BY event.entity_type, event.decision
   ORDER BY event.entity_type, event.decision
`;

export async function auditWmsMappingState({
  pool,
  providerCode = 'boostware',
  sourceAccountId = null,
  shopId = null,
} = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('PostgreSQL pool required');
  }
  const context = await findEnabledWmsContext(pool, {
    providerCode,
    sourceAccountId,
    shopId,
  });
  const [mappings, authority, links, reviews] = await Promise.all([
    pool.query(
      `SELECT status, mapping_role, count(*)::int AS rows
         FROM wms.channel_catalog_mapping
        WHERE shop_id = $1::text
          AND source_account_id = $2::uuid
          AND provider_code = $3
        GROUP BY status, mapping_role
        ORDER BY status, mapping_role`,
      [context.shopId, context.sourceAccountId, context.providerCode],
    ),
    pool.query(
      `SELECT status, inventory_segment, count(*)::int AS rows
         FROM wms.inventory_authority
        WHERE shop_id = $1::text
          AND source_account_id = $2::uuid
          AND provider_code = $3
        GROUP BY status, inventory_segment
        ORDER BY status, inventory_segment`,
      [context.shopId, context.sourceAccountId, context.providerCode],
    ),
    pool.query(
      `SELECT link.status, count(*)::int AS rows
         FROM wms.external_record_link link
        WHERE link.shop_id = $1::text
          AND ${PROVIDER_SCOPED_EXTERNAL_LINK_SQL}
        GROUP BY link.status
        ORDER BY link.status`,
      [context.shopId, context.sourceAccountId],
    ),
    pool.query(
      PROVIDER_REVIEW_EVENT_SQL,
      [context.shopId, context.sourceAccountId, context.providerCode],
    ),
  ]);
  return {
    ok: true,
    checked_at: new Date().toISOString(),
    provider_code: context.providerCode,
    source_account_id: context.sourceAccountId,
    shop_id: context.shopId,
    external_record_link_scope: 'unique_current_wms_source_account_only',
    channel_catalog_mapping: mappings.rows,
    inventory_authority: authority.rows,
    external_record_link: links.rows,
    review_event: reviews.rows,
  };
}
