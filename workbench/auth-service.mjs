import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'tiktok_workbench_session';
export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const DEFAULT_INVITE_TTL_SECONDS = 48 * 60 * 60;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOGIN_NAME = /^[a-z0-9][a-z0-9._@+-]{2,99}$/;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MEMBER_ROLE = new Set(['owner', 'member']);
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;
const AUDIT_ACTION = /^[A-Z][A-Z0-9_.:-]{2,119}$/;
const AUDIT_TARGET_TYPE = /^[a-z][a-z0-9_.-]{1,79}$/;
const FORBIDDEN_AUDIT_KEY =
  /(?:password|passwd|token|secret|cookie|authorization|credential)/i;

/**
 * Workbench authentication and member lifecycle errors. Codes are safe to
 * expose to the HTTP adapter; messages never include credential material.
 */
export class WorkbenchAuthError extends Error {
  constructor(code, httpStatus, message = code) {
    super(message);
    this.name = 'WorkbenchAuthError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedUuid(value, label = 'member id') {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!UUID.test(normalized)) {
    throw new WorkbenchAuthError('WORKBENCH_ID_INVALID', 400, `${label} invalid`);
  }
  return normalized;
}

export function normalizeLoginName(value) {
  const normalized = String(value ?? '').normalize('NFKC').trim().toLowerCase();
  if (!LOGIN_NAME.test(normalized)) {
    throw new WorkbenchAuthError(
      'WORKBENCH_LOGIN_NAME_INVALID',
      400,
      'Login name must be 3-100 characters using letters, numbers or ._@+-',
    );
  }
  return normalized;
}

export function checkedDisplayName(value) {
  const normalized = String(value ?? '').normalize('NFKC').trim();
  if (
    normalized.length < 1
    || normalized.length > 120
    || /[\u0000-\u001f\u007f]/u.test(normalized)
  ) {
    throw new WorkbenchAuthError(
      'WORKBENCH_DISPLAY_NAME_INVALID',
      400,
      'Display name must be 1-120 printable characters',
    );
  }
  return normalized;
}

function checkedMemberRole(value) {
  if (!MEMBER_ROLE.has(value)) {
    throw new WorkbenchAuthError(
      'WORKBENCH_ROLE_INVALID',
      400,
      'Member role must be owner or member',
    );
  }
  return value;
}

function checkedTokenSeconds(value, label, maximum) {
  if (
    !Number.isSafeInteger(value)
    || value < 60
    || value > maximum
  ) {
    throw new WorkbenchAuthError(
      'WORKBENCH_TOKEN_TTL_INVALID',
      400,
      `${label} must be between 60 and ${maximum} seconds`,
    );
  }
  return value;
}

export function assertPasswordPolicy(password, loginName = null) {
  if (typeof password !== 'string') {
    throw new WorkbenchAuthError(
      'WORKBENCH_PASSWORD_INVALID',
      400,
      'Password must be text',
    );
  }
  const length = [...password].length;
  if (
    length < MIN_PASSWORD_LENGTH
    || length > MAX_PASSWORD_LENGTH
    || /[\u0000\r\n]/u.test(password)
    || password.trim().length === 0
  ) {
    throw new WorkbenchAuthError(
      'WORKBENCH_PASSWORD_WEAK',
      400,
      `Password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters without control characters`,
    );
  }
  if (loginName) {
    const normalizedLogin = String(loginName).toLowerCase();
    if (
      normalizedLogin.length >= 3
      && password.toLowerCase().includes(normalizedLogin)
    ) {
      throw new WorkbenchAuthError(
        'WORKBENCH_PASSWORD_CONTAINS_LOGIN',
        400,
        'Password must not contain the login name',
      );
    }
  }
  return password;
}

export function hashPassword(password, {
  salt = crypto.randomBytes(16),
} = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password hash input must be non-empty text');
  }
  if (!Buffer.isBuffer(salt) || salt.length < 16) {
    throw new Error('Password hash salt must be at least 16 bytes');
  }
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAX_MEMORY,
  });
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64url'),
    derived.toString('hex'),
  ].join('$');
}

