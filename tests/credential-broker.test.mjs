import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { CentralCredentialBroker } from '../lib/core/credential-broker.mjs';

const NOW = Date.parse('2026-12-30T09:00:00.000Z');
const PROVIDER = 'tiktok_shop';
const ACCOUNT = 'SZY899-JQ-SG1';

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function token(label, expiresAtMs) {
  return {
    accessToken: `access-${label}-12345678`,
    refreshToken: `refresh-${label}-12345678`,
    expiresAtMs,
  };
}

function fakeVault() {
  const secrets = new Map();
  const writes = [];
  const deletes = [];
  return {
    secrets,
    writes,
    deletes,
    async setSecret(name, value) {
      writes.push(name);
      secrets.set(name, value);
    },
    async getSecret(name) {
      return secrets.get(name) ?? null;
    },
    async deleteSecret(name) {
      deletes.push(name);
      return secrets.delete(name);
    },
  };
}

function fakePool() {
  const rows = new Map();
  let transactionTail = Promise.resolve();
  let releaseTransaction = null;

  function key(parameters) {
    return `${parameters[0]}:${parameters[1]}`;
  }

  function clone(row) {
    return row ? { ...row } : null;
  }

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text === 'BEGIN') {
      const previous = transactionTail;
      let release;
      transactionTail = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      releaseTransaction = release;
      return { rows: [] };
    }
    if (text === 'COMMIT' || text === 'ROLLBACK') {
      releaseTransaction?.();
      releaseTransaction = null;
      return { rows: [] };
    }
    if (text.startsWith('SELECT version FROM workflow_platform.credential_state')) {
      return { rows: clone(rows.get(key(parameters))) ? [
        { version: rows.get(key(parameters)).version },
      ] : [] };
    }
    if (text.startsWith('INSERT INTO workflow_platform.credential_state')) {
      const provider = parameters[0];
      const accountKey = parameters[1];
      rows.set(`${provider}:${accountKey}`, {
        provider,
        account_key: accountKey,
        version: 1,
        active_secret_name: parameters[2],
        previous_secret_name: null,
        rollback_expires_at: null,
        refresh_lease_token: null,
        refresh_lease_owner: null,
        refresh_lease_expires_at: null,
        updated_at: parameters[3],
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith('SELECT provider, account_key, version')) {
      return { rows: clone(rows.get(key(parameters))) ? [
        clone(rows.get(key(parameters))),
      ] : [] };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.credential_state SET refresh_lease_token = $3',
    )) {
      const row = rows.get(`${parameters[0]}:${parameters[5]}`);
      if (!row || row.version !== parameters[6]) {
        return { rows: [], rowCount: 0 };
      }
      row.refresh_lease_token = parameters[2];
      row.refresh_lease_owner = parameters[3];
      row.refresh_lease_expires_at = parameters[4];
      row.updated_at = parameters[1];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.credential_state SET refresh_lease_token = NULL',
    )) {
      const row = rows.get(`${parameters[0]}:${parameters[1]}`);
      if (!row || row.refresh_lease_token !== parameters[3]) {
        return { rows: [], rowCount: 0 };
      }
      row.refresh_lease_token = null;
      row.refresh_lease_owner = null;
      row.refresh_lease_expires_at = null;
      row.updated_at = parameters[2];
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.credential_state SET version = version + 1',
    )) {
      const row = rows.get(`${parameters[0]}:${parameters[1]}`);
      if (
        !row
        || row.version !== parameters[5]
        || row.refresh_lease_token !== parameters[6]
      ) {
        return { rows: [], rowCount: 0 };
      }
      row.previous_secret_name = row.active_secret_name;
      row.active_secret_name = parameters[3];
      row.rollback_expires_at = parameters[4];
      row.version += 1;
      row.refresh_lease_token = null;
      row.refresh_lease_owner = null;
      row.refresh_lease_expires_at = null;
      row.updated_at = parameters[2];
      return { rows: [clone(row)], rowCount: 1 };
    }
    if (text.startsWith(
      'UPDATE workflow_platform.credential_state SET previous_secret_name = NULL',
    )) {
      const expired = [...rows.values()].filter((row) => (
        row.previous_secret_name !== null
        && new Date(row.rollback_expires_at) <= new Date(parameters[0])
        && row.refresh_lease_token === null
      ));
      const previousNames = expired.map((row) => row.previous_secret_name);
      expired.forEach((row) => {
        row.previous_secret_name = null;
        row.rollback_expires_at = null;
        row.updated_at = parameters[0];
      });
      return {
        rows: previousNames.map((previousSecretName) => ({
          previous_secret_name: previousSecretName,
        })),
      };
    }
    throw new Error(`Unexpected credential query: ${text}`);
  }

  return {
    rows,
    pool: {
      query,
      connect: async () => ({
        query,
        release() {},
      }),
    },
  };
}

