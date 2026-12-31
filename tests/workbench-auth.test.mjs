import assert from 'node:assert/strict';
import test from 'node:test';

import {
  WorkbenchAuthError,
  WorkbenchAuthService,
  assertPasswordPolicy,
  csrfMatches,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  normalizeLoginName,
  verifyPassword,
} from '../workbench/auth-service.mjs';
import {
  parseAdminArguments,
} from '../scripts/workbench-admin.mjs';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const INVITE_ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-31T00:00:00.000Z');
const PASSWORD = 'Correct Horse Battery 2026!';

function result(rows = [], rowCount = rows.length) {
  return { rows, rowCount };
}

function createScriptedPool(handler) {
  const calls = [];
  const query = async (sql, params = []) => {
    const normalized = String(sql).replace(/\s+/gu, ' ').trim();
    calls.push({ sql: normalized, params });
    const value = await handler(normalized, params, calls);
    return value ?? result();
  };
  const client = {
    query,
    release() {},
  };
  return {
    calls,
    pool: {
      async connect() {
        return client;
      },
      query,
    },
  };
}

test('login names and passwords enforce safe policy without logging credentials', () => {
  assert.equal(normalizeLoginName('  Owner.Admin  '), 'owner.admin');
  assert.throws(
    () => normalizeLoginName('owner admin'),
    /Login name must be/u,
  );
  assert.doesNotThrow(() => assertPasswordPolicy(PASSWORD, 'owner'));
  assert.throws(
    () => assertPasswordPolicy('short', 'owner'),
    /Password must be 12-128/u,
  );
  assert.throws(
    () => assertPasswordPolicy('Owner.Password.2026', 'owner'),
    /must not contain the login name/u,
  );
  const first = hashPassword(PASSWORD);
  const second = hashPassword(PASSWORD);
  assert.match(first, /^scrypt\$16384\$8\$1\$/u);
  assert.notEqual(first, second);
  assert.equal(verifyPassword(PASSWORD, first), true);
  assert.equal(verifyPassword('Wrong Password 2026!', first), false);
  assert.equal(verifyPassword(PASSWORD, 'scrypt$bad'), false);
});

test('opaque tokens and CSRF values are compared only by SHA-256 digest', () => {
  const token = generateOpaqueToken();
  const csrf = generateOpaqueToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(hashToken(token), /^[0-9a-f]{64}$/u);
  assert.notEqual(hashToken(token), token);
  assert.equal(csrfMatches(hashToken(csrf), csrf), true);
  assert.equal(csrfMatches(hashToken(csrf), `${csrf}x`), false);
});

