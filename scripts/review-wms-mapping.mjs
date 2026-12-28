import { closePool, getPool } from '../lib/postgres.mjs';
import { WmsMappingService } from '../lib/wms/core/mapping-service.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ??
    fallback;
}

function requiredOption(argv, name) {
  const value = optionValue(argv, name);
  if (value === null || value.trim().length === 0) {
    throw new Error(`--${name} is required`);
  }
  return value;
}

function parseEvidence(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('--evidence-json must be valid JSON');
  }
}

async function firstEnabledBinding(pool) {
  const result = await pool.query(
    `SELECT source_account_id::text, external_tenant_id
       FROM wms.source_account
      WHERE provider_code = 'boostware' AND enabled = true
      ORDER BY created_at
      LIMIT 1`,
  );
  const source = result.rows[0];
  if (!source) {
    throw new Error('Enabled Boostware source account not registered');
  }
  const shop = await pool.query(
    `SELECT shop_id
       FROM meta.authorized_shop
      WHERE region = 'SG'
      ORDER BY selected DESC, last_seen_at DESC
      LIMIT 1`,
  );
  if (!shop.rows[0]) {
    throw new Error('Authorized SG shop not registered');
  }
  return { sourceAccountId: source.source_account_id, shopId: shop.rows[0].shop_id };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const pool = getPool();
  try {
    const service = new WmsMappingService({ pool });
    if (command === 'pending') {
      const defaults = await firstEnabledBinding(pool);
      const result = await service.listPending({
        shopId: optionValue(argv, 'shop-id', defaults.shopId),
        sourceAccountId: optionValue(
          argv,
          'source-account-id',
          defaults.sourceAccountId,
        ),
        limit: optionValue(argv, 'limit', 100),
      });
      process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
      return;
    }
    if (command === 'propose') {
      const defaults = await firstEnabledBinding(pool);
      const mappings = await service.proposeExactSkuMappings({
        shopId: optionValue(argv, 'shop-id', defaults.shopId),
        sourceAccountId: optionValue(
          argv,
          'source-account-id',
          defaults.sourceAccountId,
        ),
      });
      process.stdout.write(
        `${JSON.stringify({ ok: true, proposed_count: mappings.length, mappings })}\n`,
      );
      return;
    }
    if (
      command === 'approve-sku' ||
      command === 'reject-sku' ||
      command === 'retire-sku' ||
      command === 'approve-warehouse' ||
      command === 'reject-warehouse' ||
      command === 'retire-warehouse' ||
      command === 'approve-authority' ||
      command === 'reject-authority' ||
      command === 'retire-authority' ||
      command === 'approve-link' ||
      command === 'reject-link' ||
      command === 'retire-link'
    ) {
      const [action, entity] = command.split('-');
      const input = {
        mappingId: requiredOption(argv, 'mapping-id'),
        decision: action,
        reviewedBy: requiredOption(argv, 'reviewed-by'),
        evidence: parseEvidence(requiredOption(argv, 'evidence-json')),
      };
      let result;
      if (entity === 'sku') {
        result = await service.reviewSkuMapping(input);
      } else if (entity === 'warehouse') {
        result = await service.reviewWarehouseMapping(input);
      } else if (entity === 'authority') {
        result = await service.reviewInventoryAuthority(input);
      } else {
        result = await service.reviewExternalRecordLink(input);
      }
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
      return;
    }
    throw new Error(
      'Command must be pending, propose, or one explicit single-ID review action',
    );
  } finally {
    await closePool();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
