import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { TikTokCustomerServiceConnector } from '../connectors/tiktok/customer-service.mjs';
import { CustomerServiceSyncCoordinator } from '../connectors/tiktok/customer-service.mjs';
import { RestrictedTikTokReadClient } from '../connectors/tiktok/read-only-client.mjs';
import { CollectionIngestionService } from '../lib/collection-ingestion.mjs';
import { CoreDpapiCredentialVault } from '../lib/core/dpapi-credential-vault.mjs';
import { CoreEncryptedPayloadStore } from '../lib/core/encrypted-payload-store.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const REGION = 'SG';
const SHOP_ID = /^\d{1,30}$/;
const COMMAND = 'customer_service.collect';
const COUNTERS = Object.freeze([
  'conversationPages',
  'conversations',
  'messagePages',
  'messagesInserted',
  'messagesUpdated',
  'messagesInvalid',
  'failures',
]);

function positiveInteger(name, raw) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100000) {
    throw new Error(`--${name} must be an integer from 1 to 100000`);
  }
  return value;
}

function checkedShopId(raw) {
  if (typeof raw !== 'string' || !SHOP_ID.test(raw)) {
    throw new Error('--shop-id must be a numeric platform shop ID');
  }
  return raw;
}

export function parseCollectorOptions(argv = []) {
  const seen = new Set();
  const options = {
    region: REGION,
    shopId: null,
    maxConversations: null,
    maxMessagePages: 200,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--') || argument === '--') {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const equalsIndex = argument.indexOf('=');
    const name = equalsIndex === -1
      ? argument.slice(2)
      : argument.slice(2, equalsIndex);
    let raw;
    if (equalsIndex === -1) {
      raw = argv[index + 1];
      index += 1;
    } else {
      raw = argument.slice(equalsIndex + 1);
    }
    if (raw === undefined || raw === '' || raw.startsWith('--')) {
      throw new Error(`Option requires a value: --${name}`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate option: --${name}`);
    }
    seen.add(name);
    if (name === 'shop-id') {
      options.shopId = checkedShopId(raw);
    } else if (name === 'max-conversations') {
      options.maxConversations = positiveInteger(name, raw);
    } else if (name === 'max-message-pages') {
      options.maxMessagePages = positiveInteger(name, raw);
    } else {
      throw new Error(`Unsupported option: --${name}`);
    }
  }
  return options;
}

export function finalCollectionStatus(summary = {}, failed = false) {
  if (failed) return 'failed';
  return Number(summary.failures) > 0 ? 'partial' : 'succeeded';
}

function safeCounter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeResult({ status, shopId = null, summary = {} }) {
  const result = { status, shopId };
  for (const key of COUNTERS) {
    result[key] = safeCounter(summary[key]);
  }
  return result;
}

export function safeFailureEvidence(error) {
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const explicitCode = /^[A-Za-z0-9_.:-]{2,80}$/.test(rawCode)
    ? rawCode
    : null;
  const apiCode = Number.isSafeInteger(error?.apiCode)
    ? `TIKTOK_API_${error.apiCode}`
    : null;
  const httpCode = Number.isSafeInteger(error?.httpStatus)
    ? `TIKTOK_HTTP_${error.httpStatus}`
    : null;
  const code = explicitCode
    ?? apiCode
    ?? httpCode
    ?? 'CUSTOMER_SERVICE_COLLECTION_FAILED';
  const fingerprint = crypto
    .createHash('sha256')
    .update(String(error?.message ?? error ?? ''))
    .digest('hex')
    .slice(0, 16);
  return { code, fingerprint };
}

export async function resolveSelectedAuthorizedShop(
  pool,
  { region = REGION, shopId = null } = {},
) {
  if (region !== REGION) {
    throw new Error('Customer-service collector supports region SG only');
  }
  const normalizedShopId = shopId === null ? null : checkedShopId(shopId);
  const result = await pool.query(
    `SELECT shop_id, shop_cipher
       FROM meta.authorized_shop
      WHERE region = $1
        AND selected
        AND authorized
        AND ($2::text IS NULL OR shop_id = $2)
      ORDER BY shop_id`,
    [region, normalizedShopId],
  );
  if (result.rowCount === 0) {
    throw new Error('No matching selected authorized SG shop');
  }
  if (result.rowCount !== 1) {
    throw new Error(
      'Multiple selected authorized SG shops; pass --shop-id explicitly',
    );
  }
  return result.rows[0];
}

function boundIngestionFor({ ingestion, runId, region, shopId }) {
  return {
    ingestPage(envelope, rawBytes) {
      return ingestion.ingestPage(envelope, rawBytes, {
        runId,
        region,
        command: COMMAND,
        metadata: { shopId },
      });
    },
    recordConversationSync(input) {
      return ingestion.recordConversationSync(input);
    },
  };
}

export async function runCustomerServiceCollection({
  options = parseCollectorOptions([]),
  pool = null,
  ingestion = null,
  coordinator = null,
  connector = null,
  client = null,
  readClient = null,
  encryptedStore = null,
  vault = null,
  shop = null,
} = {}) {
  let activePool = pool;
  let runId = null;
  let summary = {};
  let targetShop = shop;
  let activeIngestion = ingestion;
  try {
    activePool ??= getPool();
    targetShop ??= await resolveSelectedAuthorizedShop(activePool, {
      region: options.region,
      shopId: options.shopId,
    });
    if (!activeIngestion) {
      const activeVault = vault ?? new CoreDpapiCredentialVault();
      const activeStore = encryptedStore
        ?? new CoreEncryptedPayloadStore({
          vault: activeVault,
          table: 'meta.encrypted_payload',
        });
      activeIngestion = new CollectionIngestionService({
        pool: activePool,
        encryptedStore: activeStore,
        defaultRegion: options.region,
      });
    }
    runId = await activeIngestion.beginRun({
      command: COMMAND,
      region: options.region,
      metadata: { shopId: targetShop.shop_id },
    });

    let activeCoordinator = coordinator;
    if (!activeCoordinator) {
      const activeClient = client ?? new TikTokShopClient({
        region: options.region,
      });
      const activeReadClient = readClient
        ?? new RestrictedTikTokReadClient({ client: activeClient });
      const activeConnector = connector
        ?? new TikTokCustomerServiceConnector({ readClient: activeReadClient });
      activeCoordinator = new CustomerServiceSyncCoordinator({
        connector: activeConnector,
        ingestion: boundIngestionFor({
          ingestion: activeIngestion,
          runId,
          region: options.region,
          shopId: targetShop.shop_id,
        }),
      });
    }

    summary = await activeCoordinator.syncShop({
      shopId: targetShop.shop_id,
      shopCipher: targetShop.shop_cipher,
      maxConversations: options.maxConversations,
      maxMessagePages: options.maxMessagePages,
    });
    const status = finalCollectionStatus(summary);
    const result = safeResult({
      status,
      shopId: targetShop.shop_id,
      summary,
    });
    await activeIngestion.finishRun(runId, {
      status,
      metadata: result,
    });
    return result;
  } catch (error) {
    if (runId && activeIngestion) {
      await activeIngestion.finishRun(runId, {
        status: 'failed',
        errorMessage: JSON.stringify(safeFailureEvidence(error)),
        metadata: safeResult({
          status: 'failed',
          shopId: targetShop?.shop_id ?? options.shopId,
          summary,
        }),
      });
    }
    return safeResult({
      status: finalCollectionStatus(summary, true),
      shopId: targetShop?.shop_id ?? options.shopId,
      summary,
    });
  }
}

async function main() {
  const options = parseCollectorOptions(process.argv.slice(2));
  const pool = getPool();
  try {
    const result = await runCustomerServiceCollection({ options, pool });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.status !== 'succeeded') {
      process.stderr.write(`customer_service_collection_${result.status}\n`);
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error) {
    const code = typeof error?.code === 'string'
      ? error.code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
      : 'CUSTOMER_SERVICE_COLLECTION_START_FAILED';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
