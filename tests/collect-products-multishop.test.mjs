import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const collectorPath = path.join(
  projectRoot,
  'scripts',
  'collect-products.mjs',
);

test('product collector rejects an invalid --shop-id before opening runtime state', () => {
  const result = spawnSync(
    process.execPath,
    [collectorPath, '--shop-id=invalid'],
    {
      cwd: projectRoot,
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /--shop-id must be a 6-30 digit shop id/u,
  );
});

test('product collector resolves an authorized ready profile per shop', () => {
  const source = fs.readFileSync(collectorPath, 'utf8');
  assert.match(source, /--shop-id=/u);
  assert.match(
    source,
    /FROM workflow_platform\.shop_authorization_profile/u,
  );
  assert.match(source, /credential_status = 'authorized'/u);
  assert.match(source, /runtime_profile_status = 'ready'/u);
  assert.match(
    source,
    /shop\.token_source === 'shop'\s+\? `\$\{region\}:\$\{shop\.shop_id\}`\s+: region/u,
  );
  assert.match(source, /new TikTokShopClient\(\{\s+region,\s+shopId:/u);
  assert.match(source, /accountId: requestedShopId === null \? null : accountId/u);
});

test('product collector keeps legacy regional reconciliation streams on primary SG only', () => {
  const source = fs.readFileSync(collectorPath, 'utf8');
  assert.match(
    source,
    /region === 'SG' && shop\.is_primary_shop === true/u,
  );
  assert.match(
    source,
    /const fullSnapshotReconciliationEnabled = fullSnapshotStreamKeys\.length > 0/u,
  );
  assert.equal(
    (source.match(/await recordFullSnapshotObservation/gu) ?? []).length,
    3,
  );
  assert.equal(
    (source.match(/if \(fullSnapshotReconciliationEnabled\) \{/gu) ?? []).length,
    3,
  );
});
