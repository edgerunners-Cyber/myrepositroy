import crypto from 'node:crypto';

export const WMS_RECONCILIATION_CODES = Object.freeze({
  unmappedTikTokSku: 'unmapped_tiktok_sku',
  unmappedWmsSku: 'unmapped_wms_sku',
  sourceStale: 'source_stale',
  quantityMismatch: 'quantity_mismatch',
  warehouseScopeMismatch: 'warehouse_scope_mismatch',
  nullValue: 'null_value',
  orphanRecord: 'orphan_record',
  fieldMissing: 'field_missing',
  childRecordMissing: 'child_record_missing',
  approvedLinkMissing: 'approved_link_missing',
  approvedLinkTargetMissing: 'approved_link_target_missing',
});

export const WMS_FULFILLMENT_RECONCILIATION_KINDS = Object.freeze([
  'outbound_order',
  'shipment',
  'return',
  'inbound',
]);

const INVENTORY_FRESHNESS_TASKS = Object.freeze({
  tiktok: 'tiktok-shop-sg.shop.products.read',
  boostware: 'boostware-sg.wms.maintenance.read',
  miaoshou_erp: 'miaoshou-erp-sg.miaoshou.warehouse_core.read',
});

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function scaled4(value, { integerOnly = false } = {}) {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  const match = integerOnly
    ? /^-?[0-9]+$/.exec(text)
    : /^(-?)([0-9]+)(?:\.([0-9]{1,4}))?$/.exec(text);
  if (!match) {
    return null;
  }
  if (integerOnly) {
    return BigInt(text) * 10000n;
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const fraction = (match[3] ?? '').padEnd(4, '0');
  return sign * (BigInt(match[2]) * 10000n + BigInt(fraction || '0'));
}

function scaledText(value) {
  if (value === null) {
    return null;
  }
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / 10000n;
  const fraction = String(absolute % 10000n).padStart(4, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

function isStale(value, nowMs, maxAgeMs) {
  const fetchedAt = value instanceof Date ? value.getTime() : Date.parse(value);
  return !Number.isFinite(fetchedAt) || nowMs - fetchedAt > maxAgeMs;
}

function positiveInteger(value) {
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) && normalized > 0
    ? normalized
    : null;
}

function isoTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function normalizeFreshnessMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const taskId = typeof value.taskId === 'string'
    ? value.taskId
    : (typeof value.task_id === 'string' ? value.task_id : null);
  const lastSuccessAt = isoTimestamp(
    value.lastSuccessAt ?? value.last_success_at ?? null,
  );
  const maximumAgeMinutes = positiveInteger(
    value.maximumAgeMinutes ?? value.maximum_age_minutes,
  );
  const intervalMinutes = positiveInteger(
    value.intervalMinutes ?? value.interval_minutes,
  );
  if (
    taskId === null
    && lastSuccessAt === null
    && maximumAgeMinutes === null
    && intervalMinutes === null
  ) {
    return null;
  }
  return {
    taskId,
    lastSuccessAt,
    maximumAgeMinutes,
    intervalMinutes,
  };
}

function resolveFreshnessPolicy({
  source,
  metadata,
  fallbackMaxAgeMinutes,
  overrideMaxAgeMinutes = null,
}) {
  const normalized = normalizeFreshnessMetadata(metadata);
  const override = positiveInteger(overrideMaxAgeMinutes);
  const effectiveMaxAgeMinutes = override
    ?? normalized?.maximumAgeMinutes
    ?? fallbackMaxAgeMinutes;
  return {
    source,
    task_id: normalized?.taskId ?? null,
    last_success_at: normalized?.lastSuccessAt ?? null,
    catalog_max_age_minutes: normalized?.maximumAgeMinutes ?? null,
    max_age_minutes: effectiveMaxAgeMinutes,
    interval_minutes: normalized?.intervalMinutes ?? null,
    basis: normalized?.lastSuccessAt
      ? 'schedule_success_watermark'
      : 'record_fetched_at',
    override_max_age: override !== null,
  };
}

function sourceFreshnessSummary(policy, nowMs) {
  const maxAgeMs = policy.max_age_minutes * 60 * 1000;
  return {
    source: policy.source,
    task_id: policy.task_id,
    last_success_at: policy.last_success_at,
    max_age_minutes: policy.max_age_minutes,
    catalog_max_age_minutes: policy.catalog_max_age_minutes,
    interval_minutes: policy.interval_minutes,
    basis: policy.basis,
    override_max_age: policy.override_max_age,
    watermark: policy.last_success_at,
    stale: policy.last_success_at === null
      ? null
      : isStale(policy.last_success_at, nowMs, maxAgeMs),
  };
}

function recordFreshness(policy, fetchedAt, nowMs) {
  const watermark = policy.basis === 'schedule_success_watermark'
    ? policy.last_success_at
    : isoTimestamp(fetchedAt);
  return {
    source: policy.source,
    task_id: policy.task_id,
    last_success_at: policy.last_success_at,
    fetched_at: isoTimestamp(fetchedAt),
    watermark,
    max_age_minutes: policy.max_age_minutes,
    catalog_max_age_minutes: policy.catalog_max_age_minutes,
    interval_minutes: policy.interval_minutes,
    basis: policy.basis,
    override_max_age: policy.override_max_age,
    stale: isStale(
      watermark,
      nowMs,
      policy.max_age_minutes * 60 * 1000,
    ),
  };
}

function wmsKey(productId, sku) {
  return `${productId ?? ''}\u0000${sku ?? ''}`;
}

function tiktokKey(productId, skuId) {
  return `${productId}\u0000${skuId}`;
}

function result(input) {
  return {
    result_code: input.code,
    severity: input.severity ?? 'warning',
    record_type: input.recordType,
    record_key: input.recordKey,
    expected_facts: input.expectedFacts ?? null,
    observed_facts: input.observedFacts ?? null,
    details: input.details ?? {},
  };
}

async function insertResults(client, runId, rows) {
  const chunkSize = 200;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const values = [];
    const parameters = [];
    chunk.forEach((row, index) => {
      const base = index * 7;
      values.push(
        `($1, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, ` +
          `$${base + 6}::jsonb, $${base + 7}::jsonb, $${base + 8}::jsonb)`,
      );
      parameters.push(
        row.record_type,
        row.record_key,
        row.result_code,
        row.severity,
        row.expected_facts === null
          ? null
          : JSON.stringify(row.expected_facts),
        row.observed_facts === null
          ? null
          : JSON.stringify(row.observed_facts),
        JSON.stringify(row.details),
      );
    });
    await client.query(
      `INSERT INTO wms.reconciliation_result (
         reconciliation_run_id, record_type, record_key, result_code,
         severity, expected_facts, observed_facts, details
       ) VALUES ${values.join(', ')}`,
      [runId, ...parameters],
    );
  }
}

