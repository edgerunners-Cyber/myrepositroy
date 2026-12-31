import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  TapCredentialProvider,
} from '../tool-factory/tap-credential-provider.mjs';

const NOW = Date.parse('2026-12-31T06:00:00.000Z');

function initialVault() {
  return {
    tap_app_key: 'test-tap-app-key',
    tap_app_secret: 'test-tap-app-secret-value',
    tap_service_id: 'test-service',
    tap_access_token: 'expired-access-token',
    tap_refresh_token: 'valid-refresh-token',
    tap_access_expire: Math.floor(
      Date.parse('2026-12-25T05:29:09.000Z') / 1000,
    ),
    tap_refresh_expire: Math.floor(
      Date.parse('2027-12-18T04:29:11.000Z') / 1000,
    ),
    tap_granted_scopes: ['affiliate.partner'],
  };
}

test('TAP provider refreshes an expired token once and writes it to the protected vault', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tap-provider-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'legacy-tap-links-test.dpapi');
  const stored = initialVault();
  const writes = [];
  const requests = [];
  let now = NOW;
  const provider = new TapCredentialProvider({
    vaultPath,
    readVault: () => ({ ...stored }),
    writeVault: (document) => {
      writes.push(document);
      Object.assign(stored, document);
    },
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          access_token: 'fresh-tap-access-token',
          refresh_token: 'fresh-tap-refresh-token',
          access_token_expire_in: 7 * 24 * 60 * 60,
          refresh_token_expire_in: 30 * 24 * 60 * 60,
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    clock: () => new Date(now),
  });

  const [first, second] = await Promise.all([
    provider.currentCredentials(),
    provider.currentCredentials(),
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, 'https://auth.tiktok-shops.com');
  assert.equal(requests[0].url.pathname, '/api/v2/token/refresh');
  assert.equal(requests[0].url.searchParams.get('grant_type'), 'refresh_token');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].tap_access_token, 'fresh-tap-access-token');
  assert.equal(writes[0].tap_refresh_token, 'fresh-tap-refresh-token');
  assert.equal(writes[0].tap_granted_scopes[0], 'affiliate.partner');
  assert.equal(first.accessToken, 'fresh-tap-access-token');
  assert.equal(second.accessToken, 'fresh-tap-access-token');

  await provider.currentCredentials();
  assert.equal(requests.length, 1);
  now += 60_000;
  assert.equal(
    (await provider.currentCredentials()).accessToken,
    'fresh-tap-access-token',
  );
});

test('TAP authorizer signs independent application requests without shop_cipher', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tap-auth-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stored = initialVault();
  stored.tap_access_expire = Math.floor(
    Date.parse('2027-01-10T00:00:00.000Z') / 1000,
  );
  stored.tap_access_token = 'valid-tap-access-token';
  const provider = new TapCredentialProvider({
    vaultPath: path.join(root, 'legacy-tap-links-test.dpapi'),
    readVault: () => ({ ...stored }),
    writeVault: () => {
      throw new Error('write should not be called');
    },
    fetchImpl: async () => {
      throw new Error('refresh should not be called');
    },
    clock: () => new Date(NOW),
  });
  const authorization = await provider.authorizeRequest({
    method: 'GET',
    path: '/authorization/202405/category_assets',
    query: { page_size: 100 },
    body: '',
  });
  assert.equal(authorization.method, 'GET');
  assert.equal(
    authorization.headers['x-tts-access-token'],
    'valid-tap-access-token',
  );
  assert.equal(authorization.query.app_key, 'test-tap-app-key');
  assert.equal(authorization.query.page_size, '100');
  assert.match(authorization.query.sign, /^[0-9a-f]{64}$/u);
  assert.equal(Object.hasOwn(authorization.query, 'shop_cipher'), false);
  assert.equal(
    JSON.stringify(authorization).includes('test-tap-app-secret-value'),
    false,
  );
  await assert.rejects(
    provider.authorizeRequest({
      method: 'GET',
      path: '/authorization/202405/category_assets',
      query: { app_secret: 'must-not-pass' },
    }),
    /TAP request query invalid/u,
  );
});

test('TAP provider fails closed when refresh credentials are incomplete', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tap-invalid-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const provider = new TapCredentialProvider({
    vaultPath: path.join(root, 'legacy-tap-links-test.dpapi'),
    readVault: () => ({
      ...initialVault(),
      tap_refresh_token: '',
    }),
    writeVault: () => {},
    fetchImpl: async () => {
      throw new Error('must not call refresh');
    },
    clock: () => new Date(NOW),
  });
  await assert.rejects(
    provider.currentCredentials(),
    /TAP refresh credential incomplete/u,
  );
});
