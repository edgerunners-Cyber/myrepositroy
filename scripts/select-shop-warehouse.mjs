import { closePool, getPool } from '../lib/postgres.mjs';
import {
  selectShopWarehouseProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';

const ARGUMENTS = process.argv.slice(2);

function value(name, fallback = null) {
  const prefix = `--${name}=`;
  return ARGUMENTS.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

async function main() {
  const result = await selectShopWarehouseProfile(getPool(), {
    shopCode: value('shop-code'),
    warehouseId: value('warehouse-id'),
    warehouseName: value('warehouse-name'),
    selectionSource: value('source', 'profile_override'),
    selectedBy: value('actor', 'local-owner-27896'),
    reason: value(
      'reason',
      'Explicit user warehouse selection for listing runtime profile',
    ),
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    ...result,
  })}\n`);
}

try {
  await main();
} finally {
  await closePool();
}
