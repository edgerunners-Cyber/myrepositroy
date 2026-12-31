import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

import { projectRoot as defaultProjectRoot } from '../lib/runtime.mjs';
import {
  SESSION_COOKIE_NAME,
  WorkbenchAuthError,
  WorkbenchAuthService,
} from './auth-service.mjs';
import {
  WorkbenchReadError,
  WorkbenchReadService,
} from './read-service.mjs';
import {
  WorkbenchUploadService,
  WorkbenchUploadValidationError,
  WORKBENCH_UPLOAD_LIMITS,
} from './upload-service.mjs';
import { listToolCatalog } from './tool-catalog.mjs';
import { WorkbenchAdsService } from './ads-service.mjs';
import { WorkbenchFeatureService } from './feature-service.mjs';
import { analyzeGenericAiEvent } from '../ai-platform/generic-analyst.mjs';
import { WorkflowRequestService } from '../workflow-platform/service.mjs';

const CSRF_COOKIE_NAME = 'tiktok_workbench_csrf';
const DEFAULT_PORT = 3211;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_MULTIPART_BYTES =
  WORKBENCH_UPLOAD_LIMITS.maxUploadBytes + 2 * 1024 * 1024;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ASSET_TYPES = Object.freeze({
  'app.js': 'text/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
});
const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
});

export class WorkbenchHttpError extends Error {
  constructor(code, httpStatus, message = code) {
    super(message);
    this.name = 'WorkbenchHttpError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function normalizeOrigin(value) {
  if (!value) return null;
  const parsed = new URL(String(value));
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('WORKBENCH_PUBLIC_ORIGIN must use http or https');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('WORKBENCH_PUBLIC_ORIGIN must not include credentials or a path');
  }
  return parsed.origin;
}

function hostWithoutPort(hostHeader) {
  const value = String(hostHeader ?? '').trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end >= 0 ? value.slice(0, end + 1) : value;
  }
  return value.split(':')[0];
}

function isLoopbackHostname(hostname) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

function publicMember(member) {
  return {
    memberId: String(member.memberId ?? member.member_id),
    loginName: member.loginName ?? member.login_name ?? null,
    displayName: String(member.displayName ?? member.display_name),
    role: String(member.memberRole ?? member.member_role),
    active: member.active === true,
    mustChangePassword:
      member.mustChangePassword === true
      || member.must_change_password === true,
  };
}

function parseCookies(header) {
  const cookies = new Map();
  for (const chunk of String(header ?? '').split(';')) {
    const index = chunk.indexOf('=');
    if (index <= 0) continue;
    const name = chunk.slice(0, index).trim();
    const rawValue = chunk.slice(index + 1).trim();
    let value = rawValue;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
    if (name) cookies.set(name, decodeURIComponent(value));
  }
  return cookies;
}

function appendCookie(response, cookie) {
  const existing = response.getHeader('Set-Cookie');
  const values = existing === undefined
    ? []
    : Array.isArray(existing)
      ? existing
      : [String(existing)];
  values.push(cookie);
  response.setHeader('Set-Cookie', values);
}

function cookieAttributes({
  httpOnly,
  secure,
  maxAgeSeconds,
}) {
  return [
    'Path=/',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    httpOnly ? 'HttpOnly' : null,
    secure ? 'Secure' : null,
  ].filter(Boolean).join('; ');
}

function setSessionCookies(
  response,
  session,
  { secureCookies },
) {
  const remaining = Math.max(
    0,
    (Date.parse(session.expiresAt) - Date.now()) / 1000,
  );
  appendCookie(
    response,
    `${SESSION_COOKIE_NAME}=${session.sessionToken}; ${cookieAttributes({
      httpOnly: true,
      secure: secureCookies,
      maxAgeSeconds: remaining,
    })}`,
  );
  appendCookie(
    response,
    `${CSRF_COOKIE_NAME}=${session.csrfToken}; ${cookieAttributes({
      httpOnly: false,
      secure: secureCookies,
      maxAgeSeconds: remaining,
    })}`,
  );
}

function clearSessionCookies(response, { secureCookies }) {
  for (const [name, httpOnly] of [
    [SESSION_COOKIE_NAME, true],
    [CSRF_COOKIE_NAME, false],
  ]) {
    appendCookie(
      response,
      `${name}=; ${cookieAttributes({
        httpOnly,
        secure: secureCookies,
        maxAgeSeconds: 0,
      })}`,
    );
  }
}