async function fetchInventorySources(
  client,
  { shopId, sourceAccountId, now, providerCode },
) {
  const wmsFreshnessTaskId =
    INVENTORY_FRESHNESS_TASKS[providerCode] ?? null;
  const freshnessTaskIds = [
    INVENTORY_FRESHNESS_TASKS.tiktok,
    wmsFreshnessTaskId,
  ].filter(Boolean);
  const [
    tiktok,
    items,
    balances,
    mappings,
    authorities,
    freshnessRows,
  ] = await Promise.all([
    client.query(
      `SELECT DISTINCT ON (shop_id, product_id, sku_id)
              shop_id, product_id, sku_id, seller_sku,
              inventory_quantity::text, record_hash, fetched_at
         FROM core.product_sku_snapshot
        WHERE shop_id = $1
        ORDER BY shop_id, product_id, sku_id, fetched_at DESC`,
      [shopId],
    ),
    client.query(
      `SELECT DISTINCT ON (source_account_id, external_product_id, external_sku)
              observation_id, external_product_id, external_sku,
              item_id, record_hash, fetched_at
         FROM wms.item_source_record
        WHERE source_account_id = $1
        ORDER BY source_account_id, external_product_id, external_sku,
                 fetched_at DESC, observation_id DESC`,
      [sourceAccountId],
    ),
    client.query(
      `SELECT b.observation_id, b.external_warehouse_id,
              b.external_product_id,
              COALESCE(alias.external_sku, b.external_sku) AS external_sku,
              b.available_quantity::text, b.on_hand_quantity::text,
              b.record_hash, b.fetched_at
         FROM wms.inventory_balance_current_v1 b
         LEFT JOIN LATERAL (
           SELECT i.external_sku
             FROM wms.item_current_v1 i
             JOIN wms.item_identifier ident
               ON ident.item_source_observation_id = i.observation_id
            WHERE i.source_account_id = $1
              AND i.external_product_id = b.external_product_id
              AND ident.identifier_type = 'merchant_code'
              AND ident.identifier_value = b.external_sku
            ORDER BY i.fetched_at DESC, i.observation_id DESC
            LIMIT 1
         ) alias ON true
        WHERE b.source_account_id = $1
        ORDER BY b.external_warehouse_id, b.external_product_id,
                 COALESCE(alias.external_sku, b.external_sku), b.observation_id`,
      [sourceAccountId],
    ),
    client.query(
      `SELECT mapping_id, tiktok_product_id, tiktok_sku_id,
              external_product_id, external_sku, item_id, evidence,
              reviewed_by, reviewed_at
         FROM wms.channel_catalog_mapping
        WHERE shop_id = $1
          AND source_account_id = $2
          AND provider_code = $4
          AND status = 'approved'
          AND mapping_role = 'primary'
          AND (reviewed_at IS NULL OR reviewed_at <= $3)
        ORDER BY mapping_id`,
      [shopId, sourceAccountId, now, providerCode],
    ),
    client.query(
      `SELECT a.authority_id, a.inventory_segment,
              COALESCE(a.external_warehouse_id, wm.external_warehouse_id)
                AS external_warehouse_id
         FROM wms.inventory_authority a
         LEFT JOIN wms.warehouse_mapping wm
           ON wm.physical_warehouse_id = a.physical_warehouse_id
          AND wm.provider_code = a.provider_code
          AND wm.source_account_id = a.source_account_id
          AND wm.approval_status = 'approved'
          AND wm.valid_from <= $3
          AND (wm.valid_to IS NULL OR wm.valid_to > $3)
        WHERE a.shop_id = $1
          AND a.source_account_id = $2
          AND a.provider_code = $4
          AND a.status = 'approved'
          AND a.valid_from <= $3
          AND (a.valid_to IS NULL OR a.valid_to > $3)
        ORDER BY a.authority_id`,
      [shopId, sourceAccountId, now, providerCode],
    ),
    client.query(
      `SELECT schedule.task_id, schedule.last_success_at,
              schedule.interval_minutes,
              (task->'schedule'->>'maximumAgeMinutes')::int
                AS maximum_age_minutes
         FROM scheduling_platform.task_schedule schedule
         JOIN scheduling_platform.task_catalog_release release
           ON release.catalog_version = schedule.catalog_version
          AND release.active = true
         CROSS JOIN LATERAL jsonb_array_elements(release.catalog->'tasks') task
        WHERE task->>'taskId' = schedule.task_id
          AND schedule.task_id = ANY($1::text[])`,
      [freshnessTaskIds],
    ),
  ]);
  const freshnessByTask = new Map(
    freshnessRows.rows.map((row) => [row.task_id, {
      taskId: row.task_id,
      lastSuccessAt: row.last_success_at,
      maximumAgeMinutes: row.maximum_age_minutes,
      intervalMinutes: row.interval_minutes,
    }]),
  );
  return {
    tiktok: tiktok.rows,
    items: items.rows,
    balances: balances.rows,
    mappings: mappings.rows,
    authorities: authorities.rows,
    sourceFreshness: {
      tiktok: freshnessByTask.get(INVENTORY_FRESHNESS_TASKS.tiktok) ?? null,
      wms: wmsFreshnessTaskId
        ? (freshnessByTask.get(wmsFreshnessTaskId) ?? null)
        : null,
    },
  };
}

