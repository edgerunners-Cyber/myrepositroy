import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import { WorkflowRequestService } from '../workflow-platform/service.mjs';
import { WorkbenchAuthService } from '../workbench/auth-service.mjs';
import { WorkbenchReadService } from '../workbench/read-service.mjs';
import { WorkbenchUploadService } from '../workbench/upload-service.mjs';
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

export function createWorkbenchApplication({
  pool,
  environment = process.env,
  bindHost = environment.WORKBENCH_HOST ?? '127.0.0.1',
} = {}) {
  const publicOrigin = environment.WORKBENCH_PUBLIC_ORIGIN ?? null;
  const allowedHosts = parseList(environment.WORKBENCH_ALLOWED_HOSTS);
  if (!isLoopback(bindHost) && !publicOrigin && allowedHosts.length === 0) {
    throw new Error(
      'Non-loopback workbench bind requires WORKBENCH_PUBLIC_ORIGIN or WORKBENCH_ALLOWED_HOSTS',
    );
  }
  const auth = new WorkbenchAuthService({ pool });
  const read = new WorkbenchReadService({ pool });
  const workflowService = new WorkflowRequestService({ pool });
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
    }),
    auth,
    read,
    upload,
    workflowService,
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
  const pool = getPool();
  const application = createWorkbenchApplication({
    pool,
    bindHost: host,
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
    `Workbench API listening on http://${displayHost}:${actualPort}\n`,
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

export { parseHost, parsePort };