function sendJson(response, status, document) {
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, 'utf8');
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
  });
  response.end(bytes);
}

function sendBytes(response, status, bytes, contentType) {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': bytes.length,
  });
  response.end(bytes);
}

async function readBody(request, maximumBytes) {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maximumBytes) {
    throw new WorkbenchHttpError(
      'WORKBENCH_REQUEST_TOO_LARGE',
      413,
      'Request body is too large',
    );
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maximumBytes) {
      throw new WorkbenchHttpError(
        'WORKBENCH_REQUEST_TOO_LARGE',
        413,
        'Request body is too large',
      );
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

async function readJson(request) {
  const bytes = await readBody(request, MAX_JSON_BYTES);
  if (bytes.length === 0) return {};
  let document;
  try {
    document = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new WorkbenchHttpError(
      'WORKBENCH_JSON_INVALID',
      400,
      'Request JSON is invalid',
    );
  }
  if (
    document === null
    || typeof document !== 'object'
    || Array.isArray(document)
  ) {
    throw new WorkbenchHttpError(
      'WORKBENCH_JSON_INVALID',
      400,
      'Request JSON must be an object',
    );
  }
  return document;
}

async function readFormData(request) {
  const contentType = String(request.headers['content-type'] ?? '');
  if (!contentType.toLowerCase().startsWith('multipart/form-data;')) {
    throw new WorkbenchHttpError(
      'WORKBENCH_MULTIPART_REQUIRED',
      415,
      'Upload requires multipart/form-data',
    );
  }
  const bytes = await readBody(request, MAX_MULTIPART_BYTES);
  let form;
  try {
    form = await new Response(bytes, {
      headers: { 'Content-Type': contentType },
    }).formData();
  } catch {
    throw new WorkbenchHttpError(
      'WORKBENCH_MULTIPART_INVALID',
      400,
      'Multipart body is invalid',
    );
  }
  return form;
}

function checkedMember(member) {
  if (!member || !UUID.test(String(member.memberId ?? ''))) {
    throw new WorkbenchAuthError(
      'WORKBENCH_SESSION_INVALID',
      401,
      'Session is invalid or expired',
    );
  }
  return member;
}

function shapedReport(report) {
  if (!report) return null;
  return {
    businessDate: report.businessDate,
    complete: report.complete === true,
    updatedAt: report.updatedAt ?? null,
    docxBytes: report.docx?.bytes ?? null,
    pdfBytes: report.pdf?.bytes ?? null,
    docxUrl: report.docx?.fileName
      ? `/api/reports/files/${encodeURIComponent(report.docx.fileName)}`
      : null,
    pdfUrl: report.pdf?.fileName
      ? `/api/reports/files/${encodeURIComponent(report.pdf.fileName)}`
      : null,
  };
}

function shapedOverview(overview, approvals, adsApprovals = []) {
  const recentApprovals = [
    ...(approvals?.approvals ?? []).map((item) => ({
      ...item,
      domain: 'workflow',
      approvalKind: 'workflow_request',
    })),
    ...adsApprovals.map((item) => ({
      domain: 'ads',
      approvalKind: 'ads_plan',
      requestId: item.planId,
      planId: item.planId,
      workflowCode: 'ads_workflow',
      nodeCode: item.operation,
      actionLabel: item.actionLabel,
      riskKind: item.riskKind,
      shopCode: item.shopId,
      requestedByName: item.createdBy,
      createdAt: item.createdAt,
      state: 'awaiting_approval',
      planSha256: item.planSha256,
      cashCapMinor: item.cashCapMinor,
      currency: item.currency,
      plannedDays: item.plannedDays,
      parameters: item.parameters,
    })),
  ].sort((left, right) =>
    String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')));
  return {
    generatedAt: overview.generatedAt,
    counts: {
      authorizedStores: overview.counts?.shopCount ?? 0,
      taskCount: overview.counts?.taskCount ?? 0,
      awaitingApprovals:
        (overview.counts?.awaitingApproval ?? 0) + adsApprovals.length,
      queuedTasks: overview.counts?.queued ?? 0,
      runningTasks: overview.counts?.running ?? 0,
      succeededTasks: overview.counts?.succeeded ?? 0,
      blockedTasks: overview.counts?.blocked ?? 0,
      outcomeUnknownTasks: overview.counts?.outcomeUnknown ?? 0,
    },
    stores: overview.shops ?? [],
    recentApprovals: recentApprovals.slice(0, 8),
    latestReport: shapedReport(overview.latestReport),
    recentReports: (overview.reports ?? []).map(shapedReport),
  };
}

async function uploadBatchDetails(pool, member, batchId) {
  if (!UUID.test(String(batchId ?? ''))) {
    throw new WorkbenchHttpError(
      'WORKBENCH_UPLOAD_BATCH_ID_INVALID',
      400,
      'Upload batch id invalid',
    );
  }
  const batchResult = await pool.query(
    `SELECT batch_id::text, actor_member_id::text, workflow_code,
            source_filename, mime_type, byte_size::text, file_sha256,
            status, summary, error_code, created_at, updated_at, completed_at
       FROM workbench.upload_batch
      WHERE batch_id = $1
        AND (actor_member_id = $2 OR $3 = true)`,
    [batchId, member.memberId, member.memberRole === 'owner'],
  );
  const batch = batchResult.rows?.[0];
  if (!batch) {
    throw new WorkbenchHttpError(
      'WORKBENCH_UPLOAD_BATCH_NOT_FOUND',
      404,
      'Upload batch not found',
    );
  }
  const rows = (await pool.query(
    `SELECT row_number, shop_code, status, request_id::text,
            error_code, detail
       FROM workbench.upload_row_result
      WHERE batch_id = $1
      ORDER BY row_number
      LIMIT 200`,
    [batchId],
  )).rows ?? [];
  return {
    batchId: batch.batch_id,
    actorMemberId: batch.actor_member_id,
    workflowCode: batch.workflow_code,
    sourceFilename: batch.source_filename,
    mimeType: batch.mime_type,
    byteSize: Number(batch.byte_size),
    fileSha256: batch.file_sha256,
    status: batch.status,
    summary: batch.summary,
    errorCode: batch.error_code,
    createdAt: new Date(batch.created_at).toISOString(),
    updatedAt: new Date(batch.updated_at).toISOString(),
    completedAt: batch.completed_at
      ? new Date(batch.completed_at).toISOString()
      : null,
    rows,
  };
}

export function createWorkbenchHttpServer({
  auth = null,
  read = null,
  upload = null,
  workflowService = null,
  adsService = null,
  featureService = null,
  aiAnalyst = analyzeGenericAiEvent,
  pool = null,
  projectRoot = defaultProjectRoot,
  reportsRoot = null,
  bindHost = '127.0.0.1',
  publicOrigin = null,
  allowedHosts = [],
  secureCookies = null,
  trustProxy = false,
  testMode = false,
  testMember = null,
} = {}) {
  if (!auth || typeof auth.login !== 'function') {
    throw new Error('Workbench HTTP server requires authentication service');
  }
  if (!read || typeof read.getOverview !== 'function') {
    throw new Error('Workbench HTTP server requires read service');
  }
  if (!upload || typeof upload.upload !== 'function') {
    throw new Error('Workbench HTTP server requires upload service');
  }
  const root = path.resolve(projectRoot);
  const webRoot = path.join(root, 'web', 'workbench');
  const indexFile = path.join(webRoot, 'index.html');
  const normalizedOrigin = normalizeOrigin(publicOrigin);
  const ads = adsService ?? (pool ? new WorkbenchAdsService({ pool }) : null);
  const features = featureService
    ?? (pool ? new WorkbenchFeatureService({ pool }) : null);
  const allowedHostSet = new Set(
    (Array.isArray(allowedHosts) ? allowedHosts : [])
      .map((value) => String(value).trim().toLowerCase())
      .filter(Boolean),
  );
  if (normalizedOrigin) {
    allowedHostSet.add(new URL(normalizedOrigin).host.toLowerCase());
  }
  const loopbackBind = isLoopbackHostname(
    hostWithoutPort(bindHost),
  );
  if (testMode) {
    if (
      loopbackBind !== true
      || normalizedOrigin !== null
      || [...allowedHostSet].some(
        (host) => !isLoopbackHostname(hostWithoutPort(host)),
      )
    ) {
      throw new Error(
        'Workbench local test mode requires a loopback-only bind without a public origin',
      );
    }
    checkedMember(testMember);
  }
  const useSecureCookies = secureCookies === null
    ? normalizedOrigin?.startsWith('https://') === true
    : secureCookies === true;
  let boundPort = null;

  function expectedOrigin(request) {
    if (normalizedOrigin) return normalizedOrigin;
    let protocol = request.socket.encrypted ? 'https' : 'http';
    if (trustProxy) {
      const forwarded = String(
        request.headers['x-forwarded-proto'] ?? '',
      ).split(',')[0].trim().toLowerCase();
      if (forwarded === 'http' || forwarded === 'https') protocol = forwarded;
    }
    return `${protocol}://${request.headers.host ?? `127.0.0.1:${boundPort}`}`;
  }

  function validateHost(request) {
    const host = String(request.headers.host ?? '').trim().toLowerCase();
    if (!host) {
      throw new WorkbenchHttpError(
        'WORKBENCH_HOST_INVALID',
        403,
        'Host header is required',
      );
    }
    if (allowedHostSet.size > 0) {
      if (!allowedHostSet.has(host)) {
        throw new WorkbenchHttpError(
          'WORKBENCH_HOST_INVALID',
          403,
          'Host header is not allowed',
        );
      }
      return;
    }
    if (!loopbackBind || !isLoopbackHostname(hostWithoutPort(host))) {
      throw new WorkbenchHttpError(
        'WORKBENCH_HOST_INVALID',
        403,
        'Host header is not allowed',
      );
    }
  }

  function validateOrigin(request) {
    const origin = String(request.headers.origin ?? '');
    if (!origin || origin !== expectedOrigin(request)) {
      throw new WorkbenchHttpError(
        'WORKBENCH_ORIGIN_INVALID',
        403,
        'Origin is invalid',
      );
    }
  }

  async function resolveSession(request, { touch = true } = {}) {
    if (testMode) {
      return {
        sessionId: 'local-test-session',
        member: checkedMember(testMember),
        sessionToken: null,
        csrfToken: null,
        cookies: new Map(),
      };
    }
    const cookies = parseCookies(request.headers.cookie);
    const sessionToken = cookies.get(SESSION_COOKIE_NAME);
    if (!sessionToken) {
      throw new WorkbenchAuthError(
        'WORKBENCH_SESSION_INVALID',
        401,
        'Session is invalid or expired',
      );
    }
    const session = await auth.authenticateSession({ sessionToken, touch });
    return {
      ...session,
      member: checkedMember(session.member),
      sessionToken,
      csrfToken: cookies.get(CSRF_COOKIE_NAME) ?? null,
      cookies,
    };
  }

  function requireMutationSecurity(request, session) {
    validateOrigin(request);
    if (testMode) return;
    const csrfToken = String(request.headers['x-csrf-token'] ?? '');
    auth.verifyCsrf(session, csrfToken);
  }

  async function handle(request, response) {
    validateHost(request);
    const method = String(request.method ?? 'GET').toUpperCase();
    const url = new URL(request.url ?? '/', 'http://workbench.local');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      await pool.query('SELECT 1');
      sendJson(response, 200, { ok: true, service: 'workbench-portal' });
      return;
    }
    if (method === 'GET' && ['/', '/index.html', '/login', '/invite'].includes(pathname)) {
      const bytes = await fs.readFile(indexFile);
      sendBytes(response, 200, bytes, 'text/html; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname.startsWith('/assets/workbench/')) {
      const name = pathname.slice('/assets/workbench/'.length);
      if (!Object.hasOwn(ASSET_TYPES, name)) {
        throw new WorkbenchHttpError(
          'WORKBENCH_ASSET_NOT_FOUND',
          404,
          'Asset not found',
        );
      }
      const bytes = await fs.readFile(path.join(webRoot, name));
      sendBytes(response, 200, bytes, ASSET_TYPES[name]);
      return;
    }

    if (method === 'POST' && pathname === '/api/session/login') {
      validateOrigin(request);
      if (testMode) {
        sendJson(response, 200, {
          ok: true,
          mode: 'local_test',
          member: publicMember(testMember),
          csrfToken: null,
          expiresAt: null,
        });
        return;
      }
      const body = await readJson(request);
      const session = await auth.login({
        loginName: body.loginName,
        password: body.password,
      });
      setSessionCookies(response, session, {
        secureCookies: useSecureCookies,
      });
      sendJson(response, 200, {
        ok: true,
        member: publicMember(session.member),
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
      return;
    }

    const inviteMatch = /^\/api\/invites\/([^/]+)\/accept$/u.exec(pathname);
    if (method === 'POST' && inviteMatch) {
      validateOrigin(request);
      if (testMode) {
        throw new WorkbenchHttpError(
          'WORKBENCH_AUTH_DISABLED',
          403,
          'Login and invitation flows are disabled in local test mode',
        );
      }
      const body = await readJson(request);
      const member = await auth.acceptInvite({
        inviteToken: decodeURIComponent(inviteMatch[1]),
        password: body.password,
      });
      sendJson(response, 200, {
        ok: true,
        member: publicMember(member),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/session') {
      const session = await resolveSession(request, { touch: false });
      if (testMode) {
        sendJson(response, 200, {
          ok: true,
          authenticated: true,
          mode: 'local_test',
          member: publicMember(session.member),
          csrfToken: null,
          expiresAt: null,
        });
        return;
      }
      if (!session.csrfToken) {
        throw new WorkbenchAuthError(
          'WORKBENCH_SESSION_INVALID',
          401,
          'Session CSRF state is missing',
        );
      }
      auth.verifyCsrf(session, session.csrfToken);
      sendJson(response, 200, {
        ok: true,
        authenticated: true,
        member: publicMember(session.member),
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/logout') {
      const session = await resolveSession(request);
      requireMutationSecurity(request, session);
      if (testMode) {
        sendJson(response, 200, { ok: true, mode: 'local_test' });
        return;
      }
      await auth.revokeSession({
        sessionToken: session.sessionToken,
        actorMemberId: session.member.memberId,
      });
      clearSessionCookies(response, { secureCookies: useSecureCookies });
      sendJson(response, 200, { ok: true });
      return;
    }

    const session = await resolveSession(request);
    const member = session.member;
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (mutating) requireMutationSecurity(request, session);

    if (method === 'GET' && pathname === '/api/tools') {
      sendJson(response, 200, {
        ok: true,
        tools: listToolCatalog(),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/features') {
      if (!features) {
        throw new Error('Workbench feature service is not configured');
      }
      sendJson(response, 200, {
        ok: true,
        ...(await features.listFeatures({ member })),
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/ai/instructions') {
      const body = await readJson(request);
      const instruction = String(body.instruction ?? '').trim();
      if (!instruction || instruction.length > 2_000) {
        throw new WorkbenchHttpError(
          'WORKBENCH_AI_INSTRUCTION_INVALID',
          400,
          'AI instruction must be 1-2000 characters',
        );
      }
      const analysis = await aiAnalyst({
        event: {
          event_id: `manual-${member.memberId}`,
          event_type: 'commerce.instruction.requested',
          domain: 'business',
          entity_type: 'member',
          entity_id: member.memberId,
          payload: {
            instruction,
            requestedByName: member.displayName,
          },
        },
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_AI_INSTRUCTION_ANALYZED',
        targetType: 'member',
        targetId: member.memberId,
        metadata: {
          agent_code: analysis.agentCode,
          action_count: analysis.analysis.recommendedActions.length,
        },
      });
      sendJson(response, 200, { ok: true, ...analysis });
      return;
    }
    if (method === 'GET' && pathname === '/api/overview') {
      const [overview, approvals, adsApprovals] = await Promise.all([
        read.getOverview(member),
        read.listApprovals(member),
        ads ? ads.listPendingReviews() : Promise.resolve([]),
      ]);
      sendJson(response, 200, {
        ok: true,
        overview: shapedOverview(overview, approvals, adsApprovals),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/approvals') {
      const workflowApprovals = await read.listApprovals(member);
      const adsApprovals = ads ? await ads.listPendingReviews() : [];
      sendJson(response, 200, {
        ok: true,
        generatedAt: workflowApprovals.generatedAt,
        approvals: [
          ...(workflowApprovals.approvals ?? []).map((item) => ({
            ...item,
            domain: 'workflow',
            approvalKind: 'workflow_request',
          })),
          ...adsApprovals.map((item) => ({
            domain: 'ads',
            approvalKind: 'ads_plan',
            requestId: item.planId,
            planId: item.planId,
            workflowCode: 'ads_workflow',
            nodeCode: item.operation,
            actionLabel: item.actionLabel,
            riskKind: item.riskKind,
            shopCode: item.shopId,
            requestedByName: item.createdBy,
            createdAt: item.createdAt,
            state: 'awaiting_approval',
            planSha256: item.planSha256,
            cashCapMinor: item.cashCapMinor,
            currency: item.currency,
            plannedDays: item.plannedDays,
            parameters: item.parameters,
            executionSeparate: true,
          })),
        ],
      });
      return;
    }
    const approveMatch = /^\/api\/approvals\/([^/]+)\/approve$/u.exec(pathname);
    if (method === 'POST' && approveMatch) {
      if (!workflowService || typeof workflowService.approveAndQueue !== 'function') {
        throw new Error('Workflow request service is not configured');
      }
      const result = await read.approveRequest({
        member,
        requestId: decodeURIComponent(approveMatch[1]),
        workflowService,
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_APPROVAL_GRANTED',
        targetType: 'workflow_request',
        targetId: decodeURIComponent(approveMatch[1]),
        metadata: { state: result.state },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const changesMatch =
      /^\/api\/approvals\/([^/]+)\/request-changes$/u.exec(pathname);
    if (method === 'POST' && changesMatch) {
      if (!workflowService || typeof workflowService.requestChanges !== 'function') {
        throw new Error('Workflow request service does not support change requests');
      }
      const body = await readJson(request);
      const requestId = decodeURIComponent(changesMatch[1]);
      const result = await workflowService.requestChanges({
        requestId,
        reviewerId: member.memberId,
        comment: body.comment,
        requestedChanges: body.requestedChanges ?? {},
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_APPROVAL_CHANGES_REQUESTED',
        targetType: 'workflow_request',
        targetId: requestId,
        metadata: { decision: 'changes_requested' },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const rejectMatch = /^\/api\/approvals\/([^/]+)\/reject$/u.exec(pathname);
    if (method === 'POST' && rejectMatch) {
      if (!workflowService || typeof workflowService.rejectRequest !== 'function') {
        throw new Error('Workflow request service does not support rejection');
      }
      const body = await readJson(request);
      const requestId = decodeURIComponent(rejectMatch[1]);
      const result = await workflowService.rejectRequest({
        requestId,
        reviewerId: member.memberId,
        comment: body.comment,
        requestedChanges: body.requestedChanges ?? {},
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_APPROVAL_REJECTED',
        targetType: 'workflow_request',
        targetId: requestId,
        metadata: { decision: 'rejected' },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    if (method === 'GET' && pathname === '/api/tasks') {
      const limit = url.searchParams.has('limit')
        ? Number(url.searchParams.get('limit'))
        : 100;
      const workflowTasks = await read.listTasks(member, { limit });
      const adsPlans = ads ? await ads.listPlans({ limit }) : [];
      const tasks = [
        ...adsPlans.map((plan) => ({
          domain: 'ads',
          taskId: plan.planId,
          requestId: plan.planId,
          workflowCode: 'ads_workflow',
          nodeCode: plan.operation,
          actionLabel: plan.actionLabel,
          riskKind: plan.riskKind,
          shopCode: plan.shopId,
          state: plan.review?.decision ?? plan.state,
          requestedByName: plan.createdBy,
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
          errorCode: plan.review?.decision ?? null,
          planSha256: plan.planSha256,
          executionSeparate: true,
        })),
        ...(workflowTasks.tasks ?? []),
      ].sort((left, right) =>
        String(right.updatedAt ?? right.createdAt ?? '')
          .localeCompare(String(left.updatedAt ?? left.createdAt ?? '')))
        .slice(0, Math.max(1, limit));
      sendJson(response, 200, {
        ok: true,
        generatedAt: workflowTasks.generatedAt,
        tasks,
      });
      return;
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/u.exec(pathname);
    if (method === 'GET' && taskMatch) {
      const task = await read.getTask(member, decodeURIComponent(taskMatch[1]));
      if (!task) {
        throw new WorkbenchHttpError(
          'WORKBENCH_TASK_NOT_FOUND',
          404,
          'Task not found',
        );
      }
      sendJson(response, 200, { ok: true, task });
      return;
    }
    if (method === 'GET' && pathname === '/api/reports') {
      const reports = await read.listReports(member, { limit: 14 });
      sendJson(response, 200, {
        ok: true,
        reports: reports.map(shapedReport),
      });
      return;
    }
    const reportFileMatch = /^\/api\/reports\/files\/([^/]+)$/u.exec(pathname);
    if (method === 'GET' && reportFileMatch) {
      const fileName = decodeURIComponent(reportFileMatch[1]);
      const filePath = await read.resolveReportFile(member, fileName);
      const bytes = await fs.readFile(filePath);
      const pdf = fileName.toLowerCase().endsWith('.pdf');
      response.setHeader(
        'Content-Disposition',
        `${pdf ? 'inline' : 'attachment'}; filename="${fileName}"`,
      );
      sendBytes(
        response,
        200,
        bytes,
        pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      return;
    }
    if (method === 'POST' && pathname === '/api/uploads') {
      const form = await readFormData(request);
      const file = form.get('file');
      if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
        throw new WorkbenchHttpError(
          'WORKBENCH_UPLOAD_FILE_REQUIRED',
          400,
          'Upload file is required',
        );
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      const fields = {};
      for (const name of ['rate', 'campaignId']) {
        const value = form.get(name);
        if (typeof value === 'string' && value.trim()) {
          fields[name] = value.trim();
        }
      }
      const result = await upload.upload({
        actorMemberId: member.memberId,
        workflowCode: String(form.get('workflowCode') ?? ''),
        filename: file.name || 'upload.bin',
        mimeType: file.type || 'application/octet-stream',
        bytes,
        fields,
        dryRun: String(form.get('execute') ?? 'false') !== 'true',
        predecessorRequestId:
          typeof form.get('predecessorRequestId') === 'string'
            ? form.get('predecessorRequestId').trim() || null
            : null,
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const uploadMatch = /^\/api\/uploads\/([^/]+)$/u.exec(pathname);
    if (method === 'GET' && uploadMatch) {
      const details = await uploadBatchDetails(
        pool,
        member,
        decodeURIComponent(uploadMatch[1]),
      );
      sendJson(response, 200, { ok: true, batch: details });
      return;
    }
    if (method === 'GET' && pathname === '/api/ads/overview') {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      sendJson(response, 200, {
        ok: true,
        overview: await ads.overview(),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/ads/plans') {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      const limit = url.searchParams.has('limit')
        ? Number(url.searchParams.get('limit'))
        : 100;
      const plans = await ads.listPlans({ limit });
      sendJson(response, 200, { ok: true, plans });
      return;
    }
    if (method === 'POST' && pathname === '/api/ads/plans') {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      const body = await readJson(request);
      const result = await ads.preparePlan({
        member,
        featureCode: body.featureCode,
        values: body.values ?? {},
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_ADS_PLAN_PREPARED',
        targetType: 'ads_plan',
        targetId: result.planId,
        metadata: {
          operation: result.operation,
          cash_cap_minor: result.cashCapMinor,
          planned_days: result.plannedDays,
        },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const adsApproveMatch =
      /^\/api\/ads\/plans\/([^/]+)\/approve$/u.exec(pathname);
    if (method === 'POST' && adsApproveMatch) {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      const body = await readJson(request);
      const planId = decodeURIComponent(adsApproveMatch[1]);
      const result = await ads.approvePlan({
        member,
        planId,
        expiresInHours: body.expiresInHours ?? 24,
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_ADS_PLAN_APPROVED',
        targetType: 'ads_plan',
        targetId: planId,
        metadata: {
          approval_id: result.approvalId,
          plan_sha256: result.planSha256,
        },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const adsDeployMatch =
      /^\/api\/ads\/plans\/([^/]+)\/approve-and-deploy$/u.exec(pathname);
    if (method === 'POST' && adsDeployMatch) {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      if (typeof ads.approveAndDeployPlan !== 'function') {
        throw new Error('Workflow Ads service does not support direct deployment');
      }
      const body = await readJson(request);
      const planId = decodeURIComponent(adsDeployMatch[1]);
      const result = await ads.approveAndDeployPlan({
        member,
        planId,
        changes: body.changes ?? {},
        instructions: body.instructions ?? {},
        approvalNote: body.approvalNote ?? '',
        expiresInHours: body.expiresInHours ?? 24,
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_ADS_PLAN_APPROVED_AND_DEPLOYED',
        targetType: 'ads_plan',
        targetId: planId,
        metadata: {
          target_plan_id: result.targetPlanId,
          execution_state: result.execution?.state ?? null,
          monitor_state: result.monitor?.state ?? null,
          external_write_attempted: result.externalWriteAttempted === true,
        },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const adsReviseMatch =
      /^\/api\/ads\/plans\/([^/]+)\/revise$/u.exec(pathname);
    if (method === 'POST' && adsReviseMatch) {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      const body = await readJson(request);
      const planId = decodeURIComponent(adsReviseMatch[1]);
      const result = await ads.revisePlan({
        member,
        planId,
        comment: body.comment,
        changes: body.changes ?? {},
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_ADS_PLAN_CHANGES_REQUESTED',
        targetType: 'ads_plan',
        targetId: planId,
        metadata: {
          replacement_plan_id: result.replacementPlanId,
        },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    const adsRejectMatch =
      /^\/api\/ads\/plans\/([^/]+)\/reject$/u.exec(pathname);
    if (method === 'POST' && adsRejectMatch) {
      if (!ads) throw new Error('Workflow Ads service is not configured');
      const body = await readJson(request);
      const planId = decodeURIComponent(adsRejectMatch[1]);
      const result = await ads.rejectPlan({
        member,
        planId,
        comment: body.comment,
      });
      await auth.appendAudit({
        actorMemberId: member.memberId,
        action: 'WORKBENCH_ADS_PLAN_REJECTED',
        targetType: 'ads_plan',
        targetId: planId,
        metadata: { decision: 'rejected' },
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
    if (method === 'GET' && pathname === '/api/admin/maintenance') {
      const snapshot = await read.adminMaintenanceSnapshot(member);
      sendJson(response, 200, { ok: true, snapshot });
      return;
    }
    if (method === 'GET' && pathname === '/api/admin/members') {
      const members = await auth.listMembers({
        actorMemberId: member.memberId,
      });
      sendJson(response, 200, {
        ok: true,
        members: members.map(publicMember),
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/admin/invites') {
      if (testMode) {
        throw new WorkbenchHttpError(
          'WORKBENCH_AUTH_DISABLED',
          403,
          'Invitation flows are disabled in local test mode',
        );
      }
      const body = await readJson(request);
      const invite = await auth.createInvite({
        actorMemberId: member.memberId,
        loginName: body.loginName,
        displayName: body.displayName,
        memberRole: body.role ?? 'member',
      });
      const origin = expectedOrigin(request);
      sendJson(response, 200, {
        ok: true,
        inviteId: invite.inviteId,
        loginName: invite.loginName,
        displayName: invite.displayName,
        role: invite.memberRole,
        expiresAt: invite.expiresAt,
        inviteUrl: `${origin}/invite?token=${encodeURIComponent(invite.inviteToken)}`,
      });
      return;
    }
    const activeMatch =
      /^\/api\/admin\/members\/([^/]+)\/active$/u.exec(pathname);
    if (method === 'POST' && activeMatch) {
      const body = await readJson(request);
      const result = await auth.setMemberActive({
        actorMemberId: member.memberId,
        targetMemberId: decodeURIComponent(activeMatch[1]),
        active: body.active,
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }

    throw new WorkbenchHttpError(
      'WORKBENCH_ROUTE_NOT_FOUND',
      404,
      'Route not found',
    );
  }

  const server = http.createServer(async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      const known = Number.isInteger(error?.httpStatus)
        && typeof error?.code === 'string';
      if (known) {
        sendJson(response, error.httpStatus, {
          ok: false,
          code: error.code,
          message: error.message,
        });
        return;
      }
      process.stderr.write(
        `Workbench API error: ${error?.code ?? 'WORKBENCH_INTERNAL_ERROR'}\n`,
      );
      if (!response.headersSent) {
        sendJson(response, 500, {
          ok: false,
          code: 'WORKBENCH_INTERNAL_ERROR',
          message: 'Workbench request failed',
        });
      } else {
        response.destroy();
      }
    }
  });
  server.on('listening', () => {
    const address = server.address();
    boundPort = typeof address === 'object' && address
      ? address.port
      : null;
  });
  return {
    server,
    webRoot,
    defaultPort: DEFAULT_PORT,
  };
}

export {
  CSRF_COOKIE_NAME,
  DEFAULT_PORT as WORKBENCH_DEFAULT_PORT,
  shapedReport,
};
