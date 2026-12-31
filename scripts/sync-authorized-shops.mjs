import { closePool, getPool } from '../lib/postgres.mjs';
import {
  listShopAuthorizationProfiles,
  upsertShopAuthorizationProfiles,
  verifyConfiguredShopAuthorizations,
} from '../workflow-platform/shop-authorization-registry.mjs';

const command = process.argv[2] ?? 'status';
const known = new Set(['status', 'sync']);
if (!known.has(command) || process.argv.length > 3) {
  process.stderr.write('Usage: node scripts/sync-authorized-shops.mjs [status|sync]\n');
  process.exit(2);
}

const pool = getPool();
try {
  if (command === 'status') {
    const profiles = await listShopAuthorizationProfiles(pool);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      command,
      profileCount: profiles.length,
      authorizedCount: profiles.filter(
        (profile) => profile.credentialStatus === 'authorized',
      ).length,
      readyCount: profiles.filter(
        (profile) => profile.runtimeProfileStatus === 'ready',
      ).length,
      profiles,
      externalWrites: 0,
    })}\n`);
  } else {
    const runStartedAt = new Date();
    const verified = await verifyConfiguredShopAuthorizations();
    const persisted = await upsertShopAuthorizationProfiles({
      pool,
      profiles: verified.profiles,
      revokeMissing: verified.allIdentitiesSucceeded,
      runStartedAt,
    });
    const profiles = await listShopAuthorizationProfiles(pool);
    const ok = verified.profiles.length > 0
      && verified.failures.length === 0;
    process.stdout.write(`${JSON.stringify({
      ok,
      command,
      inspectedIdentities: verified.inspectedIdentities,
      verifiedProfiles: verified.profiles.length,
      failures: verified.failures,
      persisted,
      profileCount: profiles.length,
      authorizedCount: profiles.filter(
        (profile) => profile.credentialStatus === 'authorized',
      ).length,
      readyCount: profiles.filter(
        (profile) => profile.runtimeProfileStatus === 'ready',
      ).length,
      profiles,
      externalWrites: 0,
    })}\n`);
    if (!ok) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(
    `${typeof error?.code === 'string' && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error.message}\n`,
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
