import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CredentialExpiryWatchdog,
} from '../lib/core/credential-expiry-watchdog.mjs';
import { WmsTokenManager } from '../lib/wms/core/token-manager.mjs';

test('credential watchdog aggregates healthy, degraded and expired sources', async () => {
  const watchdog = new CredentialExpiryWatchdog({
    sources: [
      {
        name: 'healthy_source',
        watch: async () => ({
          ok: true,
          inspected: 2,
          refreshed: 1,
          degraded: 0,
        }),
      },
      {
        name: 'degraded_source',
        watch: async () => ({
          ok: true,
          inspected: 1,
          refreshed: 0,
          degraded: 1,
        }),
      },
      {
        name: 'expired_source',
        watch: async () => ({
          ok: false,
          inspected: 1,
          refreshed: 0,
          degraded: 1,
        }),
      },
    ],
  });
  const result = await watchdog.runOnce();
  assert.equal(result.ok, false);
  assert.equal(result.inspected, 4);
  assert.equal(result.refreshed, 1);
  assert.equal(result.degraded, 2);
  assert.equal(result.failedSources, 1);
});

test('WMS token watchdog does not connect when credentials are not registered', async () => {
  const vault = new MapVault();
  let calls = 0;
  const manager = new WmsTokenManager({
    vault,
    tokenTransport: async () => {
      calls += 1;
      return { accessToken: 'unused', expiresIn: 3600 };
    },
  });
  const result = await manager.watchOnce();
  assert.equal(result.ok, true);
  assert.equal(result.configured, false);
  assert.equal(result.status, 'not_configured');
  assert.equal(calls, 0);
});

test('WMS token watchdog refreshes before expiry and degrades safely on failure', async () => {
  const vault = new MapVault([
    ['api-key', 'test-api-key'],
    ['secret-key', 'test-secret-key'],
  ]);
  let now = Date.parse('2026-12-30T10:00:00.000Z');
  let calls = 0;
  let failure = false;
  const manager = new WmsTokenManager({
    vault,
    clock: () => now,
    refreshBeforeExpirySeconds: 60,
    tokenTransport: async () => {
      calls += 1;
      if (failure) throw new Error('temporary outage');
      return {
        accessToken: `wms-access-${calls}`,
        refreshToken: `wms-refresh-${calls}`,
        expiresIn: 120,
      };
    },
  });
  const initial = await manager.watchOnce();
  assert.equal(initial.status, 'healthy');
  assert.equal(initial.refreshed, true);
  assert.equal(initial.remainingSeconds, 120);
  assert.equal(calls, 1);

  now += 30_000;
  const healthy = await manager.watchOnce();
  assert.equal(healthy.refreshed, false);
  assert.equal(calls, 1);

  now += 35_000;
  failure = true;
  const degraded = await manager.watchOnce();
  assert.equal(degraded.ok, true);
  assert.equal(degraded.status, 'degraded');
  assert.ok(degraded.remainingSeconds > 0);

  now += 60_000;
  const expired = await manager.watchOnce();
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 'expired');
});

class MapVault {
  constructor(entries = []) {
    this.values = new Map(entries);
  }

  getSecret(name) {
    return this.values.get(name) ?? null;
  }

  setSecret(name, value) {
    this.values.set(name, value);
  }
}