function brokerFor(pool, vault, {
  refresher = null,
  now = () => NOW,
  rollbackMs = 60_000,
  registeredCredentials = [],
} = {}) {
  return new CentralCredentialBroker({
    pool,
    vault,
    refresher,
    clock: now,
    leaseSeconds: 10,
    waitTimeoutMs: 2_000,
    pollIntervalMs: 1,
    refreshBeforeMs: 60_000,
    rollbackMs,
    registeredCredentials,
    id: () => crypto.randomUUID(),
    sleepImpl: sleep,
  });
}

test('credential bootstrap keeps raw tokens in vault and resumes duplicate safely', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  const broker = brokerFor(fake.pool, vault);
  const initial = token('one', NOW + 60 * 60 * 1000);
  const first = await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: initial,
  });
  assert.equal(first.version, 1);
  assert.equal(first.secretStored, true);
  const duplicate = await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: token('replacement', NOW + 60 * 60 * 1000),
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.version, 1);
  assert.equal(vault.writes.length, 1);

  const [row] = [...fake.rows.values()];
  assert.match(row.account_key, /^[0-9a-f]{64}$/u);
  assert.match(row.active_secret_name, /^wf-tiktok-shop-[0-9a-f]{16}-v1$/u);
  assert.equal(JSON.stringify(row).includes(initial.accessToken), false);
  assert.equal(JSON.stringify(row).includes(initial.refreshToken), false);
  const active = await broker.getAccessToken({
    provider: PROVIDER,
    accountId: ACCOUNT,
  });
  assert.equal(active.accessToken, initial.accessToken);
  assert.equal('refreshToken' in active, false);
});

test('two broker instances refresh one account once and publish one new version', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  let refreshCalls = 0;
  const refresher = async ({ current }) => {
    refreshCalls += 1;
    await sleep(5);
    assert.match(current.refreshToken, /^refresh-one-/u);
    return token('two', NOW + 2 * 60 * 60 * 1000);
  };
  const first = brokerFor(fake.pool, vault, { refresher });
  await first.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: token('one', NOW + 30_000),
  });
  const second = brokerFor(fake.pool, vault, { refresher });
  const [left, right] = await Promise.all([
    first.getAccessToken({
      provider: PROVIDER,
      accountId: ACCOUNT,
      workerId: 'worker-left',
    }),
    second.getAccessToken({
      provider: PROVIDER,
      accountId: ACCOUNT,
      workerId: 'worker-right',
    }),
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(left.version, 2);
  assert.equal(right.version, 2);
  assert.equal(left.accessToken, right.accessToken);
  assert.equal(left.refreshed || right.refreshed, true);
  assert.equal([...fake.rows.values()][0].version, 2);
  assert.equal(vault.writes.length, 2);
});

test('401 handlers refresh once by rejected version and sanitize refresh errors', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  let refreshCalls = 0;
  const refresher = async () => {
    refreshCalls += 1;
    await sleep(2);
    return token('rotated-by-401', NOW + 2 * 60 * 60 * 1000);
  };
  const first = brokerFor(fake.pool, vault, { refresher });
  await first.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: token('valid', NOW + 2 * 60 * 60 * 1000),
  });
  const second = brokerFor(fake.pool, vault, { refresher });
  const [left, right] = await Promise.all([
    first.handleUnauthorized({
      provider: PROVIDER,
      accountId: ACCOUNT,
      rejectedVersion: 1,
      workerId: 'worker-left',
    }),
    second.handleUnauthorized({
      provider: PROVIDER,
      accountId: ACCOUNT,
      rejectedVersion: 1,
      workerId: 'worker-right',
    }),
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(left.version, 2);
  assert.equal(right.version, 2);

  const failingFake = fakePool();
  const failingVault = fakeVault();
  const exposed = token('must-not-leak', NOW + 60_000);
  const failing = brokerFor(failingFake.pool, failingVault, {
    refresher: async () => {
      throw new Error(`provider echoed ${exposed.refreshToken}`);
    },
  });
  await failing.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: exposed,
  });
  const degraded = await failing.getAccessToken({
    provider: PROVIDER,
    accountId: ACCOUNT,
    workerId: 'worker-fail',
  });
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.accessToken, exposed.accessToken);
  assert.equal(degraded.accessToken.includes(exposed.refreshToken), false);
  assert.equal(
    [...failingFake.rows.values()][0].refresh_lease_token,
    null,
  );
});

