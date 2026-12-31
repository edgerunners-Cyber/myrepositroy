import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createWorkbenchHttpServer } from '../workbench/http-server.mjs';

const MEMBER = {
  memberId: '11111111-1111-4111-8111-111111111111',
  loginName: 'owner',
  displayName: 'Owner',
  memberRole: 'owner',
  active: true,
  mustChangePassword: false,
};
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_TOKEN = 'session-token-for-workbench-http-tests';
const CSRF_TOKEN = 'csrf-token-for-workbench-http-tests';
const OTHER_MEMBER_ID = '33333333-3333-4333-8333-333333333333';

function sessionExpiry() {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

function cookiePairs(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return values.map((value) => value.split(';')[0]).join('; ');
}

async function startFixture(serverOptions = {}) {
  const calls = [];
  const reportRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-http-'));
  const reportFile = path.join(
    reportRoot,
    'multistore-daily-brief-2026-12-31.pdf',
  );
  await fs.writeFile(reportFile, '%PDF-test\n', 'utf8');
  const auth = {
    async login({ loginName, password }) {
      calls.push({ type: 'login', loginName, password });
      if (loginName !== 'owner' || password !== 'correct-password') {
        const error = new Error('invalid');
        error.code = 'WORKBENCH_LOGIN_INVALID';
        error.httpStatus = 401;
        throw error;
      }
      return {
        member: MEMBER,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        sessionToken: SESSION_TOKEN,
        csrfToken: CSRF_TOKEN,
        expiresAt: sessionExpiry(),
      };
    },
    async authenticateSession({ sessionToken }) {
      if (sessionToken !== SESSION_TOKEN) {
        const error = new Error('invalid session');
        error.code = 'WORKBENCH_SESSION_INVALID';
        error.httpStatus = 401;
        throw error;
      }
      return {
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        csrfTokenSha256: 'stored-csrf-digest',
        expiresAt: sessionExpiry(),
        member: MEMBER,
      };
    },
    verifyCsrf(_session, csrfToken) {
      if (csrfToken !== CSRF_TOKEN) {
        const error = new Error('invalid csrf');
        error.code = 'WORKBENCH_CSRF_INVALID';
        error.httpStatus = 403;
        throw error;
      }
      return true;
    },
    async revokeSession({ actorMemberId }) {
      calls.push({ type: 'logout', actorMemberId });
      return { revoked: true };
    },
    async appendAudit(event) {
      calls.push({ type: 'audit', event });
      return '1';
    },
    async acceptInvite({ inviteToken, password }) {
      calls.push({ type: 'acceptInvite', inviteToken, password });
      return {
        ...MEMBER,
        memberId: OTHER_MEMBER_ID,
        loginName: 'new.member',
        displayName: 'New Member',
        memberRole: 'member',
      };
    },
    async listMembers() {
      return [MEMBER];
    },
    async createInvite(input) {
      calls.push({ type: 'createInvite', input });
      return {
        inviteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        inviteToken: 'one-time-invite-token',
        loginName: input.loginName,
        displayName: input.displayName,
        memberRole: input.memberRole,
        expiresAt: sessionExpiry(),
      };
    },
    async setMemberActive(input) {
      calls.push({ type: 'setMemberActive', input });
      return { memberId: input.targetMemberId, active: input.active };
    },
  };
  const read = {
    async getOverview() {
      return {
        generatedAt: new Date().toISOString(),
        counts: {
          shopCount: 15,
          taskCount: 20,
          awaitingApproval: 1,
          queued: 2,
          running: 1,
          succeeded: 15,
          blocked: 1,
          outcomeUnknown: 0,
        },
        shops: [{
          shopCode: 'SGSGLCCVLL3U',
          shopName: 'Food SG',
          region: 'SG',
          credentialStatus: 'authorized',
          runtimeProfileStatus: 'ready',
          hasCollectedData: true,
        }],
        reports: [],
        latestReport: null,
      };
    },
    async listApprovals() {
      return {
        generatedAt: new Date().toISOString(),
        approvals: [{
          requestId: REQUEST_ID,
          workflowCode: 'tap_link_export',
          nodeCode: 'tap.link.generate',
          riskKind: 'key_node',
          shopCode: 'SGSGLCCVLL3U',
          requestedByName: 'Owner',
        }],
      };
    },
    async listTasks() {
      return { generatedAt: new Date().toISOString(), tasks: [] };
    },
    async getTask() {
      return null;
    },
    async approveRequest({ member, requestId, workflowService }) {
      calls.push({ type: 'approve', memberId: member.memberId, requestId });
      return workflowService.approveAndQueue({
        requestId,
        approverId: member.memberId,
      });
    },
    async listReports() {
      return [{
        businessDate: '2026-12-31',
        complete: true,
        updatedAt: new Date().toISOString(),
        docx: null,
        pdf: {
          fileName: 'multistore-daily-brief-2026-12-31.pdf',
          bytes: 11,
        },
      }];
    },
    async resolveReportFile(_member, fileName) {
      assert.equal(fileName, 'multistore-daily-brief-2026-12-31.pdf');
      return reportFile;
    },
    async adminMaintenanceSnapshot() {
      return { git: { head: 'abc123' } };
    },
  };
  const upload = {
    async upload(input) {
      calls.push({ type: 'upload', input });
      return {
        ok: true,
        batchId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        status: 'preview_ready',
        summary: { counts: { accepted: 1 } },
        rows: [{
          rowNumber: 2,
          shopCode: 'SGSGLCCVLL3U',
          status: 'accepted',
        }],
      };
    },
  };
  const workflowService = {
    async approveAndQueue({ requestId, approverId }) {
      return {
        requestId,
        approverId,
        state: 'queued',
      };
    },
  };
  const pool = {
    async query(sql) {
      if (sql === 'SELECT 1') return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
  };
  const context = createWorkbenchHttpServer({
    auth,
    read,
    upload,
    workflowService,
    pool,
    projectRoot: path.resolve('.'),
    reportsRoot: reportRoot,
    bindHost: '127.0.0.1',
    ...serverOptions,
  });
  await new Promise((resolve) => context.server.listen(0, '127.0.0.1', resolve));
  const address = context.server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    calls,
    context,
    origin,
    reportRoot,
    async close() {
      await new Promise((resolve) => context.server.close(resolve));
      await fs.rm(reportRoot, { recursive: true, force: true });
    },
  };
}

async function login(fixture) {
  const response = await fetch(`${fixture.origin}/api/session/login`, {
    method: 'POST',
    headers: {
      Origin: fixture.origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      loginName: 'owner',
      password: 'correct-password',
    }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  return {
    payload,
    cookie: cookiePairs(response),
  };
}

test('workbench serves strict static shell and public health route', async () => {
  const fixture = await startFixture();
  try {
    const shell = await fetch(`${fixture.origin}/`);
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /运营工作台/u);
    assert.match(shell.headers.get('content-security-policy'), /script-src 'self'/u);
    assert.doesNotMatch(
      shell.headers.get('content-security-policy'),
      /unsafe-inline/u,
    );
    const health = await fetch(`${fixture.origin}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).service, 'workbench-portal');
  } finally {
    await fixture.close();
  }
});

test('login issues session cookies and restores CSRF after reload', async () => {
  const fixture = await startFixture();
  try {
    const { payload, cookie } = await login(fixture);
    assert.equal(payload.member.role, 'owner');
    assert.equal(payload.csrfToken, CSRF_TOKEN);
    assert.match(cookie, /tiktok_workbench_session=/u);
    assert.match(cookie, /tiktok_workbench_csrf=/u);

    const session = await fetch(`${fixture.origin}/api/session`, {
      headers: { Cookie: cookie },
    });
    assert.equal(session.status, 200);
    const sessionPayload = await session.json();
    assert.equal(sessionPayload.authenticated, true);
    assert.equal(sessionPayload.csrfToken, CSRF_TOKEN);

    const unauthorized = await fetch(`${fixture.origin}/api/overview`);
    assert.equal(unauthorized.status, 401);
  } finally {
    await fixture.close();
  }
});

test('local test mode enters as owner without cookies and exposes tool catalog', async () => {
  const fixture = await startFixture({
    testMode: true,
    testMember: MEMBER,
  });
  try {
    const session = await fetch(`${fixture.origin}/api/session`);
    assert.equal(session.status, 200);
    const sessionPayload = await session.json();
    assert.equal(sessionPayload.mode, 'local_test');
    assert.equal(sessionPayload.member.role, 'owner');
    assert.equal(sessionPayload.csrfToken, null);

    const overview = await fetch(`${fixture.origin}/api/overview`);
    assert.equal(overview.status, 200);
    assert.equal((await overview.json()).overview.counts.authorizedStores, 15);

    const tools = await fetch(`${fixture.origin}/api/tools`);
    assert.equal(tools.status, 200);
    assert.deepEqual(
      (await tools.json()).tools.map((tool) => tool.code),
      ['tap_link_export', 'auto_listing'],
    );

    const approved = await fetch(
      `${fixture.origin}/api/approvals/${REQUEST_ID}/approve`,
      {
        method: 'POST',
        headers: {
          Origin: fixture.origin,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    assert.equal(approved.status, 200);

    const invite = await fetch(`${fixture.origin}/api/admin/invites`, {
      method: 'POST',
      headers: {
        Origin: fixture.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        loginName: 'test.member',
        displayName: 'Test Member',
      }),
    });
    assert.equal(invite.status, 403);
    assert.equal((await invite.json()).code, 'WORKBENCH_AUTH_DISABLED');
  } finally {
    await fixture.close();
  }
});

test('local test mode refuses non-loopback binding', () => {
  assert.throws(
    () => createWorkbenchHttpServer({
      auth: { login() {} },
      read: { getOverview() {} },
      upload: { upload() {} },
      testMode: true,
      testMember: MEMBER,
      bindHost: '0.0.0.0',
      pool: { query() {} },
    }),
    /loopback-only bind/u,
  );
});

test('mutation requires same origin and per-session CSRF before approval', async () => {
  const fixture = await startFixture();
  try {
    const { cookie } = await login(fixture);
    const pathName = `/api/approvals/${REQUEST_ID}/approve`;
    const noCsrf = await fetch(`${fixture.origin}${pathName}`, {
      method: 'POST',
      headers: {
        Origin: fixture.origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    const wrongOrigin = await fetch(`${fixture.origin}${pathName}`, {
      method: 'POST',
      headers: {
        Origin: 'http://evil.invalid',
        Cookie: cookie,
        'X-CSRF-Token': CSRF_TOKEN,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(wrongOrigin.status, 403);

    const approved = await fetch(`${fixture.origin}${pathName}`, {
      method: 'POST',
      headers: {
        Origin: fixture.origin,
        Cookie: cookie,
        'X-CSRF-Token': CSRF_TOKEN,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).result.state, 'queued');
    assert.ok(fixture.calls.some((call) =>
      call.type === 'approve' && call.requestId === REQUEST_ID));
    assert.ok(fixture.calls.some((call) =>
      call.type === 'audit'
      && call.event.action === 'WORKBENCH_APPROVAL_GRANTED'));
  } finally {
    await fixture.close();
  }
});

test('multipart upload passes bytes and safe fields to upload service', async () => {
  const fixture = await startFixture();
  try {
    const { cookie } = await login(fixture);
    const form = new FormData();
    form.append('workflowCode', 'tap_link_export');
    form.append('execute', 'true');
    form.append('rate', '1000');
    form.append(
      'file',
      new Blob(['Shop Code,Product ID\nSGSGLCCVLL3U,123456\n'], {
        type: 'text/csv',
      }),
      'tap.csv',
    );
    const response = await fetch(`${fixture.origin}/api/uploads`, {
      method: 'POST',
      headers: {
        Origin: fixture.origin,
        Cookie: cookie,
        'X-CSRF-Token': CSRF_TOKEN,
      },
      body: form,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.status, 'preview_ready');
    const call = fixture.calls.find((item) => item.type === 'upload');
    assert.equal(call.input.actorMemberId, MEMBER.memberId);
    assert.equal(call.input.workflowCode, 'tap_link_export');
    assert.equal(call.input.fields.rate, '1000');
    assert.equal(call.input.dryRun, false);
    assert.match(call.input.bytes.toString('utf8'), /SGSGLCCVLL3U/u);
  } finally {
    await fixture.close();
  }
});

test('report downloads require login and remain constrained to daily brief files', async () => {
  const fixture = await startFixture();
  try {
    const { cookie } = await login(fixture);
    const listing = await fetch(`${fixture.origin}/api/reports`, {
      headers: { Cookie: cookie },
    });
    const listingPayload = await listing.json();
    assert.equal(
      listingPayload.reports[0].pdfUrl,
      '/api/reports/files/multistore-daily-brief-2026-12-31.pdf',
    );
    const download = await fetch(`${fixture.origin}${listingPayload.reports[0].pdfUrl}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.match(download.headers.get('content-disposition'), /^inline;/u);
    assert.equal(await download.text(), '%PDF-test\n');
    const anonymous = await fetch(
      `${fixture.origin}/api/reports/files/multistore-daily-brief-2026-12-31.pdf`,
    );
    assert.equal(anonymous.status, 401);
  } finally {
    await fixture.close();
  }
});

test('invite acceptance is public but still protected by same-origin validation', async () => {
  const fixture = await startFixture();
  try {
    const denied = await fetch(`${fixture.origin}/api/invites/token/accept`, {
      method: 'POST',
      headers: {
        Origin: 'http://evil.invalid',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'a-long-member-password' }),
    });
    assert.equal(denied.status, 403);
    const accepted = await fetch(`${fixture.origin}/api/invites/token/accept`, {
      method: 'POST',
      headers: {
        Origin: fixture.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'a-long-member-password' }),
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).member.role, 'member');
    assert.ok(fixture.calls.some((call) => call.type === 'acceptInvite'));
  } finally {
    await fixture.close();
  }
});
