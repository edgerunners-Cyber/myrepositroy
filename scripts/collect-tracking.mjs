import crypto from 'node:crypto';
import { sanitizeAfterSalesPayload } from '../lib/aftersales-transform.mjs';
import {
  finishRun,
  registerResponseManifest,
  startRun,
} from '../lib/manifest-registry.mjs';
import { closePool, getPool, withTransaction } from '../lib/postgres.mjs';
import {
  parseTrackingCollectorOptions,
  TRACKING_TERMINAL_PACKAGE_STATUSES,
} from '../lib/tracking-collection.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import { recordHash, textOrNull } from '../lib/transform.mjs';

const options = parseTrackingCollectorOptions(process.argv.slice(2));
const {
  limit,
  intervalMs,
  concurrency,
  refreshActiveSeconds,
  refreshTerminalSeconds,
  failedRetrySeconds,
} = options;
const region = 'SG';
const shopResult = await getPool().query(
  `SELECT shop_id, shop_cipher
   FROM meta.authorized_shop
   WHERE region = $1 AND selected AND authorized
   LIMIT 1`,
  [region],
);
const shop = shopResult.rows[0];
if (!shop) {
  throw new Error('No selected SG shop');
}

const runId = crypto.randomUUID();
const client = new TikTokShopClient({ region, minimumIntervalMs: intervalMs });
const counts = {
  ordersSelected: 0,
  responses: 0,
  succeeded: 0,
  empty: 0,
  unsupported: 0,
  failed: 0,
  trackingEventsReturned: 0,
  trackingEventsInserted: 0,
  snapshotsInserted: 0,
  qualityIssues: 0,
  selectedByReason: {},
};
let lastObjectSha256 = null;

await startRun({
  runId,
  region,
  command: 'collect/tracking',
  metadata: {
    shopId: shop.shop_id,
    endpoint: '/fulfillment/202309/orders/{order_id}/tracking',
    limit,
    intervalMs,
    concurrency,
    refreshActiveSeconds,
    refreshTerminalSeconds,
    failedRetrySeconds,
  },
});

function eventTime(value) {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    return { milliseconds: null, date: null };
  }
  const date = new Date(milliseconds);
  return {
    milliseconds: Number.isSafeInteger(milliseconds)
      ? milliseconds
      : Math.trunc(milliseconds),
    date: Number.isNaN(date.getTime()) ? null : date,
  };
}

async function upsertState(databaseClient, {
  orderId,
  status,
  successAt = null,
  errorCode = null,
  errorMessage = null,
  responseHash = null,
  packageFingerprint = null,
  objectSha256 = null,
}) {
  await databaseClient.query(
    `INSERT INTO core.order_tracking_collection_state
       (shop_id, order_id, status, attempt_count, last_attempt_at,
        last_success_at, last_error_code, last_error_message,
        last_response_hash, last_package_fingerprint, last_object_sha256,
        run_id, updated_at)
     VALUES
       ($1, $2, $3, 1, now(), $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (shop_id, order_id) DO UPDATE SET
       status = EXCLUDED.status,
       attempt_count =
         core.order_tracking_collection_state.attempt_count + 1,
       last_attempt_at = EXCLUDED.last_attempt_at,
       last_success_at =
         COALESCE(EXCLUDED.last_success_at,
                  core.order_tracking_collection_state.last_success_at),
       last_error_code = EXCLUDED.last_error_code,
       last_error_message = EXCLUDED.last_error_message,
       last_response_hash =
         COALESCE(EXCLUDED.last_response_hash,
                  core.order_tracking_collection_state.last_response_hash),
       last_package_fingerprint =
         COALESCE(EXCLUDED.last_package_fingerprint,
                  core.order_tracking_collection_state.last_package_fingerprint),
       last_object_sha256 =
         COALESCE(EXCLUDED.last_object_sha256,
                  core.order_tracking_collection_state.last_object_sha256),
       run_id = EXCLUDED.run_id,
       updated_at = now()`,
    [
      shop.shop_id,
      orderId,
      status,
      successAt,
      errorCode,
      errorMessage,
      responseHash,
      packageFingerprint,
      objectSha256,
      runId,
    ],
  );
}

