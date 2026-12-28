import crypto from 'node:crypto';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';

const runId = crypto.randomUUID();
const client = new TikTokShopClient({
  region: 'SG',
  retries: 1,
  tokenLocation: 'header',
});

const candidates = [
  {
    source: 'authorization.shops',
    endpoint: '/authorization/202309/shops',
    method: 'GET',
    version: undefined,
  },
];

const attempts = [];
for (const candidate of candidates) {
  try {
    const result = await client.request({ ...candidate, runId });
    const data = result.payload.data ?? {};
    const shops = data.shops ?? data.shop_list ?? data.shops_list ?? [];
    attempts.push({
      source: candidate.source,
      version: candidate.version,
      ok: true,
      httpStatus: result.httpStatus,
      requestId: result.payload.request_id ?? null,
      dataKeys: Object.keys(data),
      shopCount: Array.isArray(shops) ? shops.length : null,
      objectSha256: result.storedObject.objectSha256,
    });
    for (const shop of shops) {
      const safe = {
        id: shop.id ?? shop.shop_id ?? null,
        name: shop.name ?? shop.shop_name ?? null,
        region: shop.region ?? shop.shop_region ?? null,
        cipherPresent: Boolean(shop.cipher ?? shop.shop_cipher),
        type: shop.type ?? null,
        code: shop.code ?? null,
      };
      console.log(JSON.stringify({ event: 'shop', ...safe }));
    }
    break;
  } catch (error) {
    attempts.push({
      source: candidate.source,
      version: candidate.version,
      ok: false,
      httpStatus: error.httpStatus ?? null,
      apiCode: error.apiCode ?? null,
      message: String(error.message).slice(0, 500),
      objectSha256: error.storedObject?.objectSha256 ?? null,
    });
  }
}

console.log(JSON.stringify({ event: 'verification', runId, attempts }));
if (!attempts.some((attempt) => attempt.ok)) {
  process.exitCode = 1;
}
