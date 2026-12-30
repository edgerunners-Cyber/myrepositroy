import crypto from 'node:crypto';

const PROVIDER = /^[a-z][a-z0-9_-]{1,39}$/;
const ACCOUNT = /^[A-Za-z0-9_.:@/-]{1,200}$/;
const WORKER = /^[A-Za-z0-9_.:-]{3,120}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SECRET_NAME = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MAX_TOKEN_LENGTH = 16_384;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedProvider(value) {
  if (typeof value !== 'string' || !PROVIDER.test(value)) {
    throw new Error('CREDENTIAL_PROVIDER_INVALID');
  }
  return value;
}

function checkedAccount(value) {
  if (typeof value !== 'string' || !ACCOUNT.test(value)) {
    throw new Error('CREDENTIAL_ACCOUNT_INVALID');
  }
  return value;
}

function checkedWorker(value) {
  if (typeof value !== 'string' || !WORKER.test(value)) {
    throw new Error('CREDENTIAL_WORKER_INVALID');
  }
  return value;
}

function checkedSecretName(value) {
  if (typeof value !== 'string' || !SECRET_NAME.test(value)) {
    throw new Error('CREDENTIAL_SECRET_NAME_INVALID');
  }
  return value;
}

function checkedTokenString(value) {
  if (
    typeof value !== 'string'
    || value.length < 8
    || value.length > MAX_TOKEN_LENGTH
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error('CREDENTIAL_TOKEN_INVALID');
  }
  return value;
}

function expiryMilliseconds(value, now) {
  if (Number.isFinite(value) && value > now) return Math.trunc(value);
  if (
    Number.isFinite(value)
    && value > 1_000_000_000
    && value < 10_000_000_000
  ) {
    const milliseconds = Math.trunc(value * 1000);
    if (milliseconds > now) return milliseconds;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }
  throw new Error('CREDENTIAL_TOKEN_EXPIRY_INVALID');
}

function normalizeToken(input, now) {
  if (!plainObject(input)) throw new Error('CREDENTIAL_TOKEN_INVALID');
  return Object.freeze({
    accessToken: checkedTokenString(
      input.accessToken ?? input.access_token,
    ),
    refreshToken: checkedTokenString(
      input.refreshToken ?? input.refresh_token,
    ),
    expiresAtMs: expiryMilliseconds(
      input.expiresAtMs
        ?? input.access_token_expire_in,
      now,
    ),
  });
}

function serializeToken(token) {
  return JSON.stringify({
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAtMs: token.expiresAtMs,
  });
}

function deserializeToken(raw, now) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('CREDENTIAL_SECRET_INVALID');
  }
  return normalizeToken(parsed, now);
}

function textSecret(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  throw new Error('CREDENTIAL_SECRET_INVALID');
}

function versionNumber(value) {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('CREDENTIAL_VERSION_INVALID');
  }
  return version;
}

function stateFromRow(row) {
  return {
    provider: row.provider,
    accountKey: row.account_key,
    version: versionNumber(row.version),
    activeSecretName: checkedSecretName(row.active_secret_name),
    previousSecretName: row.previous_secret_name === null
      ? null
      : checkedSecretName(row.previous_secret_name),
    rollbackExpiresAt: row.rollback_expires_at === null
      ? null
      : new Date(row.rollback_expires_at),
    leaseToken: row.refresh_lease_token,
    leaseOwner: row.refresh_lease_owner,
    leaseExpiresAt: row.refresh_lease_expires_at === null
      ? null
      : new Date(row.refresh_lease_expires_at),
    updatedAt: row.updated_at === undefined || row.updated_at === null
      ? null
      : new Date(row.updated_at),
  };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve sanitized credential failure.
    }
    throw new Error('CREDENTIAL_STORE_FAILED');
  } finally {
    client.release();
  }
}

