import crypto from 'node:crypto';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const region = 'SG';
const runId = crypto.randomUUID();
const command = 'probe/order-search';
const client = new TikTokShopClient({ region, retries: 1 });
const pool = getPool();
const shopResult = await pool.query(
  `SELECT shop_id, shop_cipher FROM meta.authorized_shop
   WHERE region = $1 AND selected AND authorized LIMIT 1`,
  [region],
);
const shop = shopResult.rows[0];
if (!shop) throw new Error('No selected SG shop');

await startRun({ runId, region, command, metadata: { shopId: shop.shop_id } });
try {
  const result = await client.request({
    endpoint: '/order/202309/orders/search',
    method: 'POST',
    query: {
      shop_cipher: shop.shop_cipher,
      page_size: 1,
      sort_field: 'create_time',
      sort_order: 'DESC',
    },
    body: {},
    runId,
    source: 'probe.order.search',
  });
  await registerResponseManifest(result.storedObject);
  const data = result.payload.data ?? {};
  const orders = data.orders ?? data.order_list ?? [];
  await finishRun({
    runId,
    status: 'succeeded',
    metadata: { orderSampleCount: orders.length, totalCount: data.total_count ?? null },
  });
  console.log(
    JSON.stringify({
      ok: true,
      runId,
      dataKeys: Object.keys(data),
      orderSampleCount: orders.length,
      totalCount: data.total_count ?? null,
      hasNextPage: Boolean(data.next_page_token),
      objectSha256: result.storedObject.objectSha256,
    }),
  );
} catch (error) {
  if (error.storedObject) await registerResponseManifest(error.storedObject);
  await finishRun({
    runId,
    status: 'failed',
    errorMessage: String(error.message).slice(0, 500),
  });
  console.log(
    JSON.stringify({
      ok: false,
      runId,
      httpStatus: error.httpStatus ?? null,
      apiCode: error.apiCode ?? null,
      message: error.message,
      objectSha256: error.storedObject?.objectSha256 ?? null,
    }),
  );
  process.exitCode = 1;
} finally {
  await closePool();
}