async function persistTracking(orderId, result, packageFingerprint) {
  const rawData = result.payload?.data ?? {};
  const rawEvents = Array.isArray(rawData.tracking) ? rawData.tracking : [];
  const cleanEvents = rawEvents.map((event) => {
    const clean = sanitizeAfterSalesPayload(event);
    const parsedTime = eventTime(clean.update_time_millis);
    return {
      clean,
      actionCode: textOrNull(clean.action_code),
      description: textOrNull(clean.description),
      sourceMilliseconds: parsedTime.milliseconds,
      sourceDate: parsedTime.date,
      recordHash: recordHash(clean),
    };
  });
  const semanticPayload = {
    tracking: cleanEvents.map((event) => event.clean),
  };
  const responseHash = recordHash(semanticPayload);
  const fetchedAt = new Date(result.storedObject.fetchedAtUtc);
  const eventTimes = cleanEvents
    .map((event) => event.sourceDate)
    .filter(Boolean)
    .sort((left, right) => left.getTime() - right.getTime());
  const firstEventAt = eventTimes[0] ?? null;
  const lastEventAt = eventTimes.at(-1) ?? null;

  await withTransaction(async (databaseClient) => {
    const parent = await databaseClient.query(
      `INSERT INTO core.order_tracking_snapshot
         (shop_id, order_id, response_hash, source_object_sha256, run_id,
          fetched_at, tracking_count, first_event_at, last_event_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT (shop_id, order_id, response_hash) DO NOTHING
       RETURNING response_hash`,
      [
        shop.shop_id,
        orderId,
        responseHash,
        result.storedObject.objectSha256,
        runId,
        fetchedAt,
        cleanEvents.length,
        firstEventAt,
        lastEventAt,
        JSON.stringify(semanticPayload),
      ],
    );
    counts.snapshotsInserted += parent.rowCount;

    for (let eventIndex = 0; eventIndex < cleanEvents.length; eventIndex += 1) {
      const event = cleanEvents[eventIndex];
      const inserted = await databaseClient.query(
        `INSERT INTO core.order_tracking_event_snapshot
           (shop_id, order_id, tracking_response_hash, event_index,
            event_record_hash, source_object_sha256, run_id, fetched_at,
            action_code, description, source_event_time_millis,
            source_event_at, payload)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
         ON CONFLICT
           (shop_id, order_id, tracking_response_hash, event_index)
         DO NOTHING
         RETURNING event_index`,
        [
          shop.shop_id,
          orderId,
          responseHash,
          eventIndex,
          event.recordHash,
          result.storedObject.objectSha256,
          runId,
          fetchedAt,
          event.actionCode,
          event.description,
          event.sourceMilliseconds,
          event.sourceDate,
          JSON.stringify(event.clean),
        ],
      );
      counts.trackingEventsInserted += inserted.rowCount;
    }

    await upsertState(databaseClient, {
      orderId,
      status: cleanEvents.length === 0 ? 'empty' : 'succeeded',
      successAt: fetchedAt,
      responseHash,
      packageFingerprint,
      objectSha256: result.storedObject.objectSha256,
    });
  });
}