export class CentralCredentialBroker {
  constructor({
    pool,
    vault,
    refresher = null,
    id = () => crypto.randomUUID(),
    clock = () => new Date(),
    leaseSeconds = 120,
    waitTimeoutMs = 15_000,
    pollIntervalMs = 100,
    refreshBeforeMs = 24 * 60 * 60 * 1000,
    rollbackMs = 24 * 60 * 60 * 1000,
    registeredCredentials = [],
    sleepImpl = delay,
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Credential broker requires PostgreSQL pool');
    }
    if (
      !vault
      || typeof vault.getSecret !== 'function'
      || typeof vault.setSecret !== 'function'
    ) {
      throw new Error('Credential broker requires encrypted vault');
    }
    if (refresher !== null && typeof refresher !== 'function') {
      throw new Error('Credential broker refresher invalid');
    }
    for (const [label, value, minimum, maximum] of [
      ['lease seconds', leaseSeconds, 5, 900],
      ['wait timeout', waitTimeoutMs, 10, 120_000],
      ['poll interval', pollIntervalMs, 1, 5_000],
      ['refresh lead', refreshBeforeMs, 0, 7 * 24 * 60 * 60 * 1000],
      ['rollback window', rollbackMs, 60_000, 30 * 24 * 60 * 60 * 1000],
    ]) {
      if (
        !Number.isSafeInteger(value)
        || value < minimum
        || value > maximum
      ) {
        throw new Error(`Credential broker ${label} invalid`);
      }
    }
    if (typeof sleepImpl !== 'function') {
      throw new Error('Credential broker sleep implementation invalid');
    }
    if (!Array.isArray(registeredCredentials)) {
      throw new Error('Credential broker registered credentials invalid');
    }
    const identities = new Map();
    for (const credential of registeredCredentials) {
      if (!plainObject(credential)) {
        throw new Error('Credential broker registered credential invalid');
      }
      const identity = this.identity(
        credential.provider,
        credential.accountId,
      );
      if (identities.has(identity.cacheKey)) {
        throw new Error('Credential broker registered credential duplicate');
      }
      identities.set(identity.cacheKey, {
        ...identity,
        accountId: credential.accountId,
      });
    }
    this.pool = pool;
    this.vault = vault;
    this.refresher = refresher;
    this.id = id;
    this.clock = clock;
    this.leaseSeconds = leaseSeconds;
    this.waitTimeoutMs = waitTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.refreshBeforeMs = refreshBeforeMs;
    this.rollbackMs = rollbackMs;
    this.sleepImpl = sleepImpl;
    this.cache = new Map();
    this.inFlight = new Map();
    this.registeredCredentials = Object.freeze([...identities.values()]);
  }

  identity(provider, accountId) {
    const checked = checkedProvider(provider);
    const account = checkedAccount(accountId);
    const accountKey = crypto
      .createHash('sha256')
      .update(`${checked}\u0000${account}`, 'utf8')
      .digest('hex');
    return {
      provider: checked,
      accountKey,
      cacheKey: `${checked}:${accountKey}`,
    };
  }

  secretName(provider, accountKey, version) {
    const providerPart = provider.replaceAll('_', '-').slice(0, 12);
    return checkedSecretName(
      `wf-${providerPart}-${accountKey.slice(0, 16)}-v${version}`,
    );
  }

  async readState(identity) {
    const row = (await this.pool.query(
      `SELECT provider, account_key, version, active_secret_name,
              previous_secret_name, rollback_expires_at,
              refresh_lease_token, refresh_lease_owner,
              refresh_lease_expires_at, updated_at
         FROM workflow_platform.credential_state
        WHERE provider = $1 AND account_key = $2`,
      [identity.provider, identity.accountKey],
    )).rows[0];
    if (!row) throw new Error('CREDENTIAL_NOT_BOOTSTRAPPED');
    return stateFromRow(row);
  }

  async writeSecret(name, token) {
    try {
      await this.vault.setSecret(name, serializeToken(token));
    } catch {
      throw new Error('CREDENTIAL_VAULT_WRITE_FAILED');
    }
  }

  async readToken(state, identity) {
    const cached = this.cache.get(identity.cacheKey);
    if (
      cached
      && cached.version === state.version
      && cached.secretName === state.activeSecretName
    ) {
      return cached.token;
    }
    let raw;
    try {
      raw = await this.vault.getSecret(state.activeSecretName);
    } catch {
      throw new Error('CREDENTIAL_VAULT_READ_FAILED');
    }
    if (raw === null || raw === undefined) {
      throw new Error('CREDENTIAL_SECRET_MISSING');
    }
    const token = deserializeToken(
      textSecret(raw),
      new Date(this.clock()).getTime(),
    );
    this.cache.set(identity.cacheKey, {
      version: state.version,
      secretName: state.activeSecretName,
      token,
    });
    return token;
  }