async function fetchFulfillmentSources(
  client,
  { kind, shopId, sourceAccountId, now },
) {
  const links = client.query(
    `SELECT link_id, left_domain, left_record_type, left_record_key,
            right_domain, right_record_type, right_record_key,
            status, reviewed_by, reviewed_at, valid_from, valid_to
       FROM wms.external_record_link
      WHERE shop_id = $1
        AND status = 'approved'
        AND valid_from <= $2
        AND (valid_to IS NULL OR valid_to > $2)
      ORDER BY link_id`,
    [shopId, now],
  );

  if (kind === 'outbound_order') {
    const [headers, lines, packages, tiktokOrders, approvedLinks] =
      await Promise.all([
        client.query(
          `SELECT external_order_id, order_number, fetched_at
             FROM wms.outbound_order_current_v1
            WHERE source_account_id = $1
            ORDER BY external_order_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_order_id, external_line_id,
                  ordered_quantity::text, allocated_quantity::text,
                  shipped_quantity::text, cancelled_quantity::text,
                  fetched_at
             FROM wms.outbound_line_current_v1
            WHERE source_account_id = $1
            ORDER BY external_order_id, external_line_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_package_id, external_order_id, fetched_at
             FROM wms.shipment_package_current_v1
            WHERE source_account_id = $1
            ORDER BY external_package_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT DISTINCT ON (shop_id, order_id)
                  order_id
             FROM core.order_snapshot
            WHERE shop_id = $1
            ORDER BY shop_id, order_id, fetched_at DESC,
                     created_at DESC, record_hash DESC`,
          [shopId],
        ),
        links,
      ]);
    return {
      headers: headers.rows,
      lines: lines.rows,
      packages: packages.rows,
      tiktokOrders: tiktokOrders.rows,
      links: approvedLinks.rows,
    };
  }

  if (kind === 'shipment') {
    const [headers, lines, orders, trackingEvents, tiktokPackages, approvedLinks] =
      await Promise.all([
        client.query(
          `SELECT external_package_id, external_order_id,
                  external_warehouse_id, fetched_at
             FROM wms.shipment_package_current_v1
            WHERE source_account_id = $1
            ORDER BY external_package_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_package_id, package_line_key,
                  external_order_id, external_order_line_id,
                  quantity::text, fetched_at
             FROM wms.shipment_package_line_current_v1
            WHERE source_account_id = $1
            ORDER BY external_package_id, package_line_key`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_order_id, fetched_at
             FROM wms.outbound_order_current_v1
            WHERE source_account_id = $1`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_package_id, event_key, fetched_at
             FROM wms.tracking_event_current_v1
            WHERE source_account_id = $1`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT DISTINCT ON (shop_id, package_id)
                  package_id
             FROM core.fulfillment_package_snapshot
            WHERE shop_id = $1
            ORDER BY shop_id, package_id, fetched_at DESC, created_at DESC`,
          [shopId],
        ),
        links,
      ]);
    return {
      headers: headers.rows,
      lines: lines.rows,
      orders: orders.rows,
      trackingEvents: trackingEvents.rows,
      tiktokPackages: tiktokPackages.rows,
      links: approvedLinks.rows,
    };
  }

  if (kind === 'return') {
    const [headers, lines, receiptLines, tiktokReturns, approvedLinks] =
      await Promise.all([
        client.query(
          `SELECT external_return_id, external_original_order_id,
                  external_warehouse_id, fetched_at
             FROM wms.return_order_current_v1
            WHERE source_account_id = $1
            ORDER BY external_return_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_return_id, external_return_line_id,
                  requested_quantity::text, received_quantity::text,
                  accepted_quantity::text, rejected_quantity::text,
                  quarantined_quantity::text, fetched_at
             FROM wms.return_line_current_v1
            WHERE source_account_id = $1
            ORDER BY external_return_id, external_return_line_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT external_grr_id, external_receipt_line_id,
                  external_return_id, external_return_line_id,
                  received_quantity::text, accepted_quantity::text,
                  rejected_quantity::text, quarantined_quantity::text,
                  fetched_at
             FROM wms.return_receipt_line_current_v1
            WHERE source_account_id = $1
            ORDER BY external_grr_id, external_receipt_line_id`,
          [sourceAccountId],
        ),
        client.query(
          `SELECT DISTINCT ON (shop_id, return_id)
                  return_id
             FROM core.return_snapshot
            WHERE shop_id = $1
            ORDER BY shop_id, return_id, fetched_at DESC,
                     created_at DESC, record_hash DESC`,
          [shopId],
        ),
        links,
      ]);
    return {
      headers: headers.rows,
      lines: lines.rows,
      receiptLines: receiptLines.rows,
      tiktokReturns: tiktokReturns.rows,
      links: approvedLinks.rows,
    };
  }

  if (kind === 'inbound') {
    const [headers, lines, receiptLines] = await Promise.all([
      client.query(
        `SELECT external_asn_id, fetched_at
           FROM wms.inbound_order_current_v1
          WHERE source_account_id = $1
          ORDER BY external_asn_id`,
        [sourceAccountId],
      ),
      client.query(
        `SELECT external_asn_id, external_line_id,
                expected_quantity::text, received_quantity::text,
                accepted_quantity::text, rejected_quantity::text,
                quarantined_quantity::text, fetched_at
           FROM wms.inbound_line_current_v1
          WHERE source_account_id = $1
          ORDER BY external_asn_id, external_line_id`,
        [sourceAccountId],
      ),
      client.query(
        `SELECT external_grn_id, external_receipt_line_id,
                external_asn_id, external_asn_line_id,
                received_quantity::text, accepted_quantity::text,
                rejected_quantity::text, quarantined_quantity::text,
                fetched_at
           FROM wms.receipt_line_current_v1
          WHERE source_account_id = $1
          ORDER BY external_grn_id, external_receipt_line_id`,
        [sourceAccountId],
      ),
    ]);
    return {
      headers: headers.rows,
      lines: lines.rows,
      receiptLines: receiptLines.rows,
    };
  }

  throw new Error(`Unsupported reconciliation kind: ${kind}`);
}

function compareInventory({
  tiktok,
  items,
  balances,
  mappings,
  authorities,
  sourceFreshness = null,
  now,
  maxAgeMinutes,
  freshnessOverrideMinutes = null,
}) {
  const nowMs = now.getTime();
  const tiktokPolicy = resolveFreshnessPolicy({
    source: 'tiktok',
    metadata: sourceFreshness?.tiktok ?? null,
    fallbackMaxAgeMinutes: maxAgeMinutes,
    overrideMaxAgeMinutes: freshnessOverrideMinutes,
  });
  const wmsPolicy = resolveFreshnessPolicy({
    source: 'wms',
    metadata: sourceFreshness?.wms ?? null,
    fallbackMaxAgeMinutes: maxAgeMinutes,
    overrideMaxAgeMinutes: freshnessOverrideMinutes,
  });
  const freshnessSummary = {
    tiktok: sourceFreshnessSummary(tiktokPolicy, nowMs),
    wms: sourceFreshnessSummary(wmsPolicy, nowMs),
  };
  const results = [];
  const tiktokByKey = new Map(
    tiktok.map((row) => [tiktokKey(row.product_id, row.sku_id), row]),
  );
  const mappedTikTok = new Set();
  const mappedWms = new Set();
  const itemsByKey = new Map(
    items.map((row) => [
      wmsKey(row.external_product_id, row.external_sku),
      row,
    ]),
  );
  const balancesByKey = new Map();
  for (const balance of balances) {
    const key = wmsKey(balance.external_product_id, balance.external_sku);
    const rows = balancesByKey.get(key) ?? [];
    rows.push(balance);
    balancesByKey.set(key, rows);
  }
  const allowedWarehouses = new Set(
    authorities
      .map((row) => row.external_warehouse_id)
      .filter((value) => typeof value === 'string' && value.trim()),
  );

  for (const mapping of mappings) {
    const tk = tiktokKey(
      mapping.tiktok_product_id,
      mapping.tiktok_sku_id,
    );
    const wk = wmsKey(mapping.external_product_id, mapping.external_sku);
    mappedTikTok.add(tk);
    mappedWms.add(wk);
    const tkRow = tiktokByKey.get(tk);
    const item = itemsByKey.get(wk);
    const scopeBalances = (balancesByKey.get(wk) ?? []).filter((row) =>
      allowedWarehouses.has(row.external_warehouse_id),
    );
    const recordKey = `${mapping.tiktok_product_id}:${mapping.tiktok_sku_id}<->` +
      `${mapping.external_product_id}:${mapping.external_sku}`;
    const trace = {
      mapping_id: String(mapping.mapping_id),
      mapping_evidence: mapping.evidence,
      mapping_reviewed_by: mapping.reviewed_by,
      mapping_reviewed_at: mapping.reviewed_at,
      tiktok: tkRow
        ? {
            observation: `${tkRow.product_id}:${tkRow.sku_id}`,
            record_hash: tkRow.record_hash,
            fetched_at: tkRow.fetched_at,
          }
        : null,
      wms_item: item
        ? {
            observation_id: String(item.observation_id),
            record_hash: item.record_hash,
            fetched_at: item.fetched_at,
          }
        : null,
      wms_inventory: scopeBalances.map((row) => ({
        observation_id: String(row.observation_id),
        warehouse_id: row.external_warehouse_id,
        record_hash: row.record_hash,
        fetched_at: row.fetched_at,
      })),
    };

    if (!tkRow) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.nullValue,
          recordType: 'inventory_mapping',
          recordKey,
          details: { reason: 'tiktok_current_sku_missing', ...trace },
        }),
      );
      continue;
    }
    if (!item) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.nullValue,
          recordType: 'inventory_mapping',
          recordKey,
          details: { reason: 'wms_current_item_missing', ...trace },
        }),
      );
      continue;
    }

    let canMatch = true;
    const tiktokFreshness = recordFreshness(
      tiktokPolicy,
      tkRow.fetched_at,
      nowMs,
    );
    if (tiktokFreshness.stale) {
      canMatch = false;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.sourceStale,
          recordType: 'tiktok_sku',
          recordKey,
          observedFacts: {
            source: 'tiktok',
            fetched_at: tiktokFreshness.fetched_at,
            last_success_at: tiktokFreshness.last_success_at,
            task_id: tiktokFreshness.task_id,
            watermark: tiktokFreshness.watermark,
          },
          details: {
            max_age_minutes: tiktokFreshness.max_age_minutes,
            freshness: tiktokFreshness,
            ...trace,
          },
        }),
      );
    }
    const wmsItemFreshness = recordFreshness(
      wmsPolicy,
      item.fetched_at,
      nowMs,
    );
    if (wmsItemFreshness.stale) {
      canMatch = false;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.sourceStale,
          recordType: 'wms_item',
          recordKey,
          expectedFacts: {
            source: 'wms',
            fetched_at: wmsItemFreshness.fetched_at,
            last_success_at: wmsItemFreshness.last_success_at,
            task_id: wmsItemFreshness.task_id,
            watermark: wmsItemFreshness.watermark,
          },
          details: {
            max_age_minutes: wmsItemFreshness.max_age_minutes,
            freshness: wmsItemFreshness,
            ...trace,
          },
        }),
      );
    }
    const staleBalances = scopeBalances
      .map((row) => ({
        row,
        freshness: recordFreshness(wmsPolicy, row.fetched_at, nowMs),
      }))
      .filter((itemFreshness) => itemFreshness.freshness.stale);
    if (staleBalances.length > 0) {
      canMatch = false;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.sourceStale,
          recordType: 'wms_inventory',
          recordKey,
          expectedFacts: {
            source: 'wms',
            stale_observation_ids: staleBalances.map((row) =>
              String(row.row.observation_id)),
            last_success_at: wmsPolicy.last_success_at,
            task_id: wmsPolicy.task_id,
          },
          details: {
            max_age_minutes: wmsPolicy.max_age_minutes,
            freshness: staleBalances.map((entry) => ({
              observation_id: String(entry.row.observation_id),
              ...entry.freshness,
            })),
            ...trace,
          },
        }),
      );
    }
    if (allowedWarehouses.size === 0 || scopeBalances.length === 0) {
      canMatch = false;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.warehouseScopeMismatch,
          severity: 'error',
          recordType: 'inventory_mapping',
          recordKey,
          expectedFacts: {
            approved_warehouses: [...allowedWarehouses].sort(),
          },
          observedFacts: {
            observed_warehouses: (balancesByKey.get(wk) ?? []).map(
              (row) => row.external_warehouse_id,
            ),
          },
          details: {
            reason:
              allowedWarehouses.size === 0
                ? 'approved_warehouse_scope_missing'
                : 'no_inventory_in_approved_scope',
            ...trace,
          },
        }),
      );
    }

    const tkQuantity = scaled4(tkRow.inventory_quantity, {
      integerOnly: true,
    });
    const balanceQuantities = scopeBalances.map((row) =>
      scaled4(row.available_quantity),
    );
    if (
      tkQuantity === null ||
      balanceQuantities.some((value) => value === null)
    ) {
      canMatch = false;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.nullValue,
          recordType: 'inventory_mapping',
          recordKey,
          expectedFacts: {
            wms_available_by_warehouse: scopeBalances.map((row) => ({
              warehouse_id: row.external_warehouse_id,
              available_quantity: row.available_quantity,
            })),
          },
          observedFacts: {
            tiktok_inventory_quantity: tkRow.inventory_quantity,
          },
          details: { reason: 'quantity_missing', ...trace },
        }),
      );
    } else if (scopeBalances.length > 0) {
      const wmsAvailable = balanceQuantities.reduce(
        (sum, value) => sum + value,
        0n,
      );
      if (wmsAvailable !== tkQuantity) {
        canMatch = false;
        results.push(
          result({
            code: WMS_RECONCILIATION_CODES.quantityMismatch,
            severity: 'error',
            recordType: 'inventory_mapping',
            recordKey,
            expectedFacts: {
              wms_scoped_available_quantity: scaledText(wmsAvailable),
              by_warehouse: scopeBalances.map((row) => ({
                warehouse_id: row.external_warehouse_id,
                available_quantity: row.available_quantity,
              })),
            },
            observedFacts: {
              tiktok_inventory_quantity: tkRow.inventory_quantity,
            },
            details: {
              note: 'comparison only; sources remain separately stored',
              ...trace,
            },
          }),
        );
      }
    }
    if (canMatch) {
      mappedTikTok.add(`${tk}:matched`);
    }
  }

  for (const row of tiktok) {
    const key = tiktokKey(row.product_id, row.sku_id);
    if (!mappedTikTok.has(key)) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.unmappedTikTokSku,
          recordType: 'tiktok_sku',
          recordKey: `${row.product_id}:${row.sku_id}`,
          observedFacts: {
            seller_sku: row.seller_sku,
            inventory_quantity: row.inventory_quantity,
          },
          details: {
            reason: 'no_approved_primary_mapping',
            record_hash: row.record_hash,
            fetched_at: row.fetched_at,
          },
        }),
      );
    }
  }
  for (const row of items) {
    const key = wmsKey(row.external_product_id, row.external_sku);
    if (!mappedWms.has(key)) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.unmappedWmsSku,
          recordType: 'wms_item',
          recordKey: `${row.external_product_id}:${row.external_sku}`,
          expectedFacts: {
            external_product_id: row.external_product_id,
            external_sku: row.external_sku,
          },
          details: {
            reason: 'no_approved_primary_mapping',
            observation_id: String(row.observation_id),
            record_hash: row.record_hash,
            fetched_at: row.fetched_at,
          },
        }),
      );
    }
  }
  return {
    results,
    source_freshness: freshnessSummary,
    source_counts: {
      tiktok_skus: tiktok.length,
      wms_items: items.length,
      wms_inventory_observations: balances.length,
      approved_mappings: mappings.length,
      approved_inventory_authorities: authorities.length,
    },
  };
}

function isPresent(value) {
  return value !== null &&
    value !== undefined &&
    (typeof value !== 'string' || value.trim().length > 0);
}

function missingFieldResults({
  rows,
  fields,
  recordType,
  aggregateKey = 'aggregate',
}) {
  const results = [];
  for (const field of fields) {
    const missingCount = rows.filter((row) => !isPresent(row[field])).length;
    if (missingCount === 0) {
      continue;
    }
    results.push(
      result({
        code: WMS_RECONCILIATION_CODES.fieldMissing,
        recordType,
        recordKey: aggregateKey,
        expectedFacts: {
          field,
          total_records: rows.length,
          population_rule: 'official_source_record',
        },
        observedFacts: {
          non_null_records: rows.length - missingCount,
          missing_records: missingCount,
        },
        details: {
          source: 'wms',
          missing_value_handling: 'keep_null_do_not_coerce_to_zero',
        },
      }),
    );
  }
  return results;
}

function compareParentChild({
  headers,
  lines,
  headerId,
  lineId,
  parentId,
  headerType,
  lineType,
}) {
  const results = [];
  const headerIds = new Set(headers.map(headerId).filter(isPresent));
  const childCounts = new Map();
  let orphanCount = 0;
  for (const line of lines) {
    const parent = parentId(line);
    if (!isPresent(parent)) {
      continue;
    }
    childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
    if (!headerIds.has(parent)) {
      orphanCount += 1;
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: lineType,
          recordKey: lineId(line),
          expectedFacts: { parent_record_type: headerType },
          observedFacts: {
            parent_record_key: String(parent),
            reason: 'parent_not_in_current_view',
          },
        }),
      );
    }
  }
  const withoutLines = headers.filter(
    (header) => !childCounts.has(headerId(header)),
  );
  if (withoutLines.length > 0) {
    results.push(
      result({
        code: WMS_RECONCILIATION_CODES.childRecordMissing,
        recordType: headerType,
        recordKey: 'aggregate',
        expectedFacts: {
          child_record_type: lineType,
          headers_with_expected_lines: headers.length,
        },
        observedFacts: {
          headers_without_lines: withoutLines.length,
        },
        details: {
          source: 'wms',
          note: 'An absent line is not treated as a zero-quantity line.',
        },
      }),
    );
  }
  return {
    results,
    headerIds,
    childCounts,
    orphanCount,
    headersWithLines: headers.length - withoutLines.length,
  };
}

function staleRowsResult({
  rows,
  recordType,
  nowMs,
  maxAgeMs,
  maxAgeMinutes,
}) {
  const stale = rows.filter((row) =>
    isStale(row.fetched_at, nowMs, maxAgeMs),
  );
  if (stale.length === 0) {
    return null;
  }
  return result({
    code: WMS_RECONCILIATION_CODES.sourceStale,
    recordType,
    recordKey: 'aggregate',
    expectedFacts: { max_age_minutes: maxAgeMinutes },
    observedFacts: {
      stale_records: stale.length,
      total_records: rows.length,
    },
    details: {
      source: 'wms',
      missing_or_invalid_fetched_at_is_stale: true,
    },
  });
}

function projectApprovedLink(
  link,
  expectedWmsTypes,
  expectedTikTokTypes,
) {
  if (
    link.left_domain === 'wms' &&
    link.right_domain === 'tiktok' &&
    expectedWmsTypes.includes(link.left_record_type) &&
    expectedTikTokTypes.includes(link.right_record_type)
  ) {
    return {
      wmsType: link.left_record_type,
      wmsKey: link.left_record_key,
      tiktokType: link.right_record_type,
      tiktokKey: link.right_record_key,
      linkId: link.link_id,
    };
  }
  if (
    link.right_domain === 'wms' &&
    link.left_domain === 'tiktok' &&
    expectedWmsTypes.includes(link.right_record_type) &&
    expectedTikTokTypes.includes(link.left_record_type)
  ) {
    return {
      wmsType: link.right_record_type,
      wmsKey: link.right_record_key,
      tiktokType: link.left_record_type,
      tiktokKey: link.left_record_key,
      linkId: link.link_id,
    };
  }
  return null;
}

function compareApprovedLinks({
  wmsRows,
  wmsId,
  tiktokRows,
  tiktokId,
  links,
  wmsTypes,
  tiktokTypes,
  recordType,
}) {
  const wmsIds = new Set(wmsRows.map(wmsId).filter(isPresent));
  const tiktokIds = new Set(tiktokRows.map(tiktokId).filter(isPresent));
  const projected = links
    .filter((link) => link.status === 'approved')
    .map((link) => projectApprovedLink(link, wmsTypes, tiktokTypes))
    .filter(Boolean);
  const matchedWms = new Set();
  let targetMissingCount = 0;
  for (const link of projected) {
    if (!tiktokIds.has(link.tiktokKey)) {
      targetMissingCount += 1;
      continue;
    }
    if (wmsIds.has(link.wmsKey)) {
      matchedWms.add(link.wmsKey);
    }
  }
  const unmatchedCount = wmsIds.size - matchedWms.size;
  const results = [];
  if (unmatchedCount > 0) {
    results.push(
      result({
        code: WMS_RECONCILIATION_CODES.approvedLinkMissing,
        recordType,
        recordKey: 'aggregate',
        expectedFacts: {
          matching_rule: 'approved_explicit_record_link_only',
          wms_record_types: wmsTypes,
          tiktok_record_types: tiktokTypes,
        },
        observedFacts: {
          wms_records: wmsIds.size,
          matched_via_approved_link: matchedWms.size,
          unmatched_wms_records: unmatchedCount,
          all_approved_links: links.length,
          relevant_approved_links: projected.length,
        },
        details: {
          fuzzy_matching_used: false,
          note: 'Package, tracking and timestamps are never substituted for an approved link.',
        },
      }),
    );
  }
  if (targetMissingCount > 0) {
    results.push(
      result({
        code: WMS_RECONCILIATION_CODES.approvedLinkTargetMissing,
        severity: 'error',
        recordType,
        recordKey: 'aggregate',
        expectedFacts: { target_view: 'current_tiktok_records' },
        observedFacts: { links_with_missing_target: targetMissingCount },
      }),
    );
  }
  return {
    results,
    matchedCount: matchedWms.size,
    unmatchedCount,
    relevantLinkCount: projected.length,
  };
}

function compareOutboundOrderSources({
  headers,
  lines,
  packages,
  tiktokOrders,
  links,
  now,
  maxAgeMinutes,
}) {
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const base = compareParentChild({
    headers,
    lines,
    headerId: (row) => row.external_order_id,
    lineId: (row) => `${row.external_order_id}:${row.external_line_id}`,
    parentId: (row) => row.external_order_id,
    headerType: 'wms_outbound_order',
    lineType: 'wms_outbound_line',
  });
  const results = [
    ...base.results,
    ...missingFieldResults({
      rows: lines,
      fields: [
        'ordered_quantity',
        'allocated_quantity',
        'shipped_quantity',
        'cancelled_quantity',
      ],
      recordType: 'wms_outbound_line',
    }),
  ];
  const missingPackageOrder = packages.filter(
    (row) => !isPresent(row.external_order_id),
  ).length;
  if (missingPackageOrder > 0) {
    results.push(
      result({
        code: WMS_RECONCILIATION_CODES.fieldMissing,
        recordType: 'wms_shipment_package',
        recordKey: 'aggregate',
        expectedFacts: { field: 'external_order_id', total_records: packages.length },
        observedFacts: { missing_records: missingPackageOrder },
      }),
    );
  }
  for (const item of packages) {
    if (
      isPresent(item.external_order_id) &&
      !base.headerIds.has(item.external_order_id)
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_shipment_package',
          recordKey: item.external_package_id,
          expectedFacts: { parent_record_type: 'wms_outbound_order' },
          observedFacts: { parent_record_key: item.external_order_id },
        }),
      );
    }
  }
  const linksCompared = compareApprovedLinks({
    wmsRows: headers,
    wmsId: (row) => row.order_number,
    tiktokRows: tiktokOrders,
    tiktokId: (row) => row.order_id,
    links,
    wmsTypes: ['outbound_order'],
    tiktokTypes: ['order'],
    recordType: 'outbound_order',
  });
  results.push(...linksCompared.results);
  const stale = [
    staleRowsResult({
      rows: headers,
      recordType: 'wms_outbound_order',
      nowMs: now.getTime(),
      maxAgeMs,
      maxAgeMinutes,
    }),
    staleRowsResult({
      rows: lines,
      recordType: 'wms_outbound_line',
      nowMs: now.getTime(),
      maxAgeMs,
      maxAgeMinutes,
    }),
  ].filter(Boolean);
  results.push(...stale);
  return {
    results,
    matchedCount: linksCompared.matchedCount,
    unmatchedCount: linksCompared.unmatchedCount,
    source_counts: {
      wms_outbound_orders: headers.length,
      wms_outbound_lines: lines.length,
      wms_packages: packages.length,
      tiktok_orders: tiktokOrders.length,
      approved_links: linksCompared.relevantLinkCount,
    },
  };
}

function compareShipmentSources({
  headers,
  lines,
  orders,
  trackingEvents,
  tiktokPackages,
  links,
  now,
  maxAgeMinutes,
}) {
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const base = compareParentChild({
    headers,
    lines,
    headerId: (row) => row.external_package_id,
    lineId: (row) =>
      `${row.external_package_id}:${row.package_line_key}`,
    parentId: (row) => row.external_package_id,
    headerType: 'wms_shipment_package',
    lineType: 'wms_shipment_package_line',
  });
  const results = [
    ...base.results,
    ...missingFieldResults({
      rows: headers,
      fields: ['external_order_id', 'external_warehouse_id'],
      recordType: 'wms_shipment_package',
    }),
    ...missingFieldResults({
      rows: lines,
      fields: ['external_order_id', 'external_order_line_id', 'quantity'],
      recordType: 'wms_shipment_package_line',
    }),
  ];
  const orderIds = new Set(orders.map((row) => row.external_order_id));
  for (const item of headers) {
    if (
      isPresent(item.external_order_id) &&
      !orderIds.has(item.external_order_id)
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_shipment_package',
          recordKey: item.external_package_id,
          expectedFacts: { parent_record_type: 'wms_outbound_order' },
          observedFacts: { parent_record_key: item.external_order_id },
        }),
      );
    }
  }
  for (const event of trackingEvents) {
    if (!base.headerIds.has(event.external_package_id)) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_tracking_event',
          recordKey: `${event.external_package_id}:${event.event_key}`,
          expectedFacts: { parent_record_type: 'wms_shipment_package' },
          observedFacts: { parent_record_key: event.external_package_id },
        }),
      );
    }
  }
  const linksCompared = compareApprovedLinks({
    wmsRows: headers,
    wmsId: (row) => row.external_package_id,
    tiktokRows: tiktokPackages,
    tiktokId: (row) => row.package_id,
    links,
    wmsTypes: ['shipment_package'],
    tiktokTypes: ['package'],
    recordType: 'shipment',
  });
  results.push(...linksCompared.results);
  results.push(
    ...[
      staleRowsResult({
        rows: headers,
        recordType: 'wms_shipment_package',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
      staleRowsResult({
        rows: lines,
        recordType: 'wms_shipment_package_line',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
    ].filter(Boolean),
  );
  return {
    results,
    matchedCount: linksCompared.matchedCount,
    unmatchedCount: linksCompared.unmatchedCount,
    source_counts: {
      wms_packages: headers.length,
      wms_package_lines: lines.length,
      wms_tracking_events: trackingEvents.length,
      tiktok_packages: tiktokPackages.length,
      approved_links: linksCompared.relevantLinkCount,
    },
  };
}

function compareReturnSources({
  headers,
  lines,
  receiptLines,
  tiktokReturns,
  links,
  now,
  maxAgeMinutes,
}) {
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const base = compareParentChild({
    headers,
    lines,
    headerId: (row) => row.external_return_id,
    lineId: (row) =>
      `${row.external_return_id}:${row.external_return_line_id}`,
    parentId: (row) => row.external_return_id,
    headerType: 'wms_return_order',
    lineType: 'wms_return_line',
  });
  const lineKeys = new Set(
    lines.map(
      (row) => `${row.external_return_id}:${row.external_return_line_id}`,
    ),
  );
  const results = [
    ...base.results,
    ...missingFieldResults({
      rows: headers,
      fields: ['external_original_order_id', 'external_warehouse_id'],
      recordType: 'wms_return_order',
    }),
    ...missingFieldResults({
      rows: lines,
      fields: [
        'requested_quantity',
        'received_quantity',
        'accepted_quantity',
        'rejected_quantity',
        'quarantined_quantity',
      ],
      recordType: 'wms_return_line',
    }),
    ...missingFieldResults({
      rows: receiptLines,
      fields: [
        'external_return_id',
        'external_return_line_id',
        'received_quantity',
        'accepted_quantity',
        'rejected_quantity',
        'quarantined_quantity',
      ],
      recordType: 'wms_return_receipt_line',
    }),
  ];
  for (const item of receiptLines) {
    if (
      isPresent(item.external_return_id) &&
      !base.headerIds.has(item.external_return_id)
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_return_receipt_line',
          recordKey: `${item.external_grr_id}:${item.external_receipt_line_id}`,
          expectedFacts: { parent_record_type: 'wms_return_order' },
          observedFacts: { parent_record_key: item.external_return_id },
        }),
      );
    } else if (
      isPresent(item.external_return_id) &&
      isPresent(item.external_return_line_id) &&
      !lineKeys.has(
        `${item.external_return_id}:${item.external_return_line_id}`,
      )
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_return_receipt_line',
          recordKey: `${item.external_grr_id}:${item.external_receipt_line_id}`,
          expectedFacts: { parent_record_type: 'wms_return_line' },
          observedFacts: {
            parent_record_key:
              `${item.external_return_id}:${item.external_return_line_id}`,
          },
        }),
      );
    }
  }
  const linksCompared = compareApprovedLinks({
    wmsRows: headers,
    wmsId: (row) => row.external_return_id,
    tiktokRows: tiktokReturns,
    tiktokId: (row) => row.return_id,
    links,
    wmsTypes: ['return_order'],
    tiktokTypes: ['return'],
    recordType: 'return',
  });
  results.push(...linksCompared.results);
  results.push(
    ...[
      staleRowsResult({
        rows: headers,
        recordType: 'wms_return_order',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
      staleRowsResult({
        rows: lines,
        recordType: 'wms_return_line',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
    ].filter(Boolean),
  );
  return {
    results,
    matchedCount: linksCompared.matchedCount,
    unmatchedCount: linksCompared.unmatchedCount,
    source_counts: {
      wms_returns: headers.length,
      wms_return_lines: lines.length,
      wms_return_receipt_lines: receiptLines.length,
      tiktok_returns: tiktokReturns.length,
      approved_links: linksCompared.relevantLinkCount,
    },
  };
}

function compareInboundSources({
  headers,
  lines,
  receiptLines,
  now,
  maxAgeMinutes,
}) {
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const base = compareParentChild({
    headers,
    lines,
    headerId: (row) => row.external_asn_id,
    lineId: (row) => `${row.external_asn_id}:${row.external_line_id}`,
    parentId: (row) => row.external_asn_id,
    headerType: 'wms_inbound_order',
    lineType: 'wms_inbound_line',
  });
  const lineKeys = new Set(
    lines.map((row) => `${row.external_asn_id}:${row.external_line_id}`),
  );
  const results = [
    ...base.results,
    ...missingFieldResults({
      rows: lines,
      fields: [
        'expected_quantity',
        'received_quantity',
        'accepted_quantity',
        'rejected_quantity',
        'quarantined_quantity',
      ],
      recordType: 'wms_inbound_line',
    }),
    ...missingFieldResults({
      rows: receiptLines,
      fields: [
        'external_asn_id',
        'external_asn_line_id',
        'received_quantity',
        'accepted_quantity',
        'rejected_quantity',
        'quarantined_quantity',
      ],
      recordType: 'wms_receipt_line',
    }),
  ];
  for (const item of receiptLines) {
    if (
      isPresent(item.external_asn_id) &&
      !base.headerIds.has(item.external_asn_id)
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_receipt_line',
          recordKey: `${item.external_grn_id}:${item.external_receipt_line_id}`,
          expectedFacts: { parent_record_type: 'wms_inbound_order' },
          observedFacts: { parent_record_key: item.external_asn_id },
        }),
      );
    } else if (
      isPresent(item.external_asn_id) &&
      isPresent(item.external_asn_line_id) &&
      !lineKeys.has(`${item.external_asn_id}:${item.external_asn_line_id}`)
    ) {
      results.push(
        result({
          code: WMS_RECONCILIATION_CODES.orphanRecord,
          severity: 'error',
          recordType: 'wms_receipt_line',
          recordKey: `${item.external_grn_id}:${item.external_receipt_line_id}`,
          expectedFacts: { parent_record_type: 'wms_inbound_line' },
          observedFacts: {
            parent_record_key:
              `${item.external_asn_id}:${item.external_asn_line_id}`,
          },
        }),
      );
    }
  }
  results.push(
    ...[
      staleRowsResult({
        rows: headers,
        recordType: 'wms_inbound_order',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
      staleRowsResult({
        rows: lines,
        recordType: 'wms_inbound_line',
        nowMs: now.getTime(),
        maxAgeMs,
        maxAgeMinutes,
      }),
    ].filter(Boolean),
  );
  return {
    results,
    matchedCount: base.headersWithLines,
    unmatchedCount: 0,
    source_counts: {
      wms_inbound_orders: headers.length,
      wms_inbound_lines: lines.length,
      wms_receipt_lines: receiptLines.length,
    },
  };
}

function compareFulfillment(kind, input) {
  if (kind === 'outbound_order') {
    return compareOutboundOrderSources(input);
  }
  if (kind === 'shipment') {
    return compareShipmentSources(input);
  }
  if (kind === 'return') {
    return compareReturnSources(input);
  }
  if (kind === 'inbound') {
    return compareInboundSources(input);
  }
  throw new Error(`Unsupported reconciliation kind: ${kind}`);
}

function summarize(rows, counts = {}) {
  const byCode = {};
  let matchedCount = counts.matchedCount ?? 0;
  const countUnmatched = counts.unmatchedCount === undefined;
  const countDifference = counts.differenceCount === undefined;
  let differenceCount = counts.differenceCount ?? 0;
  let unmatchedCount = counts.unmatchedCount ?? 0;
  for (const row of rows) {
    byCode[row.result_code] = (byCode[row.result_code] ?? 0) + 1;
    const unmatched =
      row.result_code === WMS_RECONCILIATION_CODES.unmappedTikTokSku ||
      row.result_code === WMS_RECONCILIATION_CODES.unmappedWmsSku;
    if (countUnmatched && unmatched) {
      unmatchedCount += 1;
    }
    if (countDifference && !unmatched) {
      differenceCount += 1;
    }
  }
  return { matchedCount, differenceCount, unmatchedCount, byCode };
}

export class WmsReconciliationService {
  constructor({ pool, clock = () => new Date() }) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new Error('PostgreSQL pool required');
    }
    this.pool = pool;
    this.clock = clock;
  }

  async runInventory({
    shopId,
    sourceAccountId,
    providerCode = 'boostware',
    maxAgeMinutes = null,
    windowStart = null,
    windowEnd = null,
  }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    requireText(providerCode, 'providerCode');
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(providerCode)) {
      throw new Error('providerCode must be a valid WMS provider code');
    }
    if (
      maxAgeMinutes !== null
      && (!Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes < 1)
    ) {
      throw new Error('maxAgeMinutes must be null or a positive integer');
    }
    const runId = crypto.randomUUID();
    const startedAt = this.clock();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO wms.reconciliation_run (
           reconciliation_run_id, shop_id, source_account_id,
           reconciliation_kind, window_start, window_end, status, started_at
         ) VALUES ($1, $2, $3, 'inventory', $4, $5, 'running', $6)`,
        [runId, shopId, sourceAccountId, windowStart, windowEnd, startedAt],
      );
      const sources = await fetchInventorySources(client, {
        shopId,
        sourceAccountId,
        now: startedAt,
        providerCode,
      });
      const compared = compareInventory({
        ...sources,
        now: startedAt,
        maxAgeMinutes: maxAgeMinutes ?? 30,
        freshnessOverrideMinutes: maxAgeMinutes,
      });
      await insertResults(client, runId, compared.results);
      const summary = summarize(compared.results);
      const completedAt = this.clock();
      await client.query(
        `UPDATE wms.reconciliation_run
            SET status = 'succeeded',
                matched_count = $2,
                difference_count = $3,
                unmatched_count = $4,
                completed_at = $5
          WHERE reconciliation_run_id = $1`,
        [
          runId,
          summary.matchedCount,
          summary.differenceCount,
          summary.unmatchedCount,
          completedAt,
        ],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        reconciliation_run_id: runId,
        kind: 'inventory',
        status: 'succeeded',
        started_at: startedAt.toISOString(),
        completed_at: completedAt.toISOString(),
        source_freshness: compared.source_freshness,
        source_counts: compared.source_counts,
        result_counts: summary,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async runFulfillment({
    kind,
    shopId,
    sourceAccountId,
    maxAgeMinutes = 30,
    windowStart = null,
    windowEnd = null,
  }) {
    requireText(shopId, 'shopId');
    requireText(sourceAccountId, 'sourceAccountId');
    if (!WMS_FULFILLMENT_RECONCILIATION_KINDS.includes(kind)) {
      throw new Error(
        `kind must be one of: ${WMS_FULFILLMENT_RECONCILIATION_KINDS.join(', ')}`,
      );
    }
    if (!Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes < 1) {
      throw new Error('maxAgeMinutes must be a positive integer');
    }
    const runId = crypto.randomUUID();
    const startedAt = this.clock();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO wms.reconciliation_run (
           reconciliation_run_id, shop_id, source_account_id,
           reconciliation_kind, window_start, window_end, status, started_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)`,
        [
          runId,
          shopId,
          sourceAccountId,
          kind,
          windowStart,
          windowEnd,
          startedAt,
        ],
      );
      const sources = await fetchFulfillmentSources(client, {
        kind,
        shopId,
        sourceAccountId,
        now: startedAt,
      });
      const compared = compareFulfillment(kind, {
        ...sources,
        now: startedAt,
        maxAgeMinutes,
      });
      await insertResults(client, runId, compared.results);
      const summary = summarize(compared.results, {
        matchedCount: compared.matchedCount,
        unmatchedCount: compared.unmatchedCount,
        differenceCount: compared.results.length,
      });
      const completedAt = this.clock();
      await client.query(
        `UPDATE wms.reconciliation_run
            SET status = 'succeeded',
                matched_count = $2,
                difference_count = $3,
                unmatched_count = $4,
                completed_at = $5
          WHERE reconciliation_run_id = $1`,
        [
          runId,
          summary.matchedCount,
          summary.differenceCount,
          summary.unmatchedCount,
          completedAt,
        ],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        reconciliation_run_id: runId,
        kind,
        status: 'succeeded',
        started_at: startedAt.toISOString(),
        completed_at: completedAt.toISOString(),
        source_counts: compared.source_counts,
        result_counts: summary,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const wmsReconciliationInternals = Object.freeze({
  scaled4,
  scaledText,
  compareInventory,
  compareFulfillment,
  summarize,
});
