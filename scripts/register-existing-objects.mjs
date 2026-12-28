import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import { paths, platformRoot } from '../lib/runtime.mjs';

function walkJsonFiles(root) {
  if (!fs.existsSync(root)) {
    return [];
  }
  const found = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkJsonFiles(target));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      found.push(target);
    }
  }
  return found;
}

function sanitizeQuery(query) {
  const safe = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (/token|sign|secret|password|authorization/i.test(key)) {
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

function parseDate(value, field) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ${field}: ${value}`);
  }
  return parsed;
}

const manifests = walkJsonFiles(paths.manifests)
  .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')))
  .sort((left, right) =>
    String(left.fetchedAtUtc).localeCompare(String(right.fetchedAtUtc)),
  );

const runGroups = new Map();
for (const manifest of manifests) {
  const list = runGroups.get(manifest.runId) ?? [];
  list.push(manifest);
  runGroups.set(manifest.runId, list);
}

let verifiedObjects = 0;
let registeredResponses = 0;
let selectedShopId = null;
const shopsToUpsert = [];

for (const [runId, items] of runGroups) {
  const succeeded = items.every(
    (item) => item.response?.httpStatus === 200 && item.response?.apiCode === 0,
  );
  const startedAt = new Date(
    Math.min(...items.map((item) => Date.parse(item.fetchedAtUtc))),
  );
  const completedAt = new Date(
    Math.max(...items.map((item) => Date.parse(item.fetchedAtUtc))),
  );
  const region = items.find((item) => /^[A-Z]{2}$/.test(item.region ?? ''))?.region;
  const metadata = {
    importedFrom: 'immutable-response-manifests',
    responseCount: items.length,
    sources: [...new Set(items.map((item) => item.source).filter(Boolean))],
  };

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO meta.ingestion_run
         (run_id, region, command, status, started_at, completed_at, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (run_id) DO UPDATE SET
         status = EXCLUDED.status,
         completed_at = EXCLUDED.completed_at,
         metadata = EXCLUDED.metadata`,
      [
        runId,
        region ?? 'SG',
        'bootstrap/manifest-import',
        succeeded ? 'succeeded' : 'failed',
        startedAt,
        completedAt,
        JSON.stringify(metadata),
      ],
    );

    for (const item of items) {
      const absoluteObjectPath = path.resolve(platformRoot, item.objectPath);
      if (!absoluteObjectPath.startsWith(`${platformRoot}${path.sep}`)) {
        throw new Error(`Object path escapes platform root: ${item.objectPath}`);
      }
      const bytes = fs.readFileSync(absoluteObjectPath);
      const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      if (actualSha256 !== item.objectSha256 || bytes.length !== item.byteSize) {
        throw new Error(`Immutable object verification failed: ${item.objectSha256}`);
      }
      verifiedObjects += 1;
      const objectRelPath = path
        .relative(platformRoot, absoluteObjectPath)
        .split(path.sep)
        .join('/');

      await client.query(
        `INSERT INTO meta.source_object
           (sha256, object_rel_path, byte_size, content_type)
         VALUES ($1, $2, $3, 'application/json')
         ON CONFLICT (sha256) DO NOTHING`,
        [item.objectSha256, objectRelPath, item.byteSize],
      );
      const inserted = await client.query(
        `INSERT INTO meta.api_response
           (event_id, object_sha256, run_id, region, shop_id, source_name,
            request_method, endpoint, query_params, request_body, fetched_at,
            duration_ms, attempt, http_status, api_code, api_message, request_id)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11,
            $12, $13, $14, $15, $16, $17)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [
          item.eventId,
          item.objectSha256,
          runId,
          item.region ?? null,
          item.shopId ?? null,
          item.source ?? null,
          item.request?.method ?? 'GET',
          item.request?.endpoint ?? '',
          JSON.stringify(sanitizeQuery(item.request?.query)),
          item.request?.body === null || item.request?.body === undefined
            ? null
            : JSON.stringify(item.request.body),
          parseDate(item.fetchedAtUtc, 'fetchedAtUtc'),
          item.durationMs ?? null,
          item.attempt ?? null,
          item.response?.httpStatus ?? 0,
          item.response?.apiCode ?? null,
          item.response?.apiMessage ?? null,
          item.response?.requestId ?? null,
        ],
      );
      if (inserted.rowCount) {
        registeredResponses += 1;
      }

      if (
        item.response?.httpStatus === 200 &&
        item.response?.apiCode === 0 &&
        item.request?.endpoint === '/authorization/202309/shops'
      ) {
        const payload = JSON.parse(bytes.toString('utf8'));
        for (const shop of payload?.data?.shops ?? []) {
          if (!shop?.id || !shop?.region || !shop?.cipher) {
            continue;
          }
          shopsToUpsert.push({
            shopId: String(shop.id),
            region: String(shop.region).toUpperCase(),
            name: String(shop.name ?? ''),
            sellerType: shop.seller_type ?? null,
            code: shop.code ?? null,
            cipher: shop.cipher,
            selected: String(shop.region).toUpperCase() === 'SG',
            seenAt: parseDate(item.fetchedAtUtc, 'fetchedAtUtc'),
            sourceSha256: item.objectSha256,
          });
        }
      }
    }
  });
}

for (const shop of shopsToUpsert) {
  await getPool().query(
    `INSERT INTO meta.authorized_shop
       (shop_id, region, shop_name, seller_type, shop_code, shop_cipher,
        selected, authorized, first_seen_at, last_seen_at, source_object_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $8, $9)
     ON CONFLICT (shop_id) DO UPDATE SET
       region = EXCLUDED.region,
       shop_name = EXCLUDED.shop_name,
       seller_type = EXCLUDED.seller_type,
       shop_code = EXCLUDED.shop_code,
       shop_cipher = EXCLUDED.shop_cipher,
       selected = EXCLUDED.selected,
       authorized = true,
       last_seen_at = GREATEST(meta.authorized_shop.last_seen_at, EXCLUDED.last_seen_at),
       source_object_sha256 = EXCLUDED.source_object_sha256`,
    [
      shop.shopId,
      shop.region,
      shop.name,
      shop.sellerType,
      shop.code,
      shop.cipher,
      shop.selected,
      shop.seenAt,
      shop.sourceSha256,
    ],
  );
  if (shop.selected) {
    selectedShopId = shop.shopId;
  }
}

const status = await getPool().query(
  `SELECT
     (SELECT count(*)::int FROM meta.source_object) AS source_objects,
     (SELECT count(*)::int FROM meta.api_response) AS api_responses,
     (SELECT count(*)::int FROM meta.authorized_shop WHERE authorized) AS authorized_shops,
     (SELECT count(*)::int FROM meta.authorized_shop WHERE selected) AS selected_shops`,
);

console.log(
  JSON.stringify({
    manifests: manifests.length,
    verifiedObjects,
    registeredResponses,
    selectedShopId,
    totals: status.rows[0],
  }),
);

await closePool();