try {
  const terminalStatuses = TRACKING_TERMINAL_PACKAGE_STATUSES;
  const candidateSql = `
    WITH latest_packages AS (
      SELECT DISTINCT ON (shop_id, package_id)
             shop_id, package_id, record_hash, order_ids, status, fetched_at
      FROM core.fulfillment_package_snapshot
      WHERE shop_id = $1
      ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC
    ),
    package_orders AS (
      SELECT DISTINCT
             p.shop_id, o.order_id, p.package_id, p.record_hash,
             p.status, p.fetched_at
      FROM latest_packages p
      CROSS JOIN LATERAL unnest(p.order_ids) AS o(order_id)
    ),
    package_rollup AS (
      SELECT shop_id,
             order_id,
             max(fetched_at) AS package_observed_at,
             md5(
               jsonb_agg(
                 jsonb_build_array(package_id, record_hash)
                 ORDER BY package_id, record_hash
               )::text
             ) AS package_fingerprint,
             bool_or(
               status IS NULL OR status <> ALL($2::text[])
             ) AS has_active_package
      FROM package_orders
      GROUP BY shop_id, order_id
    ),
    order_reference AS (
      SELECT shop_id, order_id, max(source_created_at) AS source_created_at
      FROM core.order_snapshot
      WHERE shop_id = $1
      GROUP BY shop_id, order_id
    ),
    candidates AS (
      SELECT po.order_id,
             o.source_created_at,
             s.status AS collection_status,
             s.last_success_at,
             po.package_fingerprint,
             CASE
               WHEN s.order_id IS NULL THEN 'uncollected'
               WHEN s.status = 'failed' THEN 'failed_retry'
               WHEN s.status IN ('succeeded', 'empty')
                    AND s.last_package_fingerprint
                        IS DISTINCT FROM po.package_fingerprint
                 THEN 'package_changed'
               WHEN s.status IN ('succeeded', 'empty')
                    AND po.has_active_package
                 THEN 'active_refresh'
               WHEN s.status IN ('succeeded', 'empty')
                 THEN 'terminal_refresh'
               ELSE 'unsupported_package_changed'
             END AS due_reason,
             CASE
               WHEN s.order_id IS NULL THEN 0
               WHEN s.status = 'failed' THEN 1
               WHEN s.status IN ('succeeded', 'empty')
                    AND s.last_package_fingerprint
                        IS DISTINCT FROM po.package_fingerprint
                 THEN 2
               WHEN s.status IN ('succeeded', 'empty')
                    AND po.has_active_package
                 THEN 3
               WHEN s.status IN ('succeeded', 'empty') THEN 4
               ELSE 5
             END AS priority
      FROM package_rollup po
      JOIN order_reference o
        ON o.shop_id = po.shop_id AND o.order_id = po.order_id
      LEFT JOIN core.order_tracking_collection_state s
        ON s.shop_id = po.shop_id AND s.order_id = po.order_id
      WHERE s.order_id IS NULL
         OR (
           s.status = 'failed'
           AND s.last_attempt_at <= now()
               - ($3::double precision * interval '1 second')
         )
         OR (
           s.status IN ('succeeded', 'empty')
           AND (
             s.last_success_at IS NULL
             OR s.last_package_fingerprint
                IS DISTINCT FROM po.package_fingerprint
             OR (
               po.has_active_package
               AND s.last_success_at <= now()
                   - ($4::double precision * interval '1 second')
             )
             OR (
               NOT po.has_active_package
               AND s.last_success_at <= now()
                   - ($5::double precision * interval '1 second')
             )
           )
         )
         OR (
           s.status = 'unsupported'
           AND s.last_package_fingerprint
               IS DISTINCT FROM po.package_fingerprint
         )
    )
    SELECT order_id, source_created_at, package_fingerprint,
           due_reason, priority
    FROM candidates
    ORDER BY priority, source_created_at DESC NULLS LAST, order_id
  `;
  const parameters = [
    shop.shop_id,
    terminalStatuses,
    failedRetrySeconds,
    refreshActiveSeconds,
    refreshTerminalSeconds,
  ];
  let orderSql = candidateSql;
  if (limit !== null) {
    orderSql += ' LIMIT $6';
    parameters.push(limit);
  }
  const [selected, dueResult] = await Promise.all([
    getPool().query(orderSql, parameters),
    getPool().query(
      `SELECT count(*)::int AS due
       FROM (${candidateSql}) due_candidates`,
      parameters.slice(0, 5),
    ),
  ]);
  const orders = selected.rows;
  counts.ordersSelected = orders.length;
  counts.refreshDue = dueResult.rows[0].due;
  for (const order of orders) {
    counts.selectedByReason[order.due_reason] =
      (counts.selectedByReason[order.due_reason] ?? 0) + 1;
  }

  let completed = 0;
  let nextIndex = 0;
  async function processOrder(order) {
    const { order_id: orderId, package_fingerprint: packageFingerprint } =
      order;
    try {
      const result = await client.request({
        endpoint:
          `/fulfillment/202309/orders/${encodeURIComponent(orderId)}/tracking`,
        method: 'GET',
        query: { shop_cipher: shop.shop_cipher },
        runId,
        source: 'order.tracking.202309',
      });
      counts.responses += 1;
      lastObjectSha256 = result.storedObject.objectSha256;
      await registerResponseManifest(result.storedObject);
      const rawEvents = result.payload?.data?.tracking;
      const returnedCount = Array.isArray(rawEvents) ? rawEvents.length : 0;
      counts.trackingEventsReturned += returnedCount;
      await persistTracking(orderId, result, packageFingerprint);
      if (returnedCount === 0) {
        counts.empty += 1;
      } else {
        counts.succeeded += 1;
      }
    } catch (error) {
      if (error.storedObject) {
        await registerResponseManifest(error.storedObject);
        lastObjectSha256 = error.storedObject.objectSha256;
      }
      const unsupported = Number(error.apiCode) === 11007009;
      const status = unsupported ? 'unsupported' : 'failed';
      counts[status] += 1;
      if (!unsupported) {
        counts.qualityIssues += 1;
      }
      await withTransaction(async (databaseClient) => {
        await upsertState(databaseClient, {
          orderId,
          status,
          errorCode:
            error.apiCode !== null &&
            error.apiCode !== undefined &&
            Number.isFinite(Number(error.apiCode))
              ? Number(error.apiCode)
              : null,
          errorMessage: String(error?.message || error).slice(0, 500),
          packageFingerprint,
          objectSha256: error.storedObject?.objectSha256 ?? null,
        });
      });
    }

    completed += 1;
    if (completed % 100 === 0 || completed === orders.length) {
      console.log(JSON.stringify({
        progress: completed,
        total: orders.length,
        concurrency,
        counts,
      }));
    }
  }
  async function worker() {
    while (nextIndex < orders.length) {
      const order = orders[nextIndex];
      nextIndex += 1;
      await processOrder(order);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, orders.length) }, () => worker()),
  );

  const remainingResult = await getPool().query(
    `WITH latest_packages AS (
       SELECT DISTINCT ON (shop_id, package_id) shop_id, order_ids
       FROM core.fulfillment_package_snapshot
       WHERE shop_id = $1
       ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC
     ),
     package_orders AS (
       SELECT DISTINCT p.shop_id, o.order_id
       FROM latest_packages p
       CROSS JOIN LATERAL unnest(p.order_ids) AS o(order_id)
    )
     SELECT
       count(*) FILTER (WHERE s.order_id IS NULL)::int
         AS remaining_uncollected,
       count(*) FILTER (
         WHERE s.status = 'failed' AND s.last_success_at IS NULL
       )::int AS failed_without_success
     FROM package_orders po
     LEFT JOIN core.order_tracking_collection_state s
       ON s.shop_id = po.shop_id AND s.order_id = po.order_id
    `,
    [shop.shop_id],
  );
  const remainingUncollected =
    remainingResult.rows[0].remaining_uncollected;
  const failedWithoutSuccess =
    remainingResult.rows[0].failed_without_success;
  counts.remainingUncollected = remainingUncollected;
  counts.failedWithoutSuccess = failedWithoutSuccess;
  counts.remainingEligible = remainingUncollected;
  const cursor = {
    complete:
      remainingUncollected === 0 && failedWithoutSuccess === 0,
    selected: counts.ordersSelected,
    refreshDue: counts.refreshDue,
    selectedByReason: counts.selectedByReason,
    processed:
      counts.succeeded + counts.empty + counts.unsupported + counts.failed,
    succeeded: counts.succeeded,
    empty: counts.empty,
    unsupported: counts.unsupported,
    failed: counts.failed,
    remainingUncollected,
    failedWithoutSuccess,
    refreshPolicy: {
      activeSeconds: refreshActiveSeconds,
      terminalSeconds: refreshTerminalSeconds,
      failedRetrySeconds,
    },
  };
  await withTransaction(async (databaseClient) => {
    await databaseClient.query(
      `INSERT INTO meta.collection_cursor
         (endpoint_key, shop_id, scope_key, cursor, watermark,
          last_success_at, last_response_sha256, consecutive_failures)
       VALUES
         ('order.tracking.202309', $1, 'package-orders', $2::jsonb,
          now(), now(), $3, $4)
       ON CONFLICT (endpoint_key, shop_id, scope_key) DO UPDATE SET
         cursor = EXCLUDED.cursor,
         watermark = EXCLUDED.watermark,
         last_success_at = EXCLUDED.last_success_at,
         last_response_sha256 = COALESCE(
           EXCLUDED.last_response_sha256,
           meta.collection_cursor.last_response_sha256
         ),
         consecutive_failures = EXCLUDED.consecutive_failures,
         updated_at = now()`,
      [
        shop.shop_id,
        JSON.stringify(cursor),
        lastObjectSha256,
        counts.failed,
      ],
    );
  });
  const ok = counts.failed === 0 && counts.qualityIssues === 0;
  counts.clientRetries = client.stats.retries;
  counts.rateLimitRetries = client.stats.rateLimitRetries;
  counts.effectiveIntervalMs = client.minimumIntervalMs;
  await finishRun({
    runId,
    status: ok ? 'succeeded' : 'partial',
    errorMessage: ok ? null : 'Tracking collection had failed orders',
    metadata: { counts, lastObjectSha256 },
  });
  console.log(JSON.stringify({
    ok,
    runId,
    shopId: shop.shop_id,
    counts,
  }));
  if (!ok) {
    process.exitCode = 1;
  }
} catch (error) {
  await finishRun({
    runId,
    status: counts.responses > 0 ? 'partial' : 'failed',
    errorMessage: String(error?.message || error).slice(0, 500),
    metadata: { counts, lastObjectSha256 },
  });
  throw error;
} finally {
  await closePool();
}