export function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, rawN, rawR, rawP, rawSalt, rawHash] = parts;
  const n = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  if (
    !Number.isSafeInteger(n)
    || !Number.isSafeInteger(r)
    || !Number.isSafeInteger(p)
    || n < 1_024
    || n > 1_048_576
    || r < 1
    || r > 32
    || p < 1
    || p > 16
    || rawHash.length !== 128
    || !/^[0-9a-f]{128}$/u.test(rawHash)
  ) {
    return false;
  }
  let salt;
  try {
    salt = Buffer.from(rawSalt, 'base64url');
  } catch {
    return false;
  }
  if (salt.length < 16 || salt.toString('base64url') !== rawSalt) return false;
  try {
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAX_MEMORY,
    });
    const expected = Buffer.from(rawHash, 'hex');
    return actual.length === expected.length
      && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function generateOpaqueToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 512) {
    throw new WorkbenchAuthError(
      'WORKBENCH_TOKEN_INVALID',
      401,
      'Session or invite token invalid',
    );
  }
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function csrfMatches(storedSha256, csrfToken) {
  if (
    typeof storedSha256 !== 'string'
    || !SHA256.test(storedSha256)
    || typeof csrfToken !== 'string'
    || csrfToken.length < 20
    || csrfToken.length > 512
  ) {
    return false;
  }
  const actual = crypto
    .createHash('sha256')
    .update(csrfToken, 'utf8')
    .digest();
  const expected = Buffer.from(storedSha256, 'hex');
  return actual.length === expected.length
    && crypto.timingSafeEqual(actual, expected);
}