  refreshSchedule(token, state, nowMs) {
    const issuedAt = state?.updatedAt instanceof Date
      && Number.isFinite(state.updatedAt.getTime())
      && state.updatedAt.getTime() <= nowMs
      ? state.updatedAt.getTime()
      : nowMs;
    const lifetime = Math.max(0, token.expiresAtMs - issuedAt);
    const adaptiveLead = Math.min(
      this.refreshBeforeMs,
      Math.max(5 * 60 * 1000, Math.floor(lifetime / 4)),
    );
    return token.expiresAtMs - adaptiveLead;
  }

  publicToken(token, state, refreshed, {
    degraded = false,
    nowMs = new Date(this.clock()).getTime(),
  } = {}) {
    return Object.freeze({
      accessToken: token.accessToken,
      expiresAtMs: token.expiresAtMs,
      version: state.version,
      refreshed,
      remainingMs: Math.max(0, token.expiresAtMs - nowMs),
      degraded,
    });
  }

  async bootstrapCredential({ provider, accountId, token }) {
    const identity = this.identity(provider, accountId);
    const normalized = normalizeToken(
      token,
      new Date(this.clock()).getTime(),
    );
    const secretName = this.secretName(
      identity.provider,
      identity.accountKey,
      1,
    );
    return inTransaction(this.pool, async (client) => {
      const existing = (await client.query(
        `SELECT version
           FROM workflow_platform.credential_state
          WHERE provider = $1 AND account_key = $2
          FOR UPDATE`,
        [identity.provider, identity.accountKey],
      )).rows[0];
      if (existing) {
        return {
          duplicate: true,
          version: versionNumber(existing.version),
          secretStored: false,
        };
      }
      await this.writeSecret(secretName, normalized);
      await client.query(
        `INSERT INTO workflow_platform.credential_state (
             provider, account_key, version, active_secret_name,
             updated_at
         )
         VALUES ($1, $2, 1, $3, $4)`,
        [
          identity.provider,
          identity.accountKey,
          secretName,
          new Date(this.clock()),
        ],
      );
      return {
        duplicate: false,
        version: 1,
        secretStored: true,
      };
    });
  }

  async acquireLease(identity, observedVersion, workerId) {
    const worker = checkedWorker(workerId);
    return inTransaction(this.pool, async (client) => {
      const row = (await client.query(
        `SELECT provider, account_key, version, active_secret_name,
                previous_secret_name, rollback_expires_at,
                refresh_lease_token, refresh_lease_owner,
                refresh_lease_expires_at, updated_at
           FROM workflow_platform.credential_state
          WHERE provider = $1 AND account_key = $2
          FOR UPDATE`,
        [identity.provider, identity.accountKey],
      )).rows[0];
      if (!row) throw new Error('CREDENTIAL_NOT_BOOTSTRAPPED');
      const state = stateFromRow(row);
      if (state.version > observedVersion) {
        return { acquired: false, state };
      }
      const now = new Date(this.clock());
      if (
        state.leaseToken !== null
        && state.leaseExpiresAt instanceof Date
        && state.leaseExpiresAt.getTime() > now.getTime()
        && state.leaseOwner !== worker
      ) {
        return { acquired: false, state };
      }
      const leaseToken = this.id();
      const leaseExpiresAt = new Date(
        now.getTime() + this.leaseSeconds * 1000,
      );
      const updated = (await client.query(
        `UPDATE workflow_platform.credential_state
            SET refresh_lease_token = $3,
                refresh_lease_owner = $4,
                refresh_lease_expires_at = $5,
                updated_at = $2
          WHERE provider = $1
            AND account_key = $6
            AND version = $7`,
        [
          identity.provider,
          now,
          leaseToken,
          worker,
          leaseExpiresAt,
          identity.accountKey,
          state.version,
        ],
      )).rowCount;
      if (updated !== 1) throw new Error('CREDENTIAL_LEASE_CONFLICT');
      return {
        acquired: true,
        state: {
          ...state,
          leaseToken,
          leaseOwner: worker,
          leaseExpiresAt,
        },
      };
    });
  }

