import { closePool, getPool } from '../lib/postgres.mjs';
import {
  listShopAuthorizationProfiles,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  LEGACY_LISTING_STORE_SCOPE,
} from '../tool-factory/legacy-listing-store-scope.mjs';
import {
  buildListingRuntimeReadiness,
} from '../tool-factory/listing-runtime-readiness.mjs';

async function main() {
  const pool = getPool();
  const profiles = await listShopAuthorizationProfiles(pool);
  const readiness = buildListingRuntimeReadiness({
    storeScope: LEGACY_LISTING_STORE_SCOPE,
    profiles,
  });
  process.stdout.write(`${JSON.stringify({
    ok: readiness.authorizationComplete,
    ...readiness,
    checkedAt: new Date().toISOString(),
  })}\n`);
}

try {
  await main();
} finally {
  await closePool();
}
