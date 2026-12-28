import { closePool, getPool } from '../lib/postgres.mjs';

async function main() {
  const pool = getPool();
  try {
    const source = (await pool.query(
      `SELECT source_account_id::text, provider_code
         FROM wms.source_account
        WHERE provider_code = 'boostware' AND enabled = true
        ORDER BY created_at
        LIMIT 1`,
    )).rows[0];
    const shop = (await pool.query(
      `SELECT shop_id
         FROM meta.authorized_shop
        WHERE region = 'SG'
        ORDER BY selected DESC, last_seen_at DESC
        LIMIT 1`,
    )).rows[0];
    if (!source || !shop) {
      throw new Error('Enabled Boostware source account or authorized SG shop missing');
    }

    const [mappings, authority, links, reviews] = await Promise.all([
      pool.query(
        `SELECT status, mapping_role, count(*)::int AS rows
           FROM wms.channel_catalog_mapping
          WHERE shop_id = $1::text
            AND source_account_id = $2::uuid
          GROUP BY status, mapping_role
          ORDER BY status, mapping_role`,
        [shop.shop_id, source.source_account_id],
      ),
      pool.query(
        `SELECT status, inventory_segment, count(*)::int AS rows
           FROM wms.inventory_authority
          WHERE shop_id = $1::text
            AND source_account_id = $2::uuid
          GROUP BY status, inventory_segment
          ORDER BY status, inventory_segment`,
        [shop.shop_id, source.source_account_id],
      ),
      pool.query(
        `SELECT status, count(*)::int AS rows
           FROM wms.external_record_link
          WHERE shop_id = $1::text
          GROUP BY status
          ORDER BY status`,
        [shop.shop_id],
      ),
      pool.query(
        `SELECT entity_type, decision, count(*)::int AS rows
           FROM wms.review_event
          GROUP BY entity_type, decision
          ORDER BY entity_type, decision`,
      ),
    ]);

    process.stdout.write(`${JSON.stringify({
      ok: true,
      checked_at: new Date().toISOString(),
      provider_code: source.provider_code,
      shop_id: shop.shop_id,
      channel_catalog_mapping: mappings.rows,
      inventory_authority: authority.rows,
      external_record_link: links.rows,
      review_event: reviews.rows,
    })}\n`);
  } finally {
    await closePool();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.stack ?? error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