function assertSafeAuditMetadata(value, path = 'metadata') {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    if (typeof value === 'string' && value.length > 500) {
      throw new Error(`Audit metadata string is too long: ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertSafeAuditMetadata(item, `${path}[${index}]`));
    return;
  }
  if (!plainObject(value)) {
    throw new Error(`Audit metadata must be JSON-safe: ${path}`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_AUDIT_KEY.test(key)) {
      throw new Error(`Audit metadata contains forbidden key: ${key}`);
    }
    assertSafeAuditMetadata(child, `${path}.${key}`);
  }
}

function memberFromRow(row) {
  return {
    memberId: String(row.member_id),
    loginName: row.login_name ? String(row.login_name) : null,
    displayName: String(row.display_name),
    memberRole: String(row.member_role),
    active: row.active === true,
    mustChangePassword: row.must_change_password === true,
    lockedUntil: row.locked_until
      ? new Date(row.locked_until).toISOString()
      : null,
  };
}

function isMissingRelationError(error) {
  return error?.code === '42P01';
}

export class WorkbenchAuthService {
  constructor({
    pool,
    clock = () => new Date(),
    id = () => crypto.randomUUID(),
    sessionTtlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    inviteTtlSeconds = DEFAULT_INVITE_TTL_SECONDS,
    passwordWork = {
      hash: hashPassword,
      verify: verifyPassword,
    },
  }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('Workbench auth service requires PostgreSQL pool');
    }
    if (typeof clock !== 'function' || typeof id !== 'function') {
      throw new Error('Workbench auth service clock and id must be functions');
    }
    this.pool = pool;
    this.clock = clock;
    this.id = id;
    this.sessionTtlSeconds = checkedTokenSeconds(
      sessionTtlSeconds,
      'sessionTtlSeconds',
      30 * 24 * 60 * 60,
    );
    this.inviteTtlSeconds = checkedTokenSeconds(
      inviteTtlSeconds,
      'inviteTtlSeconds',
      30 * 24 * 60 * 60,
    );
    this.passwordWork = passwordWork;
    this.dummyPasswordHash = passwordWork.hash('invalid-workbench-password');
  }

  now() {
    const value = this.clock();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
      throw new Error('Workbench clock returned an invalid date');
    }
    return date;
  }

  async inTransaction(work) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      if (isMissingRelationError(error)) {
        throw new WorkbenchAuthError(
          'WORKBENCH_PORTAL_MIGRATION_REQUIRED',
          503,
          'Workbench portal migration is not applied',
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async appendAudit({
    actorMemberId = null,
    action,
    targetType,
    targetId = null,
    metadata = {},
  }, client = this.pool) {
    if (typeof action !== 'string' || !AUDIT_ACTION.test(action)) {
      throw new Error('Workbench audit action invalid');
    }
    if (
      typeof targetType !== 'string'
      || !AUDIT_TARGET_TYPE.test(targetType)
    ) {
      throw new Error('Workbench audit target type invalid');
    }
    if (
      targetId !== null
      && (typeof targetId !== 'string' || targetId.length > 200)
    ) {
      throw new Error('Workbench audit target id invalid');
    }
    if (!plainObject(metadata)) {
      throw new Error('Workbench audit metadata must be an object');
    }
    assertSafeAuditMetadata(metadata);
    const actor = actorMemberId === null
      ? null
      : checkedUuid(actorMemberId, 'audit actor');
    const result = await client.query(
      `INSERT INTO workbench.audit_event (
           actor_member_id, action, target_type, target_id, metadata, created_at
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING event_id::text`,
      [
        actor,
        action,
        targetType,
        targetId,
        JSON.stringify(metadata),
        this.now(),
      ],
    );
    return result.rows?.[0]?.event_id
      ? String(result.rows[0].event_id)
      : null;
  }

  async requireActor(client, actorMemberId, { owner = false } = {}) {
    const memberId = checkedUuid(actorMemberId, 'actor member id');
    const row = (await client.query(
      `SELECT member_id::text, display_name, member_role, active
         FROM workflow_platform.member
        WHERE member_id = $1`,
      [memberId],
    )).rows?.[0];
    if (!row || row.active !== true) {
      throw new WorkbenchAuthError(
        'WORKBENCH_MEMBER_INACTIVE',
        403,
        'Workbench member is not active',
      );
    }
    if (owner && row.member_role !== 'owner') {
      throw new WorkbenchAuthError(
        'WORKBENCH_OWNER_REQUIRED',
        403,
        'Workbench owner role required',
      );
    }
    return memberFromRow(row);
  }

  async createMemberWithin(client, {
    loginName,
    password,
    displayName,
    memberRole,
    externalSubject,
    auditActorMemberId = null,
    auditAction = 'WORKBENCH_MEMBER_CREATED',
    mustChangePassword = false,
  }) {
    const normalizedLogin = normalizeLoginName(loginName);
    const normalizedDisplayName = checkedDisplayName(displayName);
    const normalizedRole = checkedMemberRole(memberRole);
    assertPasswordPolicy(password, normalizedLogin);
    const existing = (await client.query(
      `SELECT member_id::text
         FROM workbench.member_credential
        WHERE login_name = $1`,
      [normalizedLogin],
    )).rows?.[0];
    if (existing) {
      throw new WorkbenchAuthError(
        'WORKBENCH_LOGIN_TAKEN',
        409,
        'Login name is already assigned',
      );
    }
    const memberId = checkedUuid(this.id(), 'new member id');
    const now = this.now();
    const passwordHash = this.passwordWork.hash(password);
    const subject = externalSubject
      ? String(externalSubject)
      : `workbench:${memberId}`;
    await client.query(
      `INSERT INTO workflow_platform.member (
           member_id, external_subject, display_name, member_role,
           active, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, true, $5, $5)`,
      [memberId, subject, normalizedDisplayName, normalizedRole, now],
    );
    await client.query(
      `INSERT INTO workbench.member_credential (
           member_id, login_name, password_hash, password_changed_at,
           failed_attempts, locked_until, must_change_password,
           created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, 0, NULL, $5, $4, $4)`,
      [
        memberId,
        normalizedLogin,
        passwordHash,
        now,
        mustChangePassword === true,
      ],
    );
    await this.appendAudit({
      actorMemberId: auditActorMemberId ?? memberId,
      action: auditAction,
      targetType: 'member',
      targetId: memberId,
      metadata: {
        login_name: normalizedLogin,
        member_role: normalizedRole,
      },
    }, client);
    return {
      memberId,
      loginName: normalizedLogin,
      displayName: normalizedDisplayName,
      memberRole: normalizedRole,
      active: true,
      mustChangePassword: mustChangePassword === true,
      lockedUntil: null,
    };
  }

  async bootstrapOwner({ loginName, password, displayName = null }) {
    const normalizedLogin = normalizeLoginName(loginName);
    assertPasswordPolicy(password, normalizedLogin);
    return this.inTransaction(async (client) => {
      const existingCredential = (await client.query(
        `SELECT c.member_id::text, c.login_name
           FROM workbench.member_credential c
           JOIN workflow_platform.member m
             ON m.member_id = c.member_id
          WHERE m.member_role = 'owner'
            AND m.active = true
          ORDER BY m.created_at, m.member_id
          LIMIT 1`,
      )).rows?.[0];
      if (existingCredential) {
        throw new WorkbenchAuthError(
          'WORKBENCH_OWNER_CREDENTIAL_EXISTS',
          409,
          'An active owner already has workbench credentials',
        );
      }
      const loginOwner = (await client.query(
        `SELECT member_id::text
           FROM workflow_platform.member
          WHERE member_role = 'owner'
            AND active = true
          ORDER BY created_at, member_id
          LIMIT 1
          FOR UPDATE`,
      )).rows?.[0];
      if (!loginOwner) {
        return this.createMemberWithin(client, {
          loginName: normalizedLogin,
          password,
          displayName: displayName ?? '系统维护员',
          memberRole: 'owner',
          externalSubject: `workbench:bootstrap:${normalizedLogin}`,
          auditAction: 'WORKBENCH_OWNER_BOOTSTRAPPED',
        });
      }
      const loginTaken = (await client.query(
        `SELECT member_id::text
           FROM workbench.member_credential
          WHERE login_name = $1`,
        [normalizedLogin],
      )).rows?.[0];
      if (loginTaken) {
        throw new WorkbenchAuthError(
          'WORKBENCH_LOGIN_TAKEN',
          409,
          'Login name is already assigned',
        );
      }
      const ownerRow = (await client.query(
        `SELECT member_id::text, display_name, member_role, active
           FROM workflow_platform.member
          WHERE member_id = $1`,
        [loginOwner.member_id],
      )).rows?.[0];
      const normalizedDisplayName = displayName === null
        ? checkedDisplayName(ownerRow.display_name)
        : checkedDisplayName(displayName);
      const now = this.now();
      const passwordHash = this.passwordWork.hash(password);
      if (normalizedDisplayName !== ownerRow.display_name) {
        await client.query(
          `UPDATE workflow_platform.member
              SET display_name = $2, updated_at = $3
            WHERE member_id = $1`,
          [ownerRow.member_id, normalizedDisplayName, now],
        );
      }
      await client.query(
        `INSERT INTO workbench.member_credential (
             member_id, login_name, password_hash, password_changed_at,
             failed_attempts, locked_until, must_change_password,
             created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, 0, NULL, false, $4, $4)`,
        [ownerRow.member_id, normalizedLogin, passwordHash, now],
      );
      await this.appendAudit({
        actorMemberId: loginOwner.member_id,
        action: 'WORKBENCH_OWNER_BOOTSTRAPPED',
        targetType: 'member',
        targetId: loginOwner.member_id,
        metadata: {
          login_name: normalizedLogin,
          member_role: 'owner',
        },
      }, client);
      return {
        memberId: String(ownerRow.member_id),
        loginName: normalizedLogin,
        displayName: normalizedDisplayName,
        memberRole: 'owner',
        active: true,
        mustChangePassword: false,
        lockedUntil: null,
      };
    });
  }

  async createMember({
    actorMemberId,
    loginName,
    password,
    displayName,
    memberRole = 'member',
  }) {
    return this.inTransaction(async (client) => {
      await this.requireActor(client, actorMemberId, { owner: true });
      return this.createMemberWithin(client, {
        loginName,
        password,
        displayName,
        memberRole,
        auditActorMemberId: actorMemberId,
      });
    });
  }

  async createInvite({
    actorMemberId,
    loginName,
    displayName,
    memberRole = 'member',
    expiresInSeconds = this.inviteTtlSeconds,
  }) {
    const normalizedLogin = normalizeLoginName(loginName);
    const normalizedDisplayName = checkedDisplayName(displayName);
    const normalizedRole = checkedMemberRole(memberRole);
    const ttl = checkedTokenSeconds(
      expiresInSeconds,
      'invite expiresInSeconds',
      30 * 24 * 60 * 60,
    );
    const inviteToken = generateOpaqueToken();
    const tokenSha256 = hashToken(inviteToken);
    const inviteId = checkedUuid(this.id(), 'invite id');
    const now = this.now();
    const expiresAt = new Date(now.getTime() + ttl * 1000);
    return this.inTransaction(async (client) => {
      await this.requireActor(client, actorMemberId, { owner: true });
      const loginTaken = (await client.query(
        `SELECT member_id::text
           FROM workbench.member_credential
          WHERE login_name = $1`,
        [normalizedLogin],
      )).rows?.[0];
      if (loginTaken) {
        throw new WorkbenchAuthError(
          'WORKBENCH_LOGIN_TAKEN',
          409,
          'Login name is already assigned',
        );
      }
      const pendingInvite = (await client.query(
        `SELECT invite_id::text
           FROM workbench.member_invite
          WHERE login_name = $1
            AND accepted_at IS NULL
            AND revoked_at IS NULL
          LIMIT 1`,
        [normalizedLogin],
      )).rows?.[0];
      if (pendingInvite) {
        throw new WorkbenchAuthError(
          'WORKBENCH_INVITE_ALREADY_PENDING',
          409,
          'A pending invite already exists for this login',
        );
      }
      await client.query(
        `INSERT INTO workbench.member_invite (
             invite_id, login_name, display_name, member_role,
             token_sha256, created_by, expires_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          inviteId,
          normalizedLogin,
          normalizedDisplayName,
          normalizedRole,
          tokenSha256,
          checkedUuid(actorMemberId),
          expiresAt,
          now,
        ],
      );
      await this.appendAudit({
        actorMemberId,
        action: 'WORKBENCH_INVITE_CREATED',
        targetType: 'invite',
        targetId: inviteId,
        metadata: {
          login_name: normalizedLogin,
          member_role: normalizedRole,
        },
      }, client);
      return {
        inviteId,
        inviteToken,
        loginName: normalizedLogin,
        displayName: normalizedDisplayName,
        memberRole: normalizedRole,
        expiresAt: expiresAt.toISOString(),
      };
    });
  }

  async acceptInvite({ inviteToken, password }) {
    const tokenSha256 = hashToken(inviteToken);
    return this.inTransaction(async (client) => {
      const invite = (await client.query(
        `SELECT invite_id::text, login_name, display_name, member_role,
                expires_at, accepted_at, revoked_at
           FROM workbench.member_invite
          WHERE token_sha256 = $1
          FOR UPDATE`,
        [tokenSha256],
      )).rows?.[0];
      const now = this.now();
      if (
        !invite
        || invite.accepted_at
        || invite.revoked_at
        || new Date(invite.expires_at).getTime() <= now.getTime()
      ) {
        throw new WorkbenchAuthError(
          'WORKBENCH_INVITE_INVALID',
          400,
          'Invite is invalid, expired or already used',
        );
      }
      assertPasswordPolicy(password, invite.login_name);
      const member = await this.createMemberWithin(client, {
        loginName: invite.login_name,
        password,
        displayName: invite.display_name,
        memberRole: invite.member_role,
        externalSubject: `workbench:invite:${invite.invite_id}`,
        auditActorMemberId: null,
        auditAction: 'WORKBENCH_INVITE_ACCEPTED',
      });
      await client.query(
        `UPDATE workbench.member_invite
            SET accepted_at = $2, accepted_member_id = $3
          WHERE invite_id = $1`,
        [invite.invite_id, now, member.memberId],
      );
      return member;
    });
  }

  async login({ loginName, password }) {
    let normalizedLogin;
    try {
      normalizedLogin = normalizeLoginName(loginName);
    } catch {
      this.passwordWork.verify('invalid', this.dummyPasswordHash);
      throw new WorkbenchAuthError(
        'WORKBENCH_LOGIN_INVALID',
        401,
        'Login or password is invalid',
      );
    }
    if (typeof password !== 'string' || password.length === 0) {
      this.passwordWork.verify('invalid', this.dummyPasswordHash);
      throw new WorkbenchAuthError(
        'WORKBENCH_LOGIN_INVALID',
        401,
        'Login or password is invalid',
      );
    }
    const outcome = await this.inTransaction(async (client) => {
      const row = (await client.query(
        `SELECT c.member_id::text, c.login_name, c.password_hash,
                c.failed_attempts, c.locked_until,
                c.must_change_password,
                m.display_name, m.member_role, m.active
           FROM workbench.member_credential c
           JOIN workflow_platform.member m
             ON m.member_id = c.member_id
          WHERE c.login_name = $1
          FOR UPDATE OF c`,
        [normalizedLogin],
      )).rows?.[0];
      if (!row) {
        this.passwordWork.verify(password, this.dummyPasswordHash);
        return { failure: 'invalid' };
      }
      if (row.active !== true) {
        this.passwordWork.verify(password, this.dummyPasswordHash);
        return { failure: 'invalid' };
      }
      const now = this.now();
      if (row.locked_until && new Date(row.locked_until).getTime() > now.getTime()) {
        return {
          failure: 'locked',
          lockedUntil: new Date(row.locked_until).toISOString(),
        };
      }
      const matches = this.passwordWork.verify(password, row.password_hash);
      if (!matches) {
        const failedAttempts = Number(row.failed_attempts ?? 0) + 1;
        const locked = failedAttempts >= MAX_FAILED_ATTEMPTS;
        const lockedUntil = locked
          ? new Date(now.getTime() + LOCK_DURATION_MS)
          : null;
        await client.query(
          `UPDATE workbench.member_credential
              SET failed_attempts = $2,
                  locked_until = $3,
                  updated_at = $4
            WHERE member_id = $1`,
          [row.member_id, failedAttempts, lockedUntil, now],
        );
        await this.appendAudit({
          actorMemberId: row.member_id,
          action: 'WORKBENCH_LOGIN_FAILED',
          targetType: 'session',
          targetId: null,
          metadata: {
            failed_attempts: failedAttempts,
            locked,
          },
        }, client);
        return {
          failure: locked ? 'locked' : 'invalid',
          ...(lockedUntil ? { lockedUntil: lockedUntil.toISOString() } : {}),
        };
      }
      await client.query(
        `UPDATE workbench.member_credential
            SET failed_attempts = 0,
                locked_until = NULL,
                updated_at = $2
          WHERE member_id = $1`,
        [row.member_id, now],
      );
      const sessionId = checkedUuid(this.id(), 'session id');
      const sessionToken = generateOpaqueToken();
      const csrfToken = generateOpaqueToken();
      const expiresAt = new Date(
        now.getTime() + this.sessionTtlSeconds * 1000,
      );
      await client.query(
        `INSERT INTO workbench.member_session (
             session_id, member_id, token_sha256, csrf_token_sha256,
             expires_at, last_seen_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [
          sessionId,
          row.member_id,
          hashToken(sessionToken),
          hashToken(csrfToken),
          expiresAt,
          now,
        ],
      );
      await this.appendAudit({
        actorMemberId: row.member_id,
        action: 'WORKBENCH_LOGIN_SUCCEEDED',
        targetType: 'session',
        targetId: sessionId,
        metadata: {},
      }, client);
      return {
        failure: null,
        member: {
          ...memberFromRow(row),
          lockedUntil: null,
        },
        session: {
          sessionId,
          sessionToken,
          csrfToken,
          expiresAt: expiresAt.toISOString(),
        },
      };
    });
    if (outcome.failure === 'locked') {
      throw new WorkbenchAuthError(
        'WORKBENCH_ACCOUNT_LOCKED',
        423,
        'Account is temporarily locked after repeated login failures',
      );
    }
    if (outcome.failure === 'invalid') {
      throw new WorkbenchAuthError(
        'WORKBENCH_LOGIN_INVALID',
        401,
        'Login or password is invalid',
      );
    }
    return {
      member: outcome.member,
      ...outcome.session,
    };
  }

  async authenticateSession({ sessionToken, touch = true }) {
    const tokenSha256 = hashToken(sessionToken);
    const now = this.now();
    const row = (await this.pool.query(
      `UPDATE workbench.member_session s
          SET last_seen_at = CASE WHEN $2 THEN $3 ELSE s.last_seen_at END
         FROM workflow_platform.member m,
              workbench.member_credential c
        WHERE s.token_sha256 = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > $3
          AND m.member_id = s.member_id
          AND m.active = true
          AND c.member_id = s.member_id
       RETURNING s.session_id::text, s.csrf_token_sha256, s.expires_at,
                 m.member_id::text, c.login_name, m.display_name,
                 m.member_role, m.active, c.must_change_password,
                 c.locked_until`,
      [tokenSha256, touch === true, now],
    )).rows?.[0];
    if (!row) {
      throw new WorkbenchAuthError(
        'WORKBENCH_SESSION_INVALID',
        401,
        'Session is invalid or expired',
      );
    }
    return {
      sessionId: String(row.session_id),
      csrfTokenSha256: String(row.csrf_token_sha256),
      expiresAt: new Date(row.expires_at).toISOString(),
      member: memberFromRow(row),
    };
  }

  verifyCsrf(session, csrfToken) {
    if (!csrfMatches(session?.csrfTokenSha256, csrfToken)) {
      throw new WorkbenchAuthError(
        'WORKBENCH_CSRF_INVALID',
        403,
        'CSRF token is invalid',
      );
    }
    return true;
  }

  async revokeSession({ sessionToken, actorMemberId = null }) {
    const tokenSha256 = hashToken(sessionToken);
    return this.inTransaction(async (client) => {
      const now = this.now();
      const row = (await client.query(
        `SELECT session_id::text, member_id::text, revoked_at
           FROM workbench.member_session
          WHERE token_sha256 = $1
          FOR UPDATE`,
        [tokenSha256],
      )).rows?.[0];
      if (!row) {
        throw new WorkbenchAuthError(
          'WORKBENCH_SESSION_INVALID',
          401,
          'Session is invalid',
        );
      }
      if (
        actorMemberId !== null
        && checkedUuid(actorMemberId, 'actor member id') !== String(row.member_id)
      ) {
        throw new WorkbenchAuthError(
          'WORKBENCH_SESSION_FORBIDDEN',
          403,
          'Session belongs to another member',
        );
      }
      if (!row.revoked_at) {
        await client.query(
          `UPDATE workbench.member_session
              SET revoked_at = $2
            WHERE session_id = $1`,
          [row.session_id, now],
        );
        await this.appendAudit({
          actorMemberId: row.member_id,
          action: 'WORKBENCH_SESSION_REVOKED',
          targetType: 'session',
          targetId: row.session_id,
          metadata: {},
        }, client);
      }
      return { revoked: true, sessionId: String(row.session_id) };
    });
  }

  async listMembers({ actorMemberId }) {
    return this.inTransaction(async (client) => {
      await this.requireActor(client, actorMemberId, { owner: true });
      const rows = (await client.query(
        `SELECT m.member_id::text, c.login_name, m.display_name,
                m.member_role, m.active, c.must_change_password,
                c.failed_attempts, c.locked_until,
                m.created_at, m.updated_at
           FROM workflow_platform.member m
           LEFT JOIN workbench.member_credential c
             ON c.member_id = m.member_id
          ORDER BY m.member_role DESC, m.display_name, m.member_id`,
      )).rows ?? [];
      return rows.map((row) => ({
        ...memberFromRow(row),
        failedAttempts: Number(row.failed_attempts ?? 0),
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      }));
    });
  }

  async setMemberActive({
    actorMemberId,
    targetMemberId,
    active,
  }) {
    if (typeof active !== 'boolean') {
      throw new WorkbenchAuthError(
        'WORKBENCH_ACTIVE_INVALID',
        400,
        'active must be true or false',
      );
    }
    const actorId = checkedUuid(actorMemberId, 'actor member id');
    const targetId = checkedUuid(targetMemberId, 'target member id');
    return this.inTransaction(async (client) => {
      await this.requireActor(client, actorId, { owner: true });
      const target = (await client.query(
        `SELECT member_id::text, display_name, member_role, active
           FROM workflow_platform.member
          WHERE member_id = $1
          FOR UPDATE`,
        [targetId],
      )).rows?.[0];
      if (!target) {
        throw new WorkbenchAuthError(
          'WORKBENCH_MEMBER_NOT_FOUND',
          404,
          'Member not found',
        );
      }
      if (targetId === actorId && !active) {
        throw new WorkbenchAuthError(
          'WORKBENCH_SELF_DEACTIVATION_FORBIDDEN',
          409,
          'Owner cannot deactivate the current account',
        );
      }
      if (target.member_role === 'owner' && active !== true) {
        const ownerCount = Number((await client.query(
          `SELECT count(*)::int AS owner_count
             FROM workflow_platform.member
            WHERE member_role = 'owner' AND active = true`,
        )).rows?.[0]?.owner_count ?? 0);
        if (ownerCount <= 1) {
          throw new WorkbenchAuthError(
            'WORKBENCH_LAST_OWNER_FORBIDDEN',
            409,
            'The last active owner cannot be deactivated',
          );
        }
      }
      const now = this.now();
      await client.query(
        `UPDATE workflow_platform.member
            SET active = $2, updated_at = $3
          WHERE member_id = $1`,
        [targetId, active, now],
      );
      if (!active) {
        await client.query(
          `UPDATE workbench.member_session
              SET revoked_at = COALESCE(revoked_at, $2)
            WHERE member_id = $1`,
          [targetId, now],
        );
      }
      await this.appendAudit({
        actorMemberId: actorId,
        action: active
          ? 'WORKBENCH_MEMBER_ACTIVATED'
          : 'WORKBENCH_MEMBER_DEACTIVATED',
        targetType: 'member',
        targetId,
        metadata: {},
      }, client);
      return {
        memberId: targetId,
        active,
      };
    });
  }

  async resetMemberPassword({
    actorMemberId = null,
    targetMemberId,
    newPassword,
    localRecovery = false,
  }) {
    const targetId = checkedUuid(targetMemberId, 'target member id');
    const recovery = localRecovery === true;
    if (!recovery) {
      checkedUuid(actorMemberId, 'actor member id');
    }
    return this.inTransaction(async (client) => {
      if (!recovery) {
        await this.requireActor(client, actorMemberId, { owner: true });
      }
      const target = (await client.query(
        `SELECT c.member_id::text, c.login_name, c.must_change_password,
                m.display_name, m.member_role, m.active,
                c.locked_until
           FROM workbench.member_credential c
           JOIN workflow_platform.member m
             ON m.member_id = c.member_id
          WHERE c.member_id = $1
          FOR UPDATE OF c`,
        [targetId],
      )).rows?.[0];
      if (!target) {
        throw new WorkbenchAuthError(
          'WORKBENCH_MEMBER_NOT_FOUND',
          404,
          'Workbench credential not found',
        );
      }
      assertPasswordPolicy(newPassword, target.login_name);
      const now = this.now();
      const passwordHash = this.passwordWork.hash(newPassword);
      await client.query(
        `UPDATE workbench.member_credential
            SET password_hash = $2,
                password_changed_at = $3,
                failed_attempts = 0,
                locked_until = NULL,
                must_change_password = false,
                updated_at = $3
          WHERE member_id = $1`,
        [targetId, passwordHash, now],
      );
      await client.query(
        `UPDATE workbench.member_session
            SET revoked_at = COALESCE(revoked_at, $2)
          WHERE member_id = $1`,
        [targetId, now],
      );
      await this.appendAudit({
        actorMemberId: recovery ? null : actorMemberId,
        action: 'WORKBENCH_PASSWORD_RESET',
        targetType: 'member',
        targetId,
        metadata: { local_recovery: recovery },
      }, client);
      return {
        memberId: targetId,
        passwordReset: true,
        allSessionsRevoked: true,
      };
    });
  }

  async changeOwnPassword({
    sessionToken,
    currentPassword,
    newPassword,
  }) {
    const tokenSha256 = hashToken(sessionToken);
    if (
      typeof currentPassword !== 'string'
      || typeof newPassword !== 'string'
    ) {
      throw new WorkbenchAuthError(
        'WORKBENCH_PASSWORD_INVALID',
        400,
        'Current and new passwords are required',
      );
    }
    return this.inTransaction(async (client) => {
      const now = this.now();
      const row = (await client.query(
        `SELECT s.session_id::text, s.member_id::text, c.login_name,
                c.password_hash
           FROM workbench.member_session s
           JOIN workbench.member_credential c
             ON c.member_id = s.member_id
           JOIN workflow_platform.member m
             ON m.member_id = s.member_id
          WHERE s.token_sha256 = $1
            AND s.revoked_at IS NULL
            AND s.expires_at > $2
            AND m.active = true
          FOR UPDATE OF c, s`,
        [tokenSha256, now],
      )).rows?.[0];
      if (!row) {
        throw new WorkbenchAuthError(
          'WORKBENCH_SESSION_INVALID',
          401,
          'Session is invalid or expired',
        );
      }
      if (!this.passwordWork.verify(currentPassword, row.password_hash)) {
        throw new WorkbenchAuthError(
          'WORKBENCH_CURRENT_PASSWORD_INVALID',
          401,
          'Current password is invalid',
        );
      }
      assertPasswordPolicy(newPassword, row.login_name);
      if (this.passwordWork.verify(newPassword, row.password_hash)) {
        throw new WorkbenchAuthError(
          'WORKBENCH_PASSWORD_REUSED',
          409,
          'New password must differ from the current password',
        );
      }
      const passwordHash = this.passwordWork.hash(newPassword);
      await client.query(
        `UPDATE workbench.member_credential
            SET password_hash = $2,
                password_changed_at = $3,
                failed_attempts = 0,
                locked_until = NULL,
                must_change_password = false,
                updated_at = $3
          WHERE member_id = $1`,
        [row.member_id, passwordHash, now],
      );
      await client.query(
        `UPDATE workbench.member_session
            SET revoked_at = COALESCE(revoked_at, $2)
          WHERE member_id = $1`,
        [row.member_id, now],
      );
      await this.appendAudit({
        actorMemberId: row.member_id,
        action: 'WORKBENCH_PASSWORD_CHANGED',
        targetType: 'member',
        targetId: row.member_id,
        metadata: {},
      }, client);
      return {
        memberId: String(row.member_id),
        passwordChanged: true,
        allSessionsRevoked: true,
      };
    });
  }
}