  async releaseLease(identity, leaseToken) {
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) return;
    await this.pool.query(
      `UPDATE workflow_platform.credential_state
          SET refresh_lease_token = NULL,
              refresh_lease_owner = NULL,
              refresh_lease_expires_at = NULL,
              updated_at = $3
        WHERE provider = $1
          AND account_key = $2
          AND refresh_lease_token = $4`,
      [
        identity.provider,
        identity.accountKey,
        new Date(this.clock()),
        leaseToken,
      ],
    );
  }

  async promoteVersion({
    identity,
    observedVersion,
    leaseToken,
    nextSecretName,
  }) {
    const now = new Date(this.clock());
    const rollbackExpiresAt = new Date(now.getTime() + this.rollbackMs);
    return inTransaction(this.pool, async (client) => {
      const row = (await client.query(
        `UPDATE workflow_platform.credential_state
            SET version = version + 1,
                previous_secret_name = active_secret_name,
                active_secret_name = $4,
                rollback_expires_at = $5,
                refresh_lease_token = NULL,
                refresh_lease_owner = NULL,
                refresh_lease_expires_at = NULL,
                updated_at = $3
          WHERE provider = $1
            AND account_key = $2
            AND version = $6
            AND refresh_lease_token = $7
          RETURNING provider, account_key, version, active_secret_name,
                    previous_secret_name, rollback_expires_at,
                    refresh_lease_token, refresh_lease_owner,
                    refresh_lease_expires_at, updated_at`,
        [
          identity.provider,
          identity.accountKey,
          now,
          nextSecretName,
          rollbackExpiresAt,
          observedVersion,
          leaseToken,
        ],
      )).rows[0];
      if (!row) throw new Error('CREDENTIAL_LEASE_LOST');
      return stateFromRow(row);
    });
  }

  async refreshFrom(identity, workerId, state, observedVersion) {
    if (typeof this.refresher !== 'function') {
      throw new Error('CREDENTIAL_REFRESHER_NOT_CONFIGURED');
    }
    const worker = checkedWorker(workerId);
    const deadline = new Date(this.clock()).getTime() + this.waitTimeoutMs;
    for (;;) {
      const claim = await this.acquireLease(identity, observedVersion, worker);
      if (claim.acquired) {
        const currentToken = await this.readToken(claim.state, identity);
        let nextToken;
        try {
          nextToken = normalizeToken(
            await this.refresher({
              provider: identity.provider,
              current: currentToken,
            }),
            new Date(this.clock()).getTime(),
          );
        } catch {
          await this.releaseLease(identity, claim.state.leaseToken);
          throw new Error('CREDENTIAL_REFRESH_FAILED');
        }
        const nextVersion = claim.state.version + 1;
        const nextSecretName = this.secretName(
          identity.provider,
          identity.accountKey,
          nextVersion,
        );
        let published;
        try {
          await this.writeSecret(nextSecretName, nextToken);
          published = await this.promoteVersion({
            identity,
            observedVersion: claim.state.version,
            leaseToken: claim.state.leaseToken,
            nextSecretName,
          });
        } catch {
          await this.releaseLease(identity, claim.state.leaseToken);
          throw new Error('CREDENTIAL_REFRESH_PUBLISH_FAILED');
        }
        this.cache.set(identity.cacheKey, {
          version: published.version,
          secretName: published.activeSecretName,
          token: nextToken,
        });
        return {
          state: published,
          token: nextToken,
        };
      }
      if (claim.state.version > observedVersion) {
        return {
          state: claim.state,
          token: await this.readToken(claim.state, identity),
        };
      }
      if (new Date(this.clock()).getTime() >= deadline) {
        throw new Error('CREDENTIAL_REFRESH_WAIT_TIMEOUT');
      }
      await this.sleepImpl(this.pollIntervalMs);
    }
  }

  coordinate(identity, work) {
    const existing = this.inFlight.get(identity.cacheKey);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(work)
      .finally(() => {
        if (this.inFlight.get(identity.cacheKey) === promise) {
          this.inFlight.delete(identity.cacheKey);
        }
      });
    this.inFlight.set(identity.cacheKey, promise);
    return promise;
  }

  async getAccessToken({
    provider,
    accountId,
    forceRefresh = false,
    workerId = `credential-broker-${process.pid}`,
  }) {
    const identity = this.identity(provider, accountId);
    return this.coordinate(identity, async () => {
      const state = await this.readState(identity);
      let token = await this.readToken(state, identity);
      const now = new Date(this.clock()).getTime();
      if (
        !forceRefresh
        && now < this.refreshSchedule(token, state, now)
      ) {
        return this.publicToken(token, state, false);
      }
      let refreshed;
      try {
        refreshed = await this.refreshFrom(
          identity,
          workerId,
          state,
          state.version,
        );
      } catch (error) {
        if (token.expiresAtMs > now) {
          return this.publicToken(token, state, false, {
            degraded: true,
            nowMs: now,
          });
        }
        throw error;
      }
      return this.publicToken(
        refreshed.token,
        refreshed.state,
        refreshed.state.version > state.version,
        { nowMs: now },
      );
    });
  }

  async watchRegisteredCredentials({
    workerId = `credential-watchdog-${process.pid}`,
  } = {}) {
    const worker = checkedWorker(workerId);
    const results = [];
    for (const identity of this.registeredCredentials) {
      let token = null;
      let state = null;
      try {
        state = await this.readState(identity);
        token = await this.readToken(state, identity);
        const now = new Date(this.clock()).getTime();
        const refreshAt = this.refreshSchedule(token, state, now);
        if (now < refreshAt) {
          results.push({
            provider: identity.provider,
            accountKeyPrefix: identity.accountKey.slice(0, 12),
            status: 'healthy',
            refreshed: false,
            degraded: false,
            remainingSeconds: Math.max(
              0,
              Math.floor((token.expiresAtMs - now) / 1000),
            ),
          });
          continue;
        }
        const access = await this.getAccessToken({
          provider: identity.provider,
          accountId: identity.accountId,
          forceRefresh: true,
          workerId: worker,
        });
        results.push({
          provider: identity.provider,
          accountKeyPrefix: identity.accountKey.slice(0, 12),
          status: access.degraded ? 'degraded' : 'healthy',
          refreshed: access.refreshed,
          degraded: access.degraded,
          remainingSeconds: Math.max(
            0,
            Math.floor((access.expiresAtMs - now) / 1000),
          ),
        });
      } catch {
        const now = new Date(this.clock()).getTime();
        const expired = !token || token.expiresAtMs <= now;
        results.push({
          provider: identity.provider,
          accountKeyPrefix: identity.accountKey.slice(0, 12),
          status: expired ? 'expired' : 'degraded',
          refreshed: false,
          degraded: !expired,
          remainingSeconds: token
            ? Math.max(0, Math.floor((token.expiresAtMs - now) / 1000))
            : 0,
        });
      }
    }
    return {
      ok: !results.some((item) => item.status === 'expired'),
      inspected: results.length,
      refreshed: results.filter((item) => item.refreshed).length,
      degraded: results.filter((item) => item.degraded).length,
      expired: results.filter((item) => item.status === 'expired').length,
      results,
    };
  }

  async handleUnauthorized({
    provider,
    accountId,
    rejectedVersion,
    workerId = `credential-broker-${process.pid}`,
  }) {
    const identity = this.identity(provider, accountId);
    const version = versionNumber(rejectedVersion);
    return this.coordinate(identity, async () => {
      const state = await this.readState(identity);
      if (state.version > version) {
        const token = await this.readToken(state, identity);
        return this.publicToken(token, state, false);
      }
      const refreshed = await this.refreshFrom(
        identity,
        workerId,
        state,
        state.version,
      );
      return this.publicToken(
        refreshed.token,
        refreshed.state,
        refreshed.state.version > state.version,
      );
    });
  }

  async rotateCredential({
    provider,
    accountId,
    candidateToken,
    verify,
    workerId = `credential-rotation-${process.pid}`,
  }) {
    if (typeof verify !== 'function') {
      throw new Error('CREDENTIAL_ROTATION_VERIFY_REQUIRED');
    }
    const identity = this.identity(provider, accountId);
    const worker = checkedWorker(workerId);
    const candidate = normalizeToken(
      candidateToken,
      new Date(this.clock()).getTime(),
    );
    return this.coordinate(identity, async () => {
      const state = await this.readState(identity);
      const claim = await this.acquireLease(
        identity,
        state.version,
        worker,
      );
      if (!claim.acquired) {
        throw new Error('CREDENTIAL_ROTATION_BUSY');
      }
      let verified = false;
      try {
        verified = await verify(Object.freeze({
          accessToken: candidate.accessToken,
        }));
      } catch {
        verified = false;
      }
      if (verified !== true) {
        await this.releaseLease(identity, claim.state.leaseToken);
        throw new Error('CREDENTIAL_ROTATION_VERIFY_FAILED');
      }
      const nextVersion = claim.state.version + 1;
      const nextSecretName = this.secretName(
        identity.provider,
        identity.accountKey,
        nextVersion,
      );
      try {
        await this.writeSecret(nextSecretName, candidate);
        const published = await this.promoteVersion({
          identity,
          observedVersion: claim.state.version,
          leaseToken: claim.state.leaseToken,
          nextSecretName,
        });
        this.cache.set(identity.cacheKey, {
          version: published.version,
          secretName: published.activeSecretName,
          token: candidate,
        });
        return {
          version: published.version,
          previousVersion: claim.state.version,
          rollbackExpiresAt: published.rollbackExpiresAt.toISOString(),
        };
      } catch {
        await this.releaseLease(identity, claim.state.leaseToken);
        throw new Error('CREDENTIAL_ROTATION_PUBLISH_FAILED');
      }
    });
  }

  async rollbackRotation({
    provider,
    accountId,
    workerId = `credential-rollback-${process.pid}`,
  }) {
    const identity = this.identity(provider, accountId);
    const worker = checkedWorker(workerId);
    return this.coordinate(identity, async () => {
      const state = await this.readState(identity);
      const claim = await this.acquireLease(
        identity,
        state.version,
        worker,
      );
      if (!claim.acquired) {
        throw new Error('CREDENTIAL_ROLLBACK_BUSY');
      }
      const now = new Date(this.clock()).getTime();
      if (
        !claim.state.previousSecretName
        || !claim.state.rollbackExpiresAt
        || claim.state.rollbackExpiresAt.getTime() <= now
      ) {
        await this.releaseLease(identity, claim.state.leaseToken);
        throw new Error('CREDENTIAL_ROLLBACK_WINDOW_EXPIRED');
      }
      let previous;
      let raw;
      try {
        raw = await this.vault.getSecret(
          claim.state.previousSecretName,
        );
        if (raw === null || raw === undefined) throw new Error('missing');
        previous = deserializeToken(textSecret(raw), now);
      } catch {
        await this.releaseLease(identity, claim.state.leaseToken);
        throw new Error('CREDENTIAL_ROLLBACK_SECRET_UNAVAILABLE');
      }
      const nextVersion = claim.state.version + 1;
      const nextSecretName = this.secretName(
        identity.provider,
        identity.accountKey,
        nextVersion,
      );
      try {
        await this.writeSecret(nextSecretName, previous);
        const published = await this.promoteVersion({
          identity,
          observedVersion: claim.state.version,
          leaseToken: claim.state.leaseToken,
          nextSecretName,
        });
        this.cache.set(identity.cacheKey, {
          version: published.version,
          secretName: published.activeSecretName,
          token: previous,
        });
        return {
          version: published.version,
          restoredFromVersion: claim.state.version - 1,
          rollbackExpiresAt: published.rollbackExpiresAt.toISOString(),
        };
      } catch {
        await this.releaseLease(identity, claim.state.leaseToken);
        throw new Error('CREDENTIAL_ROLLBACK_PUBLISH_FAILED');
      }
    });
  }

  async cleanupExpiredRollbackSecrets() {
    const rows = (await this.pool.query(
      `UPDATE workflow_platform.credential_state
          SET previous_secret_name = NULL,
              rollback_expires_at = NULL,
              updated_at = $1
        WHERE previous_secret_name IS NOT NULL
          AND rollback_expires_at <= $1
          AND refresh_lease_token IS NULL
        RETURNING previous_secret_name`,
      [new Date(this.clock())],
    )).rows;
    let deleted = 0;
    let unavailable = 0;
    for (const row of rows) {
      if (typeof this.vault.deleteSecret !== 'function') {
        unavailable += 1;
        continue;
      }
      try {
        if (await this.vault.deleteSecret(row.previous_secret_name)) {
          deleted += 1;
        }
      } catch {
        unavailable += 1;
      }
    }
    return {
      clearedReferences: rows.length,
      deletedSecrets: deleted,
      unavailableDeletes: unavailable,
    };
  }
}