test('credential watchdog proactively refreshes due accounts and leaves healthy ones alone', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  let refreshes = 0;
  const broker = brokerFor(fake.pool, vault, {
    registeredCredentials: [
      { provider: PROVIDER, accountId: 'account-due' },
      { provider: PROVIDER, accountId: 'account-healthy' },
    ],
    refresher: async ({ current }) => {
      refreshes += 1;
      assert.match(current.refreshToken, /^refresh-due-/u);
      return token('due-refreshed', NOW + 2 * 60 * 60 * 1000);
    },
  });
  await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: 'account-due',
    token: token('due', NOW + 30_000),
  });
  await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: 'account-healthy',
    token: token('healthy', NOW + 2 * 60 * 60 * 1000),
  });
  const watched = await broker.watchRegisteredCredentials({
    workerId: 'credential-watch-test',
  });
  assert.equal(watched.ok, true);
  assert.equal(watched.inspected, 2);
  assert.equal(watched.refreshed, 1);
  assert.equal(watched.expired, 0);
  assert.equal(refreshes, 1);
  assert.equal(
    watched.results.filter((item) => item.status === 'healthy').length,
    2,
  );
});

test('watchdog keeps valid tokens usable on refresh failure but blocks expired tokens', async () => {
  let now = NOW;
  const fake = fakePool();
  const vault = fakeVault();
  const broker = brokerFor(fake.pool, vault, {
    now: () => new Date(now),
    registeredCredentials: [
      { provider: PROVIDER, accountId: ACCOUNT },
    ],
    refresher: async () => {
      throw new Error('temporary provider outage');
    },
  });
  await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: token('watch', NOW + 2 * 60 * 60 * 1000),
  });
  now += 119 * 60 * 1000;
  const degraded = await broker.watchRegisteredCredentials({
    workerId: 'credential-watch-test',
  });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.degraded, 1);
  assert.equal(degraded.expired, 0);

  now += 2 * 60 * 1000;
  const expired = await broker.watchRegisteredCredentials({
    workerId: 'credential-watch-test',
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.expired, 1);
});

test('verified rotation is atomic and rollback advances version monotonically', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  let now = NOW;
  const broker = brokerFor(fake.pool, vault, {
    now: () => now,
    refresher: async () => token('refreshed', now + 2 * 60 * 60 * 1000),
  });
  const original = token('original', NOW + 10 * 60 * 1000);
  await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: original,
  });
  const candidate = token('candidate', NOW + 20 * 60 * 1000);
  let verified = null;
  const rotated = await broker.rotateCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    candidateToken: candidate,
    verify: async (probe) => {
      verified = probe;
      return probe.accessToken === candidate.accessToken;
    },
    workerId: 'worker-rotate',
  });
  assert.equal(rotated.version, 2);
  assert.equal(verified.accessToken, candidate.accessToken);
  assert.equal('refreshToken' in verified, false);
  assert.equal(
    (await broker.getAccessToken({
      provider: PROVIDER,
      accountId: ACCOUNT,
    })).accessToken,
    candidate.accessToken,
  );

  const rolledBack = await broker.rollbackRotation({
    provider: PROVIDER,
    accountId: ACCOUNT,
    workerId: 'worker-rollback',
  });
  assert.equal(rolledBack.version, 3);
  assert.equal(rolledBack.restoredFromVersion, 1);
  assert.equal(
    (await broker.getAccessToken({
      provider: PROVIDER,
      accountId: ACCOUNT,
    })).accessToken,
    original.accessToken,
  );
  assert.equal([...fake.rows.values()][0].version, 3);

  now += 61_000;
  const cleaned = await broker.cleanupExpiredRollbackSecrets();
  assert.equal(cleaned.clearedReferences, 1);
  assert.equal(cleaned.deletedSecrets, 1);
  assert.equal([...fake.rows.values()][0].previous_secret_name, null);
});

test('failed rotation verification never changes the active version', async () => {
  const fake = fakePool();
  const vault = fakeVault();
  const broker = brokerFor(fake.pool, vault);
  await broker.bootstrapCredential({
    provider: PROVIDER,
    accountId: ACCOUNT,
    token: token('stable', NOW + 60 * 60 * 1000),
  });
  await assert.rejects(
    () => broker.rotateCredential({
      provider: PROVIDER,
      accountId: ACCOUNT,
      candidateToken: token('bad', NOW + 60 * 60 * 1000),
      verify: async () => false,
      workerId: 'worker-verify',
    }),
    /CREDENTIAL_ROTATION_VERIFY_FAILED/u,
  );
  assert.equal([...fake.rows.values()][0].version, 1);
  assert.equal(
    (await broker.getAccessToken({
      provider: PROVIDER,
      accountId: ACCOUNT,
    })).accessToken,
    token('stable', NOW + 60 * 60 * 1000).accessToken,
  );
  assert.equal([...fake.rows.values()][0].refresh_lease_token, null);
});
