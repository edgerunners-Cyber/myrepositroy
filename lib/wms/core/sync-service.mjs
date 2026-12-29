import crypto from 'node:crypto';

export const WMS_SCHEMA_VERSION = 2;

export const WMS_OBSERVATION_COLUMNS = Object.freeze({
  merchant_observation: Object.freeze([
    'external_merchant_id', 'business_name', 'merchant_type',
    'company_prefix', 'native_status', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  warehouse_source_record: Object.freeze([
    'external_warehouse_id', 'name', 'native_status', 'native_type',
    'record_hash', 'fetched_at', 'official_updated_at',
  ]),
  item_source_record: Object.freeze([
    'item_id', 'external_product_id', 'external_sku', 'product_name',
    'native_status', 'native_status_text', 'uom', 'weight', 'weight_unit',
    'dimensions', 'record_hash', 'fetched_at', 'official_updated_at',
  ]),
  item_inventory_summary_observation: Object.freeze([
    'external_product_id', 'external_sku', 'on_hand_quantity',
    'allocated_quantity', 'quarantined_quantity', 'available_quantity',
    'measure_unit', 'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  inventory_balance_observation: Object.freeze([
    'external_product_id', 'external_sku', 'external_warehouse_id',
    'item_id', 'physical_warehouse_id', 'on_hand_quantity',
    'allocated_quantity', 'quarantined_quantity', 'available_quantity',
    'in_transit_quantity', 'measure_unit', 'native_status',
    'quantity_semantics', 'record_hash', 'fetched_at',
    'official_occurred_at', 'official_updated_at',
  ]),
  inventory_lot_observation: Object.freeze([
    'external_product_id', 'external_sku', 'external_warehouse_id',
    'lot_key', 'lot_number', 'central_code', 'manufacturing_date',
    'expiry_date', 'official_quality_status', 'on_hand_quantity',
    'available_quantity', 'allocated_quantity', 'quarantined_quantity',
    'measure_unit', 'record_hash', 'fetched_at', 'official_occurred_at',
    'official_updated_at',
  ]),
  inbound_order_observation: Object.freeze([
    'external_asn_id', 'external_warehouse_id', 'external_purchase_order_id',
    'native_status', 'native_status_text', 'official_status_category',
    'expected_at', 'official_created_at', 'official_updated_at',
    'record_hash', 'fetched_at',
  ]),
  inbound_line_observation: Object.freeze([
    'external_asn_id', 'external_line_id', 'external_product_id',
    'external_sku', 'item_id', 'expected_quantity', 'received_quantity',
    'accepted_quantity', 'rejected_quantity', 'quarantined_quantity',
    'measure_unit', 'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  inbound_warehouse_observation: Object.freeze([
    'external_asn_id', 'external_asn_line_id', 'breakdown_key',
    'external_warehouse_id', 'external_product_id', 'external_sku',
    'expected_quantity', 'received_quantity', 'accepted_quantity',
    'rejected_quantity', 'quarantined_quantity', 'measure_unit',
    'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  receipt_line_observation: Object.freeze([
    'external_grn_id', 'external_receipt_line_id', 'external_asn_id',
    'external_asn_line_id', 'external_warehouse_id', 'external_product_id',
    'external_sku', 'item_id', 'lot_number', 'expiry_date',
    'received_quantity', 'accepted_quantity', 'rejected_quantity',
    'quarantined_quantity', 'measure_unit', 'quantity_semantics',
    'received_at', 'record_hash', 'fetched_at', 'official_updated_at',
  ]),
  outbound_order_observation: Object.freeze([
    'external_order_id', 'external_warehouse_id', 'native_status',
    'native_status_text', 'official_status_category', 'placed_at',
    'shipped_at', 'cancelled_at', 'official_created_at',
    'official_updated_at', 'marketplace', 'order_number',
    'record_hash', 'fetched_at',
  ]),
  outbound_line_observation: Object.freeze([
    'external_order_id', 'external_line_id', 'external_product_id',
    'external_sku', 'item_id', 'ordered_quantity', 'allocated_quantity',
    'shipped_quantity', 'cancelled_quantity', 'measure_unit',
    'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  shipment_package_observation: Object.freeze([
    'external_package_id', 'external_order_id', 'external_warehouse_id',
    'carrier_code', 'carrier_name', 'tracking_number', 'native_status',
    'native_status_text', 'official_status_category', 'packed_at',
    'shipped_at', 'delivered_at', 'official_updated_at',
    'marketplace_package_id', 'record_hash', 'fetched_at',
  ]),
  shipment_package_line_observation: Object.freeze([
    'external_package_id', 'package_line_key', 'external_order_id',
    'external_order_line_id', 'external_product_id', 'external_sku',
    'item_id', 'quantity', 'measure_unit', 'quantity_semantics',
    'record_hash', 'fetched_at',
  ]),
  tracking_event_observation: Object.freeze([
    'external_package_id', 'event_key', 'external_event_id',
    'native_event_code', 'native_event_text', 'official_event_category',
    'event_at', 'official_updated_at', 'record_hash', 'fetched_at',
  ]),
  return_order_observation: Object.freeze([
    'external_return_id', 'external_original_order_id',
    'external_warehouse_id', 'return_type', 'native_status',
    'native_status_text', 'official_status_category', 'requested_at',
    'received_at', 'closed_at', 'official_created_at',
    'official_updated_at', 'record_hash', 'fetched_at',
  ]),
  return_line_observation: Object.freeze([
    'external_return_id', 'external_return_line_id',
    'external_order_line_id', 'external_product_id', 'external_sku',
    'item_id', 'requested_quantity', 'received_quantity',
    'accepted_quantity', 'rejected_quantity', 'quarantined_quantity',
    'measure_unit', 'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  return_warehouse_observation: Object.freeze([
    'external_return_id', 'external_return_line_id', 'breakdown_key',
    'external_warehouse_id', 'external_product_id', 'external_sku',
    'expected_quantity', 'received_quantity', 'accepted_quantity',
    'rejected_quantity', 'quarantined_quantity', 'measure_unit',
    'quantity_semantics', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  return_receipt_line_observation: Object.freeze([
    'external_grr_id', 'external_receipt_line_id', 'external_return_id',
    'external_return_line_id', 'external_warehouse_id',
    'external_product_id', 'external_sku', 'item_id', 'lot_number',
    'expiry_date', 'received_quantity', 'accepted_quantity',
    'rejected_quantity', 'quarantined_quantity', 'measure_unit',
    'quantity_semantics', 'received_at', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
  provider_auxiliary_observation: Object.freeze([
    'dataset', 'entity_id', 'related_id', 'scope', 'period_start',
    'period_end', 'payload', 'record_hash', 'fetched_at',
    'official_updated_at',
  ]),
});

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_ERROR_SUMMARY = 400;
const FINALIZE_BATCH_ROWS = 500;
const MAX_QUERY_PARAMETERS = 60_000;
const IDENTIFIER_TYPES = new Set([
  'upc', 'ean', 'sku', 'merchant_code', 'central_code', 'other',
]);

const TAIL_COLUMNS = [
  'provider_code',
  'source_account_id',
  'run_id',
  'source_endpoint',
  'source_object_sha256',
  'adapter_version',
  'schema_version',
];

const CURRENT_OBSERVATION_SELECTORS = Object.freeze({
  merchant: Object.freeze({
    sql: `SELECT DISTINCT ON (external_merchant_id)
                 external_merchant_id AS record_key, record_hash,
                 schema_version
            FROM wms.merchant_observation
           WHERE source_account_id = $1
           ORDER BY external_merchant_id, fetched_at DESC,
                    observation_id DESC`,
  }),
  warehouse: Object.freeze({
    sql: `SELECT DISTINCT ON (external_warehouse_id)
                 external_warehouse_id AS record_key, record_hash,
                 schema_version
            FROM wms.warehouse_source_record
           WHERE source_account_id = $1
           ORDER BY external_warehouse_id, fetched_at DESC,
                    observation_id DESC`,
  }),
  product: Object.freeze({
    sql: `SELECT DISTINCT ON (external_product_id, external_sku)
                 external_product_id || ':' || external_sku AS record_key,
                 record_hash, schema_version
            FROM wms.item_source_record
           WHERE source_account_id = $1
           ORDER BY external_product_id, external_sku, fetched_at DESC,
                    observation_id DESC`,
  }),
  asn: Object.freeze({
    sql: `SELECT DISTINCT ON (external_asn_id)
                 external_asn_id AS record_key, record_hash, schema_version
            FROM wms.inbound_order_observation
           WHERE source_account_id = $1
           ORDER BY external_asn_id, fetched_at DESC, observation_id DESC`,
  }),
  outbound_order: Object.freeze({
    sql: `SELECT external_order_id AS record_key, record_hash, schema_version
            FROM wms.outbound_order_current_v1
           WHERE source_account_id = $1`,
  }),
  return_order: Object.freeze({
    sql: `SELECT DISTINCT ON (external_return_id)
                 external_return_id AS record_key, record_hash, schema_version
            FROM wms.return_order_observation
           WHERE source_account_id = $1
           ORDER BY external_return_id, fetched_at DESC, observation_id DESC`,
  }),
});

const SCHEMA_BACKFILL_DATASETS = new Set(['outbound_order']);

function syncAdvisoryLockKey(sourceAccountId, scope) {
  const hex = crypto
    .createHash('sha256')
    .update(`wms-sync:${sourceAccountId}:${scope}`)
    .digest('hex')
    .slice(0, 16);
  let value = BigInt(`0x${hex}`);
  if (value >= (1n << 63n)) value -= (1n << 64n);
  return value.toString();
}

async function tryAcquireLock(client, lockKey, { shared = false } = {}) {
  const result = await client.query(
    shared
      ? 'SELECT pg_try_advisory_lock_shared($1::bigint) AS acquired'
      : 'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
    [lockKey],
  );
  return result.rows[0]?.acquired === true ? lockKey : null;
}

async function tryAcquireSyncLock(client, sourceAccountId, dataset) {
  return tryAcquireLock(
    client,
    syncAdvisoryLockKey(sourceAccountId, `snapshot:${dataset}`),
  );
}

async function releaseSyncLock(client, lockKey, { shared = false } = {}) {
  if (!lockKey) return true;
  try {
    const result = await client.query(
      shared
        ? 'SELECT pg_advisory_unlock_shared($1::bigint) AS released'
        : 'SELECT pg_advisory_unlock($1::bigint) AS released',
      [lockKey],
    );
    return result.rows[0]?.released === true;
  } catch {
    return false;
  }
}

async function tryAcquireDetailSyncLocks(
  client,
  sourceAccountId,
  dataset,
  recordId,
) {
  const datasetLockKey = syncAdvisoryLockKey(
    sourceAccountId,
    `snapshot:${dataset}`,
  );
  const sharedDatasetLock = await tryAcquireLock(
    client,
    datasetLockKey,
    { shared: true },
  );
  if (!sharedDatasetLock) return null;
  try {
    const recordLockKey = await tryAcquireLock(
      client,
      syncAdvisoryLockKey(
        sourceAccountId,
        `detail:${dataset}:${recordId}`,
      ),
    );
    if (!recordLockKey) {
      await releaseSyncLock(client, sharedDatasetLock, { shared: true });
      return null;
    }
    return { datasetLockKey: sharedDatasetLock, recordLockKey };
  } catch (error) {
    await releaseSyncLock(client, sharedDatasetLock, { shared: true });
    throw error;
  }
}

async function releaseDetailSyncLocks(client, locks) {
  if (!locks) return true;
  const recordReleased = await releaseSyncLock(
    client,
    locks.recordLockKey,
  );
  const datasetReleased = await releaseSyncLock(
    client,
    locks.datasetLockKey,
    { shared: true },
  );
  return recordReleased && datasetReleased;
}

export const wmsSyncLockInternals = Object.freeze({
  syncAdvisoryLockKey,
  tryAcquireSyncLock,
  tryAcquireDetailSyncLocks,
  releaseSyncLock,
  releaseDetailSyncLocks,
});

export class WmsSyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WmsSyncError';
    this.code = code;
  }
}

function summarizeError(error) {
  const raw =
    typeof error?.message === 'string' && error.message
      ? error.message
      : 'unknown error';
  return raw.replace(/\s+/g, ' ').slice(0, MAX_ERROR_SUMMARY);
}

function safePersistenceErrorDetails(error) {
  const details = {
    code:
      typeof error?.code === 'string' && error.code
        ? error.code.slice(0, 32)
        : 'unexpected_error',
  };
  for (const key of [
    'constraint',
    'table',
    'schema',
    'column',
    'dataType',
    'severity',
  ]) {
    const value = error?.[key];
    if (
      typeof value === 'string' &&
      /^[A-Za-z0-9_.$-]{1,128}$/.test(value)
    ) {
      details[key] = value;
    }
  }
  return details;
}

function requireHash(value, label) {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    throw new WmsSyncError(
      'WMS_RECORD_HASH_INVALID',
      `${label} hash invalid`,
    );
  }
  return value;
}

function identifierRow(identifier) {
  const type = identifier?.identifier_type;
  const value = identifier?.identifier_value;
  if (!IDENTIFIER_TYPES.has(type)) {
    throw new WmsSyncError(
      'WMS_IDENTIFIER_TYPE_INVALID',
      'WMS identifier type not allowed',
    );
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new WmsSyncError(
      'WMS_IDENTIFIER_VALUE_MISSING',
      'WMS identifier value missing',
    );
  }
  return {
    identifier_type: type,
    identifier_value: value,
    is_primary: identifier?.is_primary === true,
  };
}

/**
 * Orchestrates read-only WMS collection:
 *   create run -> page fetch -> encrypted raw save -> normalize -> stage
 *   -> single transaction: observations, issues, change events, cursor.
 * Cursor advances only after a complete, unfiltered snapshot commits.
 */
export class WmsSyncService {
  constructor({ pool, registry, rawStore, clock = () => Date.now() }) {
    if (!pool || !registry || !rawStore) {
      throw new Error('WMS sync service dependencies missing');
    }
    this.pool = pool;
    this.registry = registry;
    this.rawStore = rawStore;
    this.clock = clock;
  }

  async authorize(client, { sourceAccountId, dataset }) {
    if (typeof sourceAccountId !== 'string' || !sourceAccountId) {
      throw new WmsSyncError(
        'WMS_SOURCE_ACCOUNT_REQUIRED',
        'WMS source account id required',
      );
    }
    const result = await client.query(
      `SELECT p.provider_code, p.enabled AS provider_enabled,
              p.manifest_sha256, p.adapter_version,
              a.source_account_id::text AS source_account_id,
              a.enabled AS account_enabled
         FROM wms.source_account a
         JOIN wms.provider p ON p.provider_code = a.provider_code
        WHERE a.source_account_id = $1`,
      [sourceAccountId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new WmsSyncError(
        'WMS_SOURCE_ACCOUNT_NOT_FOUND',
        'WMS source account not registered',
      );
    }
    const loaded = this.registry.get(row.provider_code);
    if (!loaded) {
      throw new WmsSyncError(
        'WMS_PROVIDER_NOT_REGISTERED',
        `WMS provider not registered: ${row.provider_code}`,
      );
    }
    if (row.provider_enabled !== true) {
      throw new WmsSyncError(
        'WMS_PROVIDER_DISABLED',
        'WMS provider disabled; collection blocked',
      );
    }
    if (row.account_enabled !== true) {
      throw new WmsSyncError(
        'WMS_SOURCE_ACCOUNT_DISABLED',
        'WMS source account disabled; collection blocked',
      );
    }
    if (row.manifest_sha256 !== loaded.manifestSha256) {
      throw new WmsSyncError(
        'WMS_MANIFEST_MISMATCH',
        'Registered WMS manifest hash does not match local manifest',
      );
    }
    if (!loaded.manifest.datasets?.[dataset]) {
      throw new WmsSyncError(
        'WMS_DATASET_UNSUPPORTED',
        `WMS dataset unsupported: ${dataset}`,
      );
    }
    return {
      providerCode: row.provider_code,
      providerCodeKey: loaded.manifest.providerCode,
      adapterVersion: loaded.manifest.adapterVersion,
      manifestSha256: loaded.manifestSha256,
      sourceAccountId: row.source_account_id,
      adapter: loaded.adapter,
      manifest: loaded.manifest,
    };
  }

  async createRun(client, {
    context,
    dataset,
    syncMode,
    startedAt,
  }) {
    const runId = crypto.randomUUID();
    await client.query(
      `INSERT INTO wms.sync_run (
           run_id, provider_code, source_account_id, dataset, sync_mode,
           status, started_at, adapter_version, schema_version
       )
       VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8)`,
      [
        runId,
        context.providerCode,
        context.sourceAccountId,
        dataset,
        syncMode,
        startedAt,
        context.adapterVersion,
        WMS_SCHEMA_VERSION,
      ],
    );
    return runId;
  }

  async markRunFailed(client, { runId, error }) {
    await client.query(
      `UPDATE wms.sync_run
          SET status = 'failed',
              completed_at = now(),
              error_code = $2,
              error_summary = $3
        WHERE run_id = $1`,
      [runId, error?.code ?? 'WMS_SYNC_FAILED', summarizeError(error)],
    );
  }

  async bumpCursorFailures(client, { sourceAccountId, dataset }) {
    await client.query(
      `INSERT INTO wms.sync_cursor (
           source_account_id, dataset, cursor_key, consecutive_failures,
           updated_at
       )
       VALUES ($1, $2, '', 1, now())
       ON CONFLICT (source_account_id, dataset, cursor_key) DO UPDATE SET
           consecutive_failures = wms.sync_cursor.consecutive_failures + 1,
           updated_at = now()`,
      [sourceAccountId, dataset],
    );
  }

  async stagePage(client, {
    runId,
    context,
    dataset,
    pageResult,
    ordinalStart,
    query = {},
  }) {
    const { response, json, records } = pageResult;
    if (!response || !Buffer.isBuffer(response.bytes)) {
      throw new WmsSyncError(
        'WMS_RAW_RESPONSE_MISSING',
        'WMS raw response bytes missing',
      );
    }
    const saved = await this.rawStore.saveRawResponse(client, {
      providerCode: context.providerCode,
      sourceAccountId: context.sourceAccountId,
      dataset,
      operationId: response.operationId,
      httpStatus: response.status,
      fetchedAt: response.fetchedAt,
      bytes: response.bytes,
    });
    const normalized = Array.isArray(records)
      ? {
          roots: records.flatMap(
            (record) =>
              context.adapter.normalizeList(dataset, record, query).roots ?? [],
          ),
          issues: [],
        }
      : context.adapter.normalizeList(dataset, json);
    const sourceEndpoint = this.describeSourceEndpoint(
      context,
      response.operationId,
    );
    const roots = normalized.roots ?? [];
    for (const root of roots) {
      requireHash(root.recordHash, `${dataset}:${root.recordKey}`);
      if (typeof root.recordKey !== 'string' || !root.recordKey) {
        throw new WmsSyncError(
          'WMS_RECORD_KEY_MISSING',
          `WMS normalized record key missing: ${dataset}`,
        );
      }
    }
    if (roots.length > 0) {
      const values = [];
      const tuples = [];
      for (let index = 0; index < roots.length; index += 1) {
        const root = roots[index];
        const base = index * 9;
        tuples.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, ` +
            `$${base + 5}, $${base + 6}::jsonb, $${base + 7}, ` +
            `$${base + 8}, $${base + 9})`,
        );
        values.push(
          runId,
          ordinalStart + index,
          dataset,
          root.recordKey,
          root.recordHash,
          JSON.stringify(root),
          response.fetchedAt,
          sourceEndpoint,
          saved.rawObjectSha256,
        );
      }
      await client.query(
        `INSERT INTO wms.sync_stage (
             run_id, ordinal, dataset, record_key, record_hash, payload,
             staged_at, source_endpoint, source_object_sha256
         )
         VALUES ${tuples.join(', ')}`,
        values,
      );
    }
    for (const issue of normalized.issues ?? []) {
      await this.insertIssue(client, {
        context,
        dataset,
        runId,
        recordKey: issue.recordKey ?? null,
        ruleCode: issue.ruleCode,
        severity: issue.severity,
        details: issue.details,
      });
    }
    return {
      ordinal: ordinalStart + roots.length,
      normalized,
      rawObjectSha256: saved.rawObjectSha256,
      fetchedAt: response.fetchedAt,
    };
  }

  describeSourceEndpoint(context, operationId) {
    const endpoint = context.manifest.businessEndpoints?.find(
      (entry) => entry.operationId === operationId,
    );
    if (endpoint) {
      if (
        context.manifest.service?.transport === 'streamable_http_mcp'
        && typeof endpoint.toolName === 'string'
      ) {
        return `MCP ${endpoint.toolName}`;
      }
      return `${endpoint.method} ${endpoint.path}`;
    }
    if (typeof operationId === 'string' && operationId.trim()) {
      return operationId.trim();
    }
    throw new WmsSyncError(
      'WMS_SOURCE_ENDPOINT_MISSING',
      'WMS source endpoint missing from raw response',
    );
  }

  async insertIssue(client, {
    context,
    dataset,
    runId,
    recordKey,
    ruleCode,
    severity,
    details,
  }) {
    const allowedSeverity = ['info', 'warning', 'error', 'fatal'];
    const safeSeverity = allowedSeverity.includes(severity)
      ? severity
      : 'warning';
    const parameters = [
      context.providerCode,
      context.sourceAccountId,
      dataset,
      recordKey ?? null,
      String(ruleCode).slice(0, 120),
      safeSeverity,
      JSON.stringify(details ?? {}),
      runId,
    ];
    const existing = await client.query(
      `UPDATE wms.source_issue
          SET severity = $6,
              details = $7::jsonb,
              last_seen_at = now(),
              last_seen_run_id = $8::uuid
        WHERE source_account_id = $2
          AND dataset = $3
          AND rule_code = $5
          AND status = 'open'
          AND COALESCE(record_key, '') = COALESCE($4, '')`,
      parameters,
    );
    if ((existing.rowCount ?? 0) > 0) {
      return;
    }
    await client.query(
      `INSERT INTO wms.source_issue (
           provider_code, source_account_id, dataset, record_key, rule_code,
           severity, status, details, last_seen_at, last_seen_run_id
       )
       VALUES (
           $1, $2, $3, $4, $5, $6, 'open', $7::jsonb, now(), $8::uuid
       )`,
      parameters,
    );
  }

  async resolvePersistenceIssues(client, {
    context,
    dataset,
    resolvedAt,
  }) {
    await client.query(
      `UPDATE wms.source_issue
          SET status = 'resolved',
              resolved_at = $3
        WHERE source_account_id = $1
          AND dataset = $2
          AND rule_code = 'observation_not_persisted'
          AND status = 'open'`,
      [context.sourceAccountId, dataset, resolvedAt],
    );
  }

  async resolveRecoveredSourceIssues(
    client,
    { context, dataset, runId, resolvedAt },
  ) {
    await client.query(
      `UPDATE wms.source_issue
          SET status = 'resolved',
              resolved_at = $4
        WHERE source_account_id = $1
          AND dataset = $2
          AND status = 'open'
          AND last_seen_run_id IS DISTINCT FROM $3::uuid`,
      [context.sourceAccountId, dataset, runId, resolvedAt],
    );
  }

  async insertObservations(client, {
    root,
    context,
    runId,
    sourceEndpoint,
    sourceObjectSha256,
    fetchedAt,
  }) {
    let inserted = 0;
    let rootObservationId = null;
    for (const observation of root.observations ?? []) {
      const table = observation.table;
      const allowed = WMS_OBSERVATION_COLUMNS[table];
      if (!allowed) {
        throw new WmsSyncError(
          'WMS_OBSERVATION_TABLE_NOT_ALLOWED',
          `WMS observation table not allowed: ${String(table)}`,
        );
      }
      const allowedSet = new Set(allowed);
      const columns = observation.columns ?? {};
      for (const key of Object.keys(columns)) {
        if (!allowedSet.has(key)) {
          throw new WmsSyncError(
            'WMS_OBSERVATION_COLUMN_NOT_ALLOWED',
            `WMS observation column not allowed: ${table}.${key}`,
          );
        }
      }
      const valuesByColumn = {
        ...columns,
        fetched_at: fetchedAt,
      };
      const present = allowed.filter(
        (key) => valuesByColumn[key] !== undefined,
      );
      if (!present.includes('record_hash') || !present.includes('fetched_at')) {
        throw new WmsSyncError(
          'WMS_OBSERVATION_INCOMPLETE',
          `WMS observation missing hash or fetched_at: ${table}`,
        );
      }
      requireHash(columns.record_hash, `${table}.record_hash`);
      const allColumns = [...present, ...TAIL_COLUMNS];
      const values = [
        ...present.map((key) => {
          const value = valuesByColumn[key];
          if (value !== null && typeof value === 'object') {
            return JSON.stringify(value);
          }
          return value;
        }),
        context.providerCode,
        context.sourceAccountId,
        runId,
        sourceEndpoint,
        sourceObjectSha256,
        context.adapterVersion,
        WMS_SCHEMA_VERSION,
      ];
      const placeholders = allColumns.map((_, index) => `$${index + 1}`);
      const result = await client.query(
        `INSERT INTO wms.${table} (${allColumns.join(', ')})
         VALUES (${placeholders.join(', ')})
         RETURNING observation_id`,
        values,
      );
      inserted += 1;
      if (table === 'item_source_record' && observation.root === true) {
        rootObservationId = result.rows[0]?.observation_id ?? null;
      }
    }
    if (rootObservationId && Array.isArray(root.identifiers)) {
      const seen = new Set();
      for (const identifier of root.identifiers) {
        const row = identifierRow(identifier);
        const key = `${row.identifier_type}\u0000${row.identifier_value}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        await client.query(
          `INSERT INTO wms.item_identifier (
               item_source_observation_id, identifier_type,
               identifier_value, is_primary
           )
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (
               item_source_observation_id, identifier_type, identifier_value
           ) DO NOTHING`,
          [
            rootObservationId,
            row.identifier_type,
            row.identifier_value,
            row.is_primary,
          ],
        );
      }
    }
    return inserted;
  }

  async loadLatestStates(client, { sourceAccountId, dataset }) {
    const result = await client.query(
      `SELECT DISTINCT ON (record_key)
              record_key, change_kind, current_hash, previous_hash
         FROM wms.change_event
        WHERE source_account_id = $1
          AND dataset = $2
        ORDER BY record_key, change_event_id DESC`,
      [sourceAccountId, dataset],
    );
    const selector = CURRENT_OBSERVATION_SELECTORS[dataset];
    const current = selector
      ? await client.query(selector.sql, [sourceAccountId])
      : { rows: [] };
    const currentByKey = new Map(
      current.rows.map((row) => [
        row.record_key,
        {
          record_hash: row.record_hash,
          schema_version: Number(row.schema_version ?? 1),
        },
      ]),
    );
    const eventKeys = new Set(result.rows.map((row) => row.record_key));
    const map = new Map();
    for (const [recordKey, row] of currentByKey) {
      if (!eventKeys.has(recordKey)) {
        map.set(recordKey, {
          record_key: recordKey,
          change_kind: 'observed',
          current_hash: row.record_hash,
          previous_hash: null,
          observation_schema_version: row.schema_version,
        });
      }
    }
    for (const row of result.rows) {
      const observed = currentByKey.get(row.record_key);
      map.set(row.record_key, {
        ...row,
        observation_schema_version:
          observed?.schema_version ?? 1,
      });
    }
    return map;
  }

  needsSchemaBackfill(dataset, latest) {
    return (
      SCHEMA_BACKFILL_DATASETS.has(dataset) &&
      latest &&
      latest.change_kind !== 'removed' &&
      latest.observation_schema_version < WMS_SCHEMA_VERSION
    );
  }

  async applyOneRoot(client, {
    root,
    context,
    dataset,
    runId,
    sourceEndpoint,
    sourceObjectSha256,
    fetchedAt,
    latest,
  }) {
    const currentHash = requireHash(root.recordHash, root.recordKey);
    if (latest && latest.change_kind !== 'removed') {
      if (latest.current_hash === currentHash) {
        if (this.needsSchemaBackfill(dataset, latest)) {
          const inserted = await this.insertObservations(client, {
            root,
            context,
            runId,
            sourceEndpoint,
            sourceObjectSha256,
            fetchedAt,
          });
          return {
            outcome: 'backfilled',
            inserted,
            backfilledCount: 1,
          };
        }
        return { outcome: 'unchanged', inserted: 0 };
      }
    }
    let changeKind;
    let previousHash = null;
    if (!latest || latest.change_kind === 'removed') {
      changeKind = 'created';
    } else {
      changeKind = 'updated';
      previousHash = latest.current_hash;
    }
    const inserted = await this.insertObservations(client, {
      root,
      context,
      runId,
      sourceEndpoint,
      sourceObjectSha256,
      fetchedAt,
    });
    await client.query(
      `INSERT INTO wms.change_event (
           provider_code, source_account_id, dataset, record_key,
           change_kind, previous_hash, current_hash, fetched_at, run_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        context.providerCode,
        context.sourceAccountId,
        dataset,
        root.recordKey,
        changeKind,
        previousHash,
        currentHash,
        fetchedAt,
        runId,
      ],
    );
    return { outcome: changeKind, inserted };
  }

  prepareObservationRow({
    observation,
    context,
    runId,
    sourceEndpoint,
    sourceObjectSha256,
    fetchedAt,
  }) {
    const table = observation.table;
    const allowed = WMS_OBSERVATION_COLUMNS[table];
    if (!allowed) {
      throw new WmsSyncError(
        'WMS_OBSERVATION_TABLE_NOT_ALLOWED',
        `WMS observation table not allowed: ${String(table)}`,
      );
    }
    const allowedSet = new Set(allowed);
    const columns = observation.columns ?? {};
    for (const key of Object.keys(columns)) {
      if (!allowedSet.has(key)) {
        throw new WmsSyncError(
          'WMS_OBSERVATION_COLUMN_NOT_ALLOWED',
          `WMS observation column not allowed: ${table}.${key}`,
        );
      }
    }
    const valuesByColumn = {
      ...columns,
      fetched_at: fetchedAt,
    };
    const present = allowed.filter(
      (key) => valuesByColumn[key] !== undefined,
    );
    if (!present.includes('record_hash') || !present.includes('fetched_at')) {
      throw new WmsSyncError(
        'WMS_OBSERVATION_INCOMPLETE',
        `WMS observation missing hash or fetched_at: ${table}`,
      );
    }
    requireHash(columns.record_hash, `${table}.record_hash`);
    const allColumns = [...present, ...TAIL_COLUMNS];
    const values = [
      ...present.map((key) => {
        const value = valuesByColumn[key];
        if (value !== null && typeof value === 'object') {
          return JSON.stringify(value);
        }
        return value;
      }),
      context.providerCode,
      context.sourceAccountId,
      runId,
      sourceEndpoint,
      sourceObjectSha256,
      context.adapterVersion,
      WMS_SCHEMA_VERSION,
    ];
    return { table, columns: allColumns, values };
  }

  async insertPreparedObservationRows(client, rows) {
    const groups = new Map();
    for (const row of rows) {
      const key = `${row.table}\u0000${row.columns.join('\u0000')}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          table: row.table,
          columns: row.columns,
          rows: [],
        };
        groups.set(key, group);
      }
      group.rows.push(row.values);
    }
    let inserted = 0;
    for (const group of groups.values()) {
      const width = group.columns.length;
      const rowsPerStatement = Math.max(
        1,
        Math.floor(MAX_QUERY_PARAMETERS / width),
      );
      for (
        let offset = 0;
        offset < group.rows.length;
        offset += rowsPerStatement
      ) {
        const slice = group.rows.slice(offset, offset + rowsPerStatement);
        const tuples = [];
        const values = [];
        for (let rowIndex = 0; rowIndex < slice.length; rowIndex += 1) {
          const row = slice[rowIndex];
          const placeholders = [];
          for (let columnIndex = 0; columnIndex < width; columnIndex += 1) {
            placeholders.push(
              `$${rowIndex * width + columnIndex + 1}`,
            );
          }
          tuples.push(`(${placeholders.join(', ')})`);
          values.push(...row);
        }
        await client.query(
          `INSERT INTO wms.${group.table} (${group.columns.join(', ')})
           VALUES ${tuples.join(', ')}`,
          values,
        );
        inserted += slice.length;
      }
    }
    return inserted;
  }

  async tryPersistRootBatch(client, {
    items,
    context,
    dataset,
    runId,
    batchId,
  }) {
    const savepoint = `wms_batch_${batchId}`;
    await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const prepared = [];
      for (const item of items) {
        for (const observation of item.root.observations ?? []) {
          prepared.push(
            this.prepareObservationRow({
              observation,
              context,
              runId,
              sourceEndpoint: item.sourceEndpoint,
              sourceObjectSha256: item.sourceObjectSha256,
              fetchedAt: item.fetchedAt,
            }),
          );
        }
      }
      const inserted = await this.insertPreparedObservationRows(
        client,
        prepared,
      );
      const changeItems = items.filter((item) => !item.backfillOnly);
      const changeColumns = [
        'provider_code',
        'source_account_id',
        'dataset',
        'record_key',
        'change_kind',
        'previous_hash',
        'current_hash',
        'fetched_at',
        'run_id',
      ];
      const changeTuples = [];
      const changeValues = [];
      for (let index = 0; index < changeItems.length; index += 1) {
        const item = changeItems[index];
        const base = index * 9;
        changeTuples.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, ` +
            `$${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, ` +
            `$${base + 9})`,
        );
        changeValues.push(
          context.providerCode,
          context.sourceAccountId,
          dataset,
          item.root.recordKey,
          item.changeKind,
          item.previousHash,
          item.root.recordHash,
          item.fetchedAt,
          runId,
        );
      }
      if (changeItems.length > 0) {
        await client.query(
          `INSERT INTO wms.change_event (${changeColumns.join(', ')})
           VALUES ${changeTuples.join(', ')}`,
          changeValues,
        );
      }
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return {
        ok: true,
        inserted,
        createdCount: changeItems.filter(
          (item) => item.changeKind === 'created',
        ).length,
        updatedCount: changeItems.filter(
          (item) => item.changeKind === 'updated',
        ).length,
        backfilledCount: items.filter((item) => item.backfillOnly).length,
      };
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return { ok: false, error };
    }
  }

  async finalizeRun({
    runId,
    context,
    dataset,
    syncMode,
    allowRemoveInference,
    advanceCursor,
    pageCount,
    requestCount,
    cursorBefore,
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const latestStates = await this.loadLatestStates(client, {
        sourceAccountId: context.sourceAccountId,
        dataset,
      });

      const seenKeys = new Set();
      let recordCount = 0;
      let insertedCount = 0;
      let unchangedCount = 0;
      let failedCount = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let removedCount = 0;
      let backfilledCount = 0;
      const persistSingle = async (row, root) => {
        const savepoint = `wms_root_${row.ordinal}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const outcome = await this.applyOneRoot(client, {
            root,
            context,
            dataset,
            runId,
            sourceEndpoint: row.source_endpoint,
            sourceObjectSha256: row.source_object_sha256,
            fetchedAt: row.staged_at,
            latest: latestStates.get(row.record_key) ?? null,
          });
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          if (outcome.outcome === 'unchanged') {
            unchangedCount += 1;
          } else if (outcome.outcome === 'backfilled') {
            insertedCount += outcome.inserted;
            backfilledCount += 1;
          } else {
            insertedCount += outcome.inserted;
            if (outcome.outcome === 'created') {
              createdCount += 1;
            } else {
              updatedCount += 1;
            }
          }
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          failedCount += 1;
          await this.insertIssue(client, {
            context,
            dataset,
            runId,
            recordKey: row.record_key,
            ruleCode: 'observation_not_persisted',
            severity: 'error',
            details: safePersistenceErrorDetails(error),
          });
        }
      };

      let lastOrdinal = -1;
      let chunkNumber = 0;
      for (;;) {
        const staged = await client.query(
          `SELECT ordinal, record_key, record_hash, payload, staged_at,
                  source_endpoint, source_object_sha256
             FROM wms.sync_stage
            WHERE run_id = $1 AND ordinal > $2
            ORDER BY ordinal
            LIMIT $3`,
          [runId, lastOrdinal, FINALIZE_BATCH_ROWS],
        );
        if (staged.rows.length === 0) {
          break;
        }
        lastOrdinal = staged.rows[staged.rows.length - 1].ordinal;
        chunkNumber += 1;
        const pendingBatch = [];
        for (const row of staged.rows) {
          if (seenKeys.has(row.record_key)) {
            await this.insertIssue(client, {
              context,
              dataset,
              runId,
              recordKey: row.record_key,
              ruleCode: 'duplicate_record_key_in_snapshot',
              severity: 'warning',
              details: {
                disposition: 'duplicate_occurrence_skipped',
              },
            });
            continue;
          }
          seenKeys.add(row.record_key);
          recordCount += 1;
          let sourceValid = true;
          try {
            if (!row.source_endpoint) {
              throw new WmsSyncError(
                'WMS_SOURCE_ENDPOINT_MISSING',
                'WMS staged record source endpoint missing',
              );
            }
            requireHash(
              row.source_object_sha256,
              `${dataset}:${row.record_key}:source_object`,
            );
          } catch (error) {
            sourceValid = false;
            failedCount += 1;
            await this.insertIssue(client, {
              context,
              dataset,
              runId,
              recordKey: row.record_key,
              ruleCode: 'observation_not_persisted',
              severity: 'error',
              details: safePersistenceErrorDetails(error),
            });
          }
          if (sourceValid) {
            const root = row.payload;
            const latest = latestStates.get(row.record_key) ?? null;
            let batchable = !(
              Array.isArray(root.identifiers) && root.identifiers.length > 0
            );
            let changeKind = 'created';
            let previousHash = null;
            let backfillOnly = false;
            let sameHash = false;
            try {
              requireHash(root.recordHash, root.recordKey);
              if (latest && latest.change_kind !== 'removed') {
                if (latest.current_hash === root.recordHash) {
                  sameHash = true;
                  if (this.needsSchemaBackfill(dataset, latest)) {
                    backfillOnly = true;
                    changeKind = null;
                  } else {
                    unchangedCount += 1;
                    batchable = false;
                  }
                } else {
                  changeKind = 'updated';
                  previousHash = latest.current_hash;
                }
              }
            } catch (error) {
              batchable = false;
            }
            if (batchable) {
              pendingBatch.push({
                row,
                root,
                sourceEndpoint: row.source_endpoint,
                sourceObjectSha256: row.source_object_sha256,
                fetchedAt: row.staged_at,
                changeKind,
                previousHash,
                backfillOnly,
              });
            } else if (
              !sameHash
            ) {
              await persistSingle(row, root);
            }
          }
          for (const issue of row.payload?.issues ?? []) {
            await this.insertIssue(client, {
              context,
              dataset,
              runId,
              recordKey: issue.recordKey ?? row.record_key,
              ruleCode: issue.ruleCode,
              severity: issue.severity,
              details: issue.details,
            });
          }
        }
        if (pendingBatch.length > 0) {
          const batch = await this.tryPersistRootBatch(client, {
            items: pendingBatch,
            context,
            dataset,
            runId,
            batchId: chunkNumber,
          });
          if (batch.ok) {
            insertedCount += batch.inserted;
            createdCount += batch.createdCount;
            updatedCount += batch.updatedCount;
            backfilledCount += batch.backfilledCount;
          } else {
            for (const item of pendingBatch) {
              await persistSingle(item.row, item.root);
            }
          }
        }
      }

      if (allowRemoveInference && failedCount === 0) {
        for (const [recordKey, state] of latestStates) {
          if (seenKeys.has(recordKey)) {
            continue;
          }
          if (state.change_kind === 'removed') {
            continue;
          }
          await client.query(
            `INSERT INTO wms.change_event (
                 provider_code, source_account_id, dataset, record_key,
                 change_kind, previous_hash, current_hash, fetched_at, run_id
             )
             VALUES ($1, $2, $3, $4, 'removed', NULL, $5, $6, $7)`,
            [
              context.providerCode,
              context.sourceAccountId,
              dataset,
              recordKey,
              state.current_hash,
              new Date(this.clock()).toISOString(),
              runId,
            ],
          );
          removedCount += 1;
        }
      }

      const completedAt = new Date(this.clock()).toISOString();
      const completeSnapshot = allowRemoveInference === true && failedCount === 0;
      const status = failedCount > 0 ? 'partial' : 'succeeded';
      const cursorAdvanced = advanceCursor === true && failedCount === 0;
      await client.query(
        `UPDATE wms.sync_run
            SET status = $12,
                completed_at = $2,
                page_count = $3,
                request_count = $4,
                record_count = $5,
                inserted_count = $6,
                unchanged_count = $7,
                failed_count = $8,
                complete_pagination = $9,
                cursor_before = $10::jsonb,
                cursor_after = $11::jsonb,
                error_code = $13,
                error_summary = $14
          WHERE run_id = $1`,
        [
          runId,
          completedAt,
          pageCount,
          requestCount,
          recordCount,
          insertedCount,
          unchangedCount,
          failedCount,
          completeSnapshot,
          cursorBefore ? JSON.stringify(cursorBefore) : null,
          JSON.stringify({
            mode: syncMode,
            dataset,
            last_complete_snapshot_at: completeSnapshot ? completedAt : null,
            record_count: recordCount,
            created_count: createdCount,
            updated_count: updatedCount,
            removed_count: removedCount,
            backfilled_count: backfilledCount,
            unchanged_count: unchangedCount,
            failed_count: failedCount,
          }),
          status,
          failedCount > 0 ? 'WMS_PARTIAL_PERSISTENCE' : null,
          failedCount > 0
            ? 'One or more staged WMS records were not persisted'
            : null,
        ],
      );
      if (completeSnapshot) {
        await this.resolvePersistenceIssues(client, {
          context,
          dataset,
          resolvedAt: completedAt,
        });
        await this.resolveRecoveredSourceIssues(client, {
          context,
          dataset,
          runId,
          resolvedAt: completedAt,
        });
      }
      if (cursorAdvanced) {
        await client.query(
          `INSERT INTO wms.sync_cursor (
               source_account_id, dataset, cursor_key, cursor, watermark,
               last_success_run_id, last_success_at, consecutive_failures,
               updated_at
           )
           VALUES ($1, $2, '', $3::jsonb, $4, $5, $4, 0, now())
           ON CONFLICT (source_account_id, dataset, cursor_key) DO UPDATE SET
               cursor = EXCLUDED.cursor,
               watermark = EXCLUDED.watermark,
               last_success_run_id = EXCLUDED.last_success_run_id,
               last_success_at = EXCLUDED.last_success_at,
               consecutive_failures = 0,
               updated_at = now()`,
          [
            context.sourceAccountId,
            dataset,
            JSON.stringify({
              mode: syncMode,
              last_complete_snapshot_at: completedAt,
            }),
            completedAt,
            runId,
          ],
        );
      }
      await client.query('COMMIT');
      return {
        runId,
        status,
        dataset,
        syncMode,
        pageCount,
        requestCount,
        recordCount,
        createdCount,
        updatedCount,
        removedCount,
        backfilledCount,
        unchangedCount,
        failedCount,
        insertedCount,
        completeSnapshot,
        cursorAdvanced,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve original error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async syncSnapshot({
    sourceAccountId,
    dataset,
    syncMode = 'full',
    query = {},
  }) {
    if (!['full', 'incremental', 'reconciliation'].includes(syncMode)) {
      throw new WmsSyncError(
        'WMS_SYNC_MODE_INVALID',
        'WMS snapshot sync mode invalid',
      );
    }
    const control = await this.pool.connect();
    let lockKey = null;
    let context;
    let runId;
    const startedAt = new Date(this.clock()).toISOString();
    let cursorBefore = null;
    try {
      lockKey = await tryAcquireSyncLock(
        control,
        sourceAccountId,
        dataset,
      );
      if (!lockKey) {
        throw new WmsSyncError(
          'WMS_SYNC_IN_PROGRESS',
          'WMS synchronization already running for account and dataset',
        );
      }
      context = await this.authorize(control, { sourceAccountId, dataset });
      runId = await this.createRun(control, {
        context,
        dataset,
        syncMode,
        startedAt,
      });
      const cursorResult = await control.query(
        `SELECT cursor FROM wms.sync_cursor
          WHERE source_account_id = $1 AND dataset = $2 AND cursor_key = ''`,
        [sourceAccountId, dataset],
      );
      cursorBefore = cursorResult.rows[0]?.cursor ?? null;

      const hasFilters = Object.keys(query ?? {}).length > 0;
      const paginationMode =
        context.manifest.datasets[dataset].paginationMode;
      let pageCount = 0;
      let requestCount = 0;
      let completePagination = false;
      let ordinal = 0;
      let cursor = null;
      const rawClient = await this.pool.connect();
      try {
        if (paginationMode === 'none') {
          const pageResult = await context.adapter.listStatic(dataset);
          requestCount += 1;
          pageCount += 1;
          await rawClient.query('BEGIN');
          const staged = await this.stagePage(rawClient, {
            runId,
            context,
            dataset,
            pageResult,
            ordinalStart: ordinal,
            query,
          });
          await rawClient.query('COMMIT');
          ordinal = staged.ordinal;
          completePagination = true;
        } else {
          cursor = context.adapter.walkList(dataset, { query });
          for await (const page of cursor) {
            requestCount += 1;
            pageCount += 1;
            await rawClient.query('BEGIN');
            const staged = await this.stagePage(rawClient, {
              runId,
              context,
              dataset,
              pageResult: {
                response: page.response,
                records: page.records,
              },
              ordinalStart: ordinal,
              query,
            });
            await rawClient.query('COMMIT');
            ordinal = staged.ordinal;
            if (page.metadata?.complete === true) {
              completePagination = true;
            }
          }
        }
      } catch (error) {
        try {
          await rawClient.query('ROLLBACK');
        } catch {
          // Preserve original error.
        }
        await this.failRun({ context, runId, dataset, error });
        throw error;
      } finally {
        rawClient.release();
      }

      if (!completePagination) {
        const error = new WmsSyncError(
          'WMS_PAGINATION_INCOMPLETE',
          'WMS pagination incomplete',
        );
        await this.failRun({ context, runId, dataset, error });
        throw error;
      }
      const allowRemoveInference =
        !hasFilters
        && syncMode !== 'incremental'
        && context.manifest.datasets[dataset].removeInference !== false;
      try {
        return await this.finalizeRun({
          runId,
          context,
          dataset,
          syncMode,
          allowRemoveInference,
          advanceCursor: !hasFilters,
          pageCount,
          requestCount,
          cursorBefore,
        });
      } catch (error) {
        await this.failRun({ context, runId, dataset, error });
        throw error;
      }
    } finally {
      const released = await releaseSyncLock(control, lockKey);
      control.release(!released);
    }
  }

  async failRun({ context, runId, dataset, error }) {
    const client = await this.pool.connect();
    try {
      await this.markRunFailed(client, { runId, error });
      if (context?.sourceAccountId) {
        await this.bumpCursorFailures(client, {
          sourceAccountId: context.sourceAccountId,
          dataset,
        });
      }
    } catch {
      // Keep original sync error.
    } finally {
      client.release();
    }
  }

  async refreshDetail({ sourceAccountId, dataset, recordId }) {
    const control = await this.pool.connect();
    let detailLocks = null;
    let context;
    let runId;
    try {
      detailLocks = await tryAcquireDetailSyncLocks(
        control,
        sourceAccountId,
        dataset,
        recordId,
      );
      if (!detailLocks) {
        throw new WmsSyncError(
          'WMS_SYNC_IN_PROGRESS',
          'WMS snapshot or detail refresh is already running',
        );
      }
      context = await this.authorize(control, { sourceAccountId, dataset });
      runId = await this.createRun(control, {
        context,
        dataset,
        syncMode: 'detail_refresh',
        startedAt: new Date(this.clock()).toISOString(),
      });
      let pageCount = 0;
      let requestCount = 0;
      try {
        const detail = await context.adapter.getDetail(dataset, recordId);
        requestCount = 1;
        pageCount = 1;
        const rawClient = await this.pool.connect();
        let ordinal = 0;
        try {
          await rawClient.query('BEGIN');
          const saved = await this.rawStore.saveRawResponse(rawClient, {
            providerCode: context.providerCode,
            sourceAccountId: context.sourceAccountId,
            dataset,
            operationId: detail.response.operationId,
            httpStatus: detail.response.status,
            fetchedAt: detail.response.fetchedAt,
            bytes: detail.response.bytes,
          });
          const normalized = context.adapter.normalizeDetail(
            dataset,
            detail.json,
          );
          const sourceEndpoint = this.describeSourceEndpoint(
            context,
            detail.response.operationId,
          );
          for (const root of normalized.roots ?? []) {
            requireHash(root.recordHash, `${dataset}:${root.recordKey}`);
            await rawClient.query(
              `INSERT INTO wms.sync_stage (
                   run_id, ordinal, dataset, record_key, record_hash, payload,
                   staged_at, source_endpoint, source_object_sha256
               )
               VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
              [
                runId,
                ordinal,
                dataset,
                root.recordKey,
                root.recordHash,
                JSON.stringify(root),
                detail.response.fetchedAt,
                sourceEndpoint,
                saved.rawObjectSha256,
              ],
            );
            ordinal += 1;
          }
          for (const issue of normalized.issues ?? []) {
            await this.insertIssue(rawClient, {
              context,
              dataset,
              runId,
              recordKey: issue.recordKey ?? null,
              ruleCode: issue.ruleCode,
              severity: issue.severity,
              details: issue.details,
            });
          }
          await rawClient.query('COMMIT');
        } catch (error) {
          try {
            await rawClient.query('ROLLBACK');
          } catch {
            // Preserve original error.
          }
          throw error;
        } finally {
          rawClient.release();
        }
        return await this.finalizeRun({
          runId,
          context,
          dataset,
          syncMode: 'detail_refresh',
          allowRemoveInference: false,
          advanceCursor: false,
          pageCount,
          requestCount,
          cursorBefore: null,
        });
      } catch (error) {
        await this.failRun({ context, runId, dataset, error });
        throw error;
      }
    } finally {
      const released = await releaseDetailSyncLocks(control, detailLocks);
      control.release(!released);
    }
  }
}