test('successful login stores hashes and returns short-lived opaque session material', async () => {
  const passwordHash = hashPassword(PASSWORD);
  const { pool, calls } = createScriptedPool((sql, params) => {
    if (sql.includes('FROM workbench.member_credential c')
        && sql.includes('FOR UPDATE OF c')) {
      return result([{
        member_id: MEMBER_ID,
        login_name: 'owner',
        password_hash: passwordHash,
        failed_attempts: 0,
        locked_until: null,
        must_change_password: false,
        display_name: '系统维护员',
        member_role: 'owner',
        active: true,
      }]);
    }
    if (sql.includes('INSERT INTO workbench.member_session')) {
      assert.equal(params[0], SESSION_ID);
      assert.equal(params[1], MEMBER_ID);
      return result([{ session_id: SESSION_ID }]);
    }
    if (sql.includes('INSERT INTO workbench.audit_event')) {
      return result([{ event_id: '1' }]);
    }
    return result();
  });
  const service = new WorkbenchAuthService({
    pool,
    clock: () => NOW,
    id: () => SESSION_ID,
  });
  const login = await service.login({
    loginName: 'OWNER',
    password: PASSWORD,
  });
  assert.equal(login.member.memberId, MEMBER_ID);
  assert.equal(login.member.memberRole, 'owner');
  assert.equal(login.member.lockedUntil, null);
  assert.equal(login.sessionId, SESSION_ID);
  assert.equal(login.expiresAt, '2026-12-31T08:00:00.000Z');
  assert.match(login.sessionToken, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(login.csrfToken, /^[A-Za-z0-9_-]{43}$/u);

  const insert = calls.find((call) =>
    call.sql.includes('INSERT INTO workbench.member_session'));
  assert.equal(insert.params[2], hashToken(login.sessionToken));
  assert.equal(insert.params[3], hashToken(login.csrfToken));
  assert.notEqual(insert.params[2], login.sessionToken);
  assert.notEqual(insert.params[3], login.csrfToken);
});

test('fifth failed login locks the account after the committed counter update', async () => {
  const passwordHash = hashPassword(PASSWORD);
  let failureUpdate = null;
  const { pool } = createScriptedPool((sql, params) => {
    if (sql.includes('FROM workbench.member_credential c')
        && sql.includes('FOR UPDATE OF c')) {
      return result([{
        member_id: MEMBER_ID,
        login_name: 'owner',
        password_hash: passwordHash,
        failed_attempts: 4,
        locked_until: null,
        must_change_password: false,
        display_name: '系统维护员',
        member_role: 'owner',
        active: true,
      }]);
    }
    if (sql.includes('SET failed_attempts = $2')) {
      failureUpdate = params;
      return result();
    }
    if (sql.includes('INSERT INTO workbench.audit_event')) {
      return result([{ event_id: '2' }]);
    }
    return result();
  });
  const service = new WorkbenchAuthService({
    pool,
    clock: () => NOW,
  });
  await assert.rejects(
    () => service.login({
      loginName: 'owner',
      password: 'Wrong Password 2026!',
    }),
    (error) => {
      assert.ok(error instanceof WorkbenchAuthError);
      assert.equal(error.code, 'WORKBENCH_ACCOUNT_LOCKED');
      assert.equal(error.httpStatus, 423);
      return true;
    },
  );
  assert.equal(failureUpdate[1], 5);
  assert.equal(failureUpdate[2].toISOString(), '2026-12-31T00:15:00.000Z');
});

test('session authentication projects member and validates per-session CSRF', async () => {
  const sessionToken = generateOpaqueToken();
  const csrfToken = generateOpaqueToken();
  const { pool, calls } = createScriptedPool((sql, params) => {
    if (sql.includes('UPDATE workbench.member_session s')) {
      assert.equal(params[0], hashToken(sessionToken));
      assert.equal(params[1], true);
      assert.equal(params[2], NOW);
      return result([{
        session_id: SESSION_ID,
        csrf_token_sha256: hashToken(csrfToken),
        expires_at: new Date('2026-12-31T08:00:00.000Z'),
        member_id: MEMBER_ID,
        login_name: 'owner',
        display_name: '系统维护员',
        member_role: 'owner',
        active: true,
        must_change_password: false,
        locked_until: null,
      }]);
    }
    return result();
  });
  const service = new WorkbenchAuthService({
    pool,
    clock: () => NOW,
  });
  const session = await service.authenticateSession({ sessionToken });
  assert.equal(session.sessionId, SESSION_ID);
  assert.equal(session.member.memberId, MEMBER_ID);
  assert.equal(service.verifyCsrf(session, csrfToken), true);
  assert.throws(
    () => service.verifyCsrf(session, generateOpaqueToken()),
    (error) => error.code === 'WORKBENCH_CSRF_INVALID'
      && error.httpStatus === 403,
  );
  assert.equal(calls.length, 1);
});

test('owner invitation returns one-time token while persisting only its hash', async () => {
  let inviteInsert = null;
  const { pool } = createScriptedPool((sql, params) => {
    if (sql.includes('FROM workflow_platform.member')
        && sql.includes('WHERE member_id = $1')) {
      return result([{
        member_id: MEMBER_ID,
        display_name: '系统维护员',
        member_role: 'owner',
        active: true,
      }]);
    }
    if (sql.includes('FROM workbench.member_credential')
        && sql.includes('WHERE login_name = $1')) {
      return result([]);
    }
    if (sql.includes('FROM workbench.member_invite')
        && sql.includes('WHERE login_name = $1')) {
      return result([]);
    }
    if (sql.includes('INSERT INTO workbench.member_invite')) {
      inviteInsert = params;
      return result();
    }
    if (sql.includes('INSERT INTO workbench.audit_event')) {
      return result([{ event_id: '3' }]);
    }
    return result();
  });
  const service = new WorkbenchAuthService({
    pool,
    clock: () => NOW,
    id: () => INVITE_ID,
  });
  const invite = await service.createInvite({
    actorMemberId: MEMBER_ID,
    loginName: 'Operator.One',
    displayName: '运营一号',
    memberRole: 'member',
  });
  assert.equal(invite.inviteId, INVITE_ID);
  assert.equal(invite.loginName, 'operator.one');
  assert.equal(invite.expiresAt, '2027-01-02T00:00:00.000Z');
  assert.match(invite.inviteToken, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(inviteInsert[0], INVITE_ID);
  assert.equal(inviteInsert[1], 'operator.one');
  assert.equal(inviteInsert[4], hashToken(invite.inviteToken));
  assert.notEqual(inviteInsert[4], invite.inviteToken);
});

test('accepting an invite creates one active member and consumes the token once', async () => {
  const inviteToken = generateOpaqueToken();
  let memberInsert = null;
  let credentialInsert = null;
  let inviteUpdate = null;
  const { pool } = createScriptedPool((sql, params) => {
    if (sql.includes('FROM workbench.member_invite')
        && sql.includes('WHERE token_sha256 = $1')) {
      assert.equal(params[0], hashToken(inviteToken));
      return result([{
        invite_id: INVITE_ID,
        login_name: 'operator.one',
        display_name: '运营一号',
        member_role: 'member',
        expires_at: new Date('2027-01-02T00:00:00.000Z'),
        accepted_at: null,
        revoked_at: null,
      }]);
    }
    if (sql.includes('FROM workbench.member_credential')
        && sql.includes('WHERE login_name = $1')) {
      return result([]);
    }
    if (sql.includes('INSERT INTO workflow_platform.member')) {
      memberInsert = params;
      return result();
    }
    if (sql.includes('INSERT INTO workbench.member_credential')) {
      credentialInsert = params;
      return result();
    }
    if (sql.includes('UPDATE workbench.member_invite')) {
      inviteUpdate = params;
      return result();
    }
    if (sql.includes('INSERT INTO workbench.audit_event')) {
      return result([{ event_id: '4' }]);
    }
    return result();
  });
  const service = new WorkbenchAuthService({
    pool,
    clock: () => NOW,
    id: () => MEMBER_ID,
  });
  const member = await service.acceptInvite({
    inviteToken,
    password: PASSWORD,
  });
  assert.equal(member.memberId, MEMBER_ID);
  assert.equal(member.loginName, 'operator.one');
  assert.equal(member.memberRole, 'member');
  assert.equal(memberInsert[0], MEMBER_ID);
  assert.equal(memberInsert[2], '运营一号');
  assert.equal(memberInsert[3], 'member');
  assert.equal(credentialInsert[0], MEMBER_ID);
  assert.equal(credentialInsert[1], 'operator.one');
  assert.match(credentialInsert[2], /^scrypt\$16384\$8\$1\$/u);
  assert.deepEqual(inviteUpdate, [INVITE_ID, NOW, MEMBER_ID]);
});

test('admin CLI rejects passwords in argv and accepts safe option syntax', () => {
  assert.throws(
    () => parseAdminArguments([
      'bootstrap-owner',
      '--login=owner',
      '--password=should-never-be-here',
    ]),
    /Unsupported option: --password/u,
  );
  const parsed = parseAdminArguments([
    'create-invite',
    '--actor', MEMBER_ID,
    '--login=operator.one',
    '--display-name=运营一号',
    '--role=member',
    '--output-file=D:\\codex\\app-data\\workbench\\invite.json',
  ]);
  assert.equal(parsed.command, 'create-invite');
  assert.equal(parsed.options.get('actor'), MEMBER_ID);
  assert.equal(parsed.options.get('login'), 'operator.one');
});
