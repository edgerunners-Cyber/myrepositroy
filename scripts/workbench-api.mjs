import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import { WorkflowRequestService } from '../workflow-platform/service.mjs';
import { WorkbenchAuthService } from '../workbench/auth-service.mjs';
import { WorkbenchReadService } from '../workbench/read-service.mjs';
import { WorkbenchUploadService } from '../workbench/upload-service.mjs';
import { WorkbenchAdsService } from '../workbench/ads-service.mjs';
import { WorkbenchFeatureService } from '../workbench/feature-service.mjs';
import {
  WORKBENCH_DEFAULT_PORT,
  createWorkbenchHttpServer,
} from '../workbench/http-server.mjs';

function parsePort(args = [], environment = process.env) {
  let raw = environment.WORKBENCH_PORT ?? WORKBENCH_DEFAULT_PORT;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--port') {
      if (index + 1 >= args.length) throw new Error('--port requires a value');
      raw = args[index + 1];
      index += 1;
    } else if (argument.startsWith('--port=')) {
      raw = argument.slice('--port='.length);
    } else if (argument.startsWith('--host=')) {
      // Host is parsed separately below.
    } else if (argument === '--host') {
      index += 1;
    } else if (argument.startsWith('--auth-mode=')) {
      // Authentication mode is parsed separately below.
    } else if (argument === '--auth-mode') {
      index += 1;
    } else {
      throw new Error(`Unknown workbench API argument: ${argument}`);
    }
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Workbench port must be an integer from 1 to 65535');
  }
  return port;
}

function parseAuthMode(args = [], environment = process.env) {
  let raw = environment.WORKBENCH_AUTH_MODE ?? 'password';
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--auth-mode') {
      if (index + 1 >= args.length) {
        throw new Error('--auth-mode requires a value');
      }
      raw = args[index + 1];
      index += 1;
    } else if (argument.startsWith('--auth-mode=')) {
      raw = argument.slice('--auth-mode='.length);
    }
  }
  const mode = String(raw).trim().toLowerCase();
  if (!['local-test', 'password'].includes(mode)) {
    throw new Error('Workbench auth mode must be local-test or password');
  }
  return mode;
}

function parseHost(args = [], environment = process.env) {
  let host = environment.WORKBENCH_HOST ?? '127.0.0.1';
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--host') {
      if (index + 1 >= args.length) throw new Error('--host requires a value');
      host = args[index + 1];
      index += 1;
    } else if (argument.startsWith('--host=')) {
      host = argument.slice('--host='.length);
    }
  }
  const normalized = String(host).trim();
  if (!normalized || !/^[A-Za-z0-9.:[\]-]{3,120}$/u.test(normalized)) {
    throw new Error('Workbench host invalid');
  }
  return normalized;
}

function isLoopback(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
}

function parseList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export async function createWorkbenchApplication({
  pool,
  environment = process.env,
  bindHost = environment.WORKBENCH_HOST ?? '127.0.0.1',
  authMode = environment.WORKBENCH_AUTH_MODE ?? 'password',
} = {}) {
  const publicOrigin = environment.WORKBENCH_PUBLIC_ORIGIN ?? null;
  const allowedHosts = parseList(environment.WORKBENCH_ALLOWED_HOSTS);
  if (authMode === 'local-test' && !isLoopback(bindHost)) {
    throw new Error('Workbench local test mode must bind to a loopback address');
  }
  if (
    authMode === 'password'
    && !isLoopback(bindHost)
    && !publicOrigin
    && allowedHosts.length === 0
  ) {
    throw new Error(
      'Non-loopback workbench bind requires WORKBENCH_PUBLIC_ORIGIN or WORKBENCH_ALLOWED_HOSTS',
    );
  }
  let testMember = null;
  if (authMode === 'local-test') {
    const owner = (await pool.query(
      `SELECT member_id::text, display_name, member_role, active
         FROM workflow_platform.member
        WHERE member_role = 'owner' AND active = true
        ORDER BY created_at, member_id
        LIMIT 1`,
    )).rows?.[0];
    if (!owner) {
      throw new Error('Workbench local test mode requires an active owner member');
    }
    testMember = {
      memberId: owner.member_id,
      loginName: 'local-test',
      displayName: owner.display_name,
      memberRole: owner.member_role,
      active: true,
      mustChangePassword: false,
    };
  }
  const auth = new WorkbenchAuthService({ pool });
  const read = new WorkbenchReadService({ pool });
  const workflowService = new WorkflowRequestService({ pool });
  const ads = new WorkbenchAdsService({ pool });
  const features = new WorkbenchFeatureService({ pool });
  const upload = new WorkbenchUploadService({
    pool,
    workflowRequests: workflowService,
  });
  return {
    ...createWorkbenchHttpServer({
      auth,
      read,
      upload,
      workflowService,
      adsService: ads,
      featureService: features,
      pool,
      bindHost,
      publicOrigin,
      allowedHosts,
      secureCookies:
        environment.WORKBENCH_COOKIE_SECURE === 'true'
          ? true
          : environment.WORKBENCH_COOKIE_SECURE === 'false'
            ? false
            : null,
      trustProxy: environment.WORKBENCH_TRUST_PROXY === 'true',
      testMode: authMode === 'local-test',
      testMember,
    }),
    auth,
    read,
    upload,
    workflowService,
    ads,
    features,
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function main(argv = process.argv.slice(2)) {
  const port = parsePort(argv);
  const host = parseHost(argv);
  const authMode = parseAuthMode(argv);
  const pool = getPool();
  const application = await createWorkbenchApplication({
    pool,
    bindHost: host,
    authMode,
  });
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await closeServer(application.server);
    } finally {
      await closePool();
    }
    process.stdout.write(`Workbench API stopped (${signal})\n`);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  application.server.once('error', async (error) => {
    process.stderr.write(`Workbench API server error: ${error.message}\n`);
    await closePool();
    process.exitCode = 1;
  });
  const address = await listen(application.server, port, host);
  const actualPort = typeof address === 'object' && address
    ? address.port
    : port;
  const displayHost = host.includes(':') ? `[${host}]` : host;
  process.stdout.write(
    `Workbench API listening on http://${displayHost}:${actualPort} (${authMode})\n`,
  );
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch(async (error) => {
    process.stderr.write(`Workbench API failed: ${error.message}\n`);
    await closePool();
    process.exitCode = 1;
  });
}

export { parseAuthMode, parseHost, parsePort };
