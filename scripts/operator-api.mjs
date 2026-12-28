import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getPool } from '../lib/postgres.mjs';
import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { BusinessPlatformService } from '../business-platform/service.mjs';
import { OperationsPlatformService } from '../operations-platform/service.mjs';
import {
  OperatorApiService,
  createOperatorApiServer,
} from '../lib/operator-api.mjs';

const DEFAULT_PORT = 3210;
const DEFAULT_SG_SHOP_ID = '8647084055408379024';

function parsePort(args = [], env = process.env) {
  let value = env.TIKTOK_SHOP_OPERATOR_PORT ?? DEFAULT_PORT;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--port') {
      if (index + 1 >= args.length) {
        throw new Error('--port requires a value');
      }
      value = args[index + 1];
      index += 1;
    } else if (argument.startsWith('--port=')) {
      value = argument.slice('--port='.length);
    } else {
      throw new Error(`Unknown operator API argument: ${argument}`);
    }
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('Operator API port must be an integer from 1 to 65535');
  }
  return port;
}

export function createOperatorApiApplication({
  pool,
  vault,
  allowedShopIds = [DEFAULT_SG_SHOP_ID],
  pageFile,
} = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('Operator API application requires PostgreSQL pool');
  }
  if (!vault || typeof vault.getSecret !== 'function') {
    throw new Error('Operator API application requires credential vault');
  }
  const businessEncryptedStore = new CoreEncryptedPayloadStore({
    vault,
    table: 'business_platform.encrypted_payload',
  });
  const business = new BusinessPlatformService({
    pool,
    encryptedStore: businessEncryptedStore,
  });
  const operations = new OperationsPlatformService({
    pool,
    businessPlatform: business,
    handlers: {},
  });
  const service = new OperatorApiService({
    pool,
    business,
    operations,
    allowedShopIds,
  });
  const serverContext = createOperatorApiServer({
    service,
    ...(pageFile ? { pageFile } : {}),
  });
  return {
    ...serverContext,
    service,
    business,
    operations,
    businessEncryptedStore,
  };
}

function listen(server, port) {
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
    server.listen(port, '127.0.0.1');
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function main() {
  const port = parsePort(process.argv.slice(2), process.env);
  const pool = getPool();
  const vault = new CoreDpapiCredentialVault();
  const application = createOperatorApiApplication({ pool, vault });
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await closeServer(application.server);
    } finally {
      await closePool();
    }
    process.stdout.write(`Operator API stopped (${signal})\n`);
  };

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  application.server.once('error', async (error) => {
    process.stderr.write(`Operator API server error: ${error.message}\n`);
    await closePool();
    process.exitCode = 1;
  });

  const address = await listen(application.server, port);
  const actualPort = typeof address === 'object' && address ? address.port : port;
  process.stdout.write(`Operator API listening on http://127.0.0.1:${actualPort}\n`);
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch(async (error) => {
    process.stderr.write(`Operator API failed: ${error.message}\n`);
    await closePool();
    process.exitCode = 1;
  });
}

export { parsePort };
