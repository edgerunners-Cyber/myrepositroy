import fs from 'node:fs';
import path from 'node:path';

import { projectRoot } from '../runtime.mjs';
import { loadValidatedWmsProviders } from './registry.mjs';

const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['supported', 'unknown', 'unsupported']);
const SAFE_CAPABILITY_FIELDS = [
  'capability_code',
  'support_status',
  'delivery_mode',
  'verified_at',
  'updated_at',
];

const CAPABILITY_BLOCKERS = Object.freeze({
  miaoshou_erp: Object.freeze({
    shipment_package: Object.freeze({
      reasonCode: 'official_deep_pagination_scope_defect',
      summary:
        'Official package pagination changes page size and later requires shop scope; total coverage is incomplete.',
    }),
    after_sales_cancel: Object.freeze({
      reasonCode: 'official_duplicate_page_payload',
      summary:
        'Official cancellation pagination reports total 65 but repeats the first 20 rows from page 2 onward.',
    }),
    sales_analysis_v2: Object.freeze({
      reasonCode: 'official_response_parse_error',
      summary:
        'Official goods-sale analysis tool returns responseParseError for verified requests.',
    }),
    order_stat_daily: Object.freeze({
      reasonCode: 'official_empty_summary_payload',
      summary:
        'Official daily order statistics returns only an empty summary structure in verified windows.',
    }),
    third_party_inventory: Object.freeze({
      reasonCode: 'authorized_warehouse_ids_required',
      summary:
        'Official third-party inventory requires concrete authorized warehouse IDs; none are currently observed.',
    }),
  }),
});

const DATASET_COUNT_FIELDS = Object.freeze({
  product: 'item',
  asn: 'inbound_order',
  outbound_order: 'outbound_order',
  return_order: 'return_order',
});

const CORE_COUNT_SQL = `
  SELECT
    (SELECT count(*)::int FROM wms.merchant_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS merchant,
    (SELECT count(*)::int FROM wms.warehouse_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS warehouse,
    (SELECT count(*)::int FROM wms.item_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS item,
    (SELECT count(*)::int FROM wms.item_inventory_summary_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS item_inventory_summary,
    (SELECT count(*)::int FROM wms.inventory_balance_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS inventory_balance,
    (SELECT count(*)::int FROM wms.inventory_lot_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS inventory_lot,
    (SELECT count(*)::int FROM wms.inbound_order_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS inbound_order,
    (SELECT count(*)::int FROM wms.inbound_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS inbound_line,
    (SELECT count(*)::int FROM wms.receipt_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS receipt_line,
    (SELECT count(*)::int FROM wms.outbound_order_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS outbound_order,
    (SELECT count(*)::int FROM wms.outbound_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS outbound_line,
    (SELECT count(*)::int FROM wms.shipment_package_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS shipment_package,
    (SELECT count(*)::int FROM wms.shipment_package_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS shipment_package_line,
    (SELECT count(*)::int FROM wms.tracking_event_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS tracking_event,
    (SELECT count(*)::int FROM wms.return_order_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS return_order,
    (SELECT count(*)::int FROM wms.return_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS return_line,
    (SELECT count(*)::int FROM wms.return_receipt_line_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS return_receipt_line,
    (SELECT count(*)::int FROM wms.inbound_warehouse_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS inbound_warehouse,
    (SELECT count(*)::int FROM wms.return_warehouse_current_v1
      WHERE source_account_id = $1::uuid AND provider_code = $2)
      AS return_warehouse`;

const AUXILIARY_COUNT_SQL = `
  WITH current_rows AS (
    SELECT DISTINCT ON (
      dataset, entity_id, related_id, scope, period_start, period_end
    )
      dataset
    FROM wms.provider_auxiliary_observation
    WHERE source_account_id = $1::uuid
      AND provider_code = $2
    ORDER BY
      dataset, entity_id, related_id, scope,
      period_start NULLS FIRST, period_end NULLS FIRST,
      fetched_at DESC, observation_id DESC
  )
  SELECT dataset, count(*)::int AS rows
  FROM current_rows
  GROUP BY dataset
  ORDER BY dataset`;

function integer(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function iso(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function increment(target, key) {
  target[key] = (target[key] ?? 0) + 1;
}

function capabilityCodeForDataset(manifest, dataset) {
  if (Object.hasOwn(manifest.capabilities ?? {}, dataset)) return dataset;
  if (dataset === 'product' && Object.hasOwn(manifest.capabilities ?? {}, 'item')) {
    return 'item';
  }
  if (
    dataset === 'asn'
    && Object.hasOwn(manifest.capabilities ?? {}, 'inbound_order')
  ) {
    return 'inbound_order';
  }
  return dataset;
}

function blockerFor(providerCode, capabilityCode) {
  const blocker = CAPABILITY_BLOCKERS[providerCode]?.[capabilityCode];
  return blocker ? {
    reason_code: blocker.reasonCode,
    summary: blocker.summary,
  } : null;
}

function summarizeReadCapabilities(providerCode, manifest, recordedRows) {
  const recorded = new Map(
    recordedRows.map((row) => [row.capability_code, row]),
  );
  return Object.entries(manifest.capabilities ?? {})
    .map(([capability, manifestStatus]) => {
      const row = recorded.get(capability);
      const recordedStatus = STATUSES.has(row?.support_status)
        ? row.support_status
        : 'unknown';
      return {
        capability,
        manifest_status: STATUSES.has(manifestStatus)
          ? manifestStatus
          : 'unknown',
        recorded_status: recordedStatus,
        delivery_mode: row?.delivery_mode === 'snapshot'
          ? 'snapshot'
          : null,
        verified_at: iso(row?.verified_at),
        updated_at: iso(row?.updated_at),
        blocker: manifestStatus === 'supported'
          ? null
          : blockerFor(providerCode, capability)
            ?? {
              reason_code: `manifest_capability_${manifestStatus}`,
              summary: 'Read capability is not contractually enabled.',
            },
      };
    })
    .sort((left, right) => left.capability.localeCompare(right.capability));
}

function summarizeDatasets(providerCode, manifest) {
  return Object.entries(manifest.datasets ?? {})
    .map(([dataset, definition]) => {
      const capability = capabilityCodeForDataset(manifest, dataset);
      const manifestStatus = manifest.capabilities?.[capability];
      const status = STATUSES.has(manifestStatus)
        ? manifestStatus
        : 'supported';
      return {
        dataset,
        capability,
        status,
        list_operation_id: definition.listOperationId ?? null,
        detail_enabled: Boolean(definition.detailOperationId),
        pagination_mode: definition.paginationMode ?? null,
        page_limit: Number.isSafeInteger(definition.pageLimit)
          ? definition.pageLimit
          : null,
        incremental_mode: definition.incrementalMode ?? null,
        blocker: status === 'supported'
          ? null
          : blockerFor(providerCode, capability)
            ?? {
              reason_code: `manifest_capability_${status}`,
              summary: 'Dataset is not contractually enabled.',
            },
      };
    })
    .sort((left, right) => left.dataset.localeCompare(right.dataset));
}

function loadWriteCatalog(providerCode, catalogRoot) {
  if (!PROVIDER_CODE.test(providerCode)) {
    throw new Error('WMS capability provider code invalid');
  }
  const catalogPath = path.join(catalogRoot, `${providerCode}.json`);
  if (!fs.existsSync(catalogPath)) return null;
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  if (
    catalog.providerCode !== providerCode
    || !Array.isArray(catalog.capabilities)
    || !catalog.defaultPolicy
  ) {
    throw new Error(`WMS write catalog invalid: ${providerCode}`);
  }
  return catalog;
}

function summarizeWrites(providerCode, catalogRoot) {
  const catalog = loadWriteCatalog(providerCode, catalogRoot);
  if (!catalog) {
    return {
      catalog_present: false,
      automatic_execution: false,
      contract_version: null,
      contract_sha256: null,
      capability_count: 0,
      by_domain: {},
      by_risk: {},
      by_state: {},
      policy: null,
      capabilities: [],
      note: 'No reviewed provider write catalog is configured.',
    };
  }
  const byDomain = {};
  const byRisk = {};
  const byState = {};
  for (const item of catalog.capabilities) {
    increment(byDomain, typeof item.domain === 'string' ? item.domain : 'unknown');
    increment(byRisk, typeof item.risk === 'string' ? item.risk : 'unknown');
    increment(byState, typeof item.state === 'string' ? item.state : 'unknown');
  }
  return {
    catalog_present: true,
    automatic_execution: catalog.defaultPolicy.automaticExecution === true,
    contract_version: typeof catalog.writeContractVersion === 'string'
      ? catalog.writeContractVersion
      : null,
    contract_sha256: /^[0-9a-f]{64}$/.test(catalog.writeContractSha256 ?? '')
      ? catalog.writeContractSha256
      : null,
    capability_count: catalog.capabilities.length,
    by_domain: byDomain,
    by_risk: byRisk,
    by_state: byState,
    policy: {
      requires_exact_plan: catalog.defaultPolicy.requiresExactPlan === true,
      requires_independent_approval:
        catalog.defaultPolicy.requiresIndependentApproval === true,
      single_send: catalog.defaultPolicy.singleSend === true,
      requires_official_readback:
        catalog.defaultPolicy.requiresOfficialReadback === true,
      requires_outcome_recovery:
        catalog.defaultPolicy.requiresOutcomeRecovery === true,
      credentials_in_plan: catalog.defaultPolicy.credentialsInPlan === true,
    },
    capabilities: catalog.capabilities.map((item) => ({
      id: item.id,
      tool_name: item.toolName,
      domain: item.domain,
      action: item.action,
      risk: item.risk,
      reversible: item.reversible,
      sensitive_output: item.sensitiveOutput === true,
      state: item.state,
      contract_version: item.contractVersion ?? null,
    })),
  };
}

function accountKey(sourceAccountId, providerCode) {
  return `${providerCode}:${String(sourceAccountId).toLowerCase()}`;
}

function groupRows(rows, key) {
  const grouped = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const value = key(row);
    if (typeof value !== 'string' || !value) continue;
    const list = grouped.get(value) ?? [];
    list.push(row);
    grouped.set(value, list);
  }
  return grouped;
}

function statusCounts(rows, field) {
  const counts = {};
  for (const row of rows) {
    const status = typeof row?.[field] === 'string'
      ? row[field]
      : 'unknown';
    counts[status] = (counts[status] ?? 0) + integer(row.row_count);
  }
  return counts;
}

function datasetCountsFor(datasets, accountCounts = {}) {
  const core = accountCounts.core ?? {};
  const auxiliary = accountCounts.auxiliary ?? {};
  return Object.fromEntries(datasets.map(({ dataset }) => {
    if (Object.hasOwn(auxiliary, dataset)) {
      return [dataset, integer(auxiliary[dataset])];
    }
    const field = DATASET_COUNT_FIELDS[dataset] ?? dataset;
    return [dataset, Object.hasOwn(core, field) ? integer(core[field]) : 0];
  }));
}

function projectionForRun(row) {
  if (!row) return null;
  return {
    run_id: row.run_id ? String(row.run_id) : null,
    status: row.status ?? null,
    started_at: iso(row.started_at),
    completed_at: iso(row.completed_at),
    page_count: integer(row.page_count),
    request_count: integer(row.request_count),
    record_count: integer(row.record_count),
    failed_count: integer(row.failed_count),
    complete_pagination: row.complete_pagination === true,
    error_code: row.error_code ?? null,
  };
}

function projectionForMaintenance(row) {
  if (!row) return null;
  return {
    maintenance_run_id: row.maintenance_run_id
      ? String(row.maintenance_run_id)
      : null,
    trigger_source: row.trigger_source ?? null,
    status: row.status ?? null,
    started_at: iso(row.started_at),
    completed_at: iso(row.completed_at),
    duration_ms: Number.isSafeInteger(integer(row.duration_ms))
      ? integer(row.duration_ms)
      : null,
    finding_count: integer(row.finding_count),
    collection_failure_count: integer(row.collection_failure_count),
    error_present: row.error_present === true,
  };
}

export function projectWmsCapabilityOverview({
  generatedAt = new Date().toISOString(),
  providers = [],
  manifests = new Map(),
  capabilities = [],
  syncRuns = [],
  maintenanceRuns = [],
  mappings = [],
  authorities = [],
  workOrders = [],
  counts = new Map(),
  catalogRoot = path.join(projectRoot, 'config', 'wms', 'write-capabilities'),
  providerCode = null,
} = {}) {
  if (
    providerCode !== null
    && (
      typeof providerCode !== 'string'
      || !PROVIDER_CODE.test(providerCode)
    )
  ) {
    throw new Error('WMS capability filter provider invalid');
  }
  const capabilitiesByAccount = groupRows(
    capabilities,
    (row) => String(row.source_account_id ?? '').toLowerCase(),
  );
  const syncByAccount = groupRows(
    syncRuns,
    (row) => String(row.source_account_id ?? '').toLowerCase(),
  );
  const mappingByAccount = groupRows(
    mappings,
    (row) => String(row.source_account_id ?? '').toLowerCase(),
  );
  const authorityByAccount = groupRows(
    authorities,
    (row) => String(row.source_account_id ?? '').toLowerCase(),
  );
  const maintenanceByProvider = new Map(
    maintenanceRuns.map((row) => [row.provider_code, row]),
  );
  const workOrdersByProvider = new Map(
    workOrders.map((row) => [
      row.provider_code,
      {
        open_count: integer(row.open_count),
        p0_count: integer(row.p0_count),
        p1_count: integer(row.p1_count),
        p2_count: integer(row.p2_count),
      },
    ]),
  );
  const accountsByProvider = groupRows(
    providers,
    (row) => row.provider_code,
  );
  const providerCodes = [...accountsByProvider.keys()]
    .filter((code) => providerCode === null || code === providerCode)
    .sort();
  if (providerCode !== null && providerCodes.length === 0) {
    throw new Error(`Enabled WMS provider not found: ${providerCode}`);
  }
  return {
    schema_version: 1,
    generated_at: iso(generatedAt),
    read_only: true,
    external_writes_performed: 0,
    provider_count: providerCodes.length,
    providers: providerCodes.map((code) => {
      const providerRows = accountsByProvider.get(code) ?? [];
      const provider = providerRows[0];
      const loaded = manifests.get(code);
      if (!loaded?.manifest || !loaded?.manifestSha256) {
        throw new Error(`Enabled WMS provider manifest missing: ${code}`);
      }
      const { manifest, manifestSha256 } = loaded;
      const datasets = summarizeDatasets(code, manifest);
      const readCapabilities = summarizeReadCapabilities(
        code,
        manifest,
        capabilities.filter((row) => row.provider_code === code),
      );
      const accounts = providerRows.map((row) => {
        const sourceAccountId = String(row.source_account_id).toLowerCase();
        if (!UUID.test(sourceAccountId)) {
          throw new Error(`Enabled WMS source account invalid: ${code}`);
        }
        const key = accountKey(sourceAccountId, code);
        const accountCounts = counts.get(key) ?? {};
        const accountCapabilities = new Map(
          (capabilitiesByAccount.get(sourceAccountId) ?? [])
            .map((item) => [item.capability_code, item.support_status]),
        );
        const latestSync = new Map(
          (syncByAccount.get(sourceAccountId) ?? [])
            .map((item) => [item.dataset, projectionForRun(item)]),
        );
        const syncByDataset = Object.fromEntries(
          datasets.map((dataset) => [
            dataset.dataset,
            latestSync.get(dataset.dataset) ?? null,
          ]),
        );
        const supportedSync = datasets
          .filter((dataset) => dataset.status === 'supported')
          .map((dataset) => syncByDataset[dataset.dataset])
          .filter(Boolean)
          .sort((left, right) => (
            Date.parse(right.started_at ?? 0) - Date.parse(left.started_at ?? 0)
          ));
        const latestSuccess = supportedSync
          .filter((item) => item.status === 'succeeded')
          .sort((left, right) => (
            Date.parse(right.completed_at ?? 0)
            - Date.parse(left.completed_at ?? 0)
          ))[0] ?? null;
        const mappingRows = mappingByAccount.get(sourceAccountId) ?? [];
        const authorityRows = authorityByAccount.get(sourceAccountId) ?? [];
        return {
          source_account_id: sourceAccountId,
          display_name: row.account_display_name ?? null,
          account_enabled: row.account_enabled === true,
          region: row.region ?? null,
          timezone: row.timezone ?? null,
          default_currency: row.default_currency ?? null,
          onboarding_stage: row.onboarding_stage ?? 'not_onboarded',
          recorded_capabilities: Object.fromEntries(
            [...accountCapabilities.entries()]
              .filter(([, status]) => STATUSES.has(status))
              .sort(([left], [right]) => left.localeCompare(right)),
          ),
          current_counts: {
            by_dataset: datasetCountsFor(datasets, accountCounts),
            core: accountCounts.core ?? {},
            auxiliary: accountCounts.auxiliary ?? {},
          },
          mappings: {
            sku_by_status: statusCounts(mappingRows, 'status'),
            sku_pending: mappingRows
              .filter((item) => item.status === 'proposed')
              .reduce((sum, item) => sum + integer(item.row_count), 0),
          },
          inventory_authority: {
            by_status: statusCounts(authorityRows, 'status'),
            pending: authorityRows
              .filter((item) => item.status === 'proposed')
              .reduce((sum, item) => sum + integer(item.row_count), 0),
          },
          sync: {
            latest_status: supportedSync[0]?.status ?? null,
            latest_started_at: supportedSync[0]?.started_at ?? null,
            latest_success_at: latestSuccess?.completed_at ?? null,
            failed_dataset_count: supportedSync.filter(
              (item) => ['failed', 'partial'].includes(item.status),
            ).length,
            by_dataset: syncByDataset,
          },
        };
      });
      const readSummary = { supported: 0, unknown: 0, unsupported: 0 };
      for (const item of readCapabilities) {
        readSummary[item.manifest_status] += 1;
      }
      return {
        provider_code: code,
        display_name:
          provider.provider_display_name ?? manifest.displayName,
        provider_enabled: provider.provider_enabled === true,
        adapter_version: provider.adapter_version ?? manifest.adapterVersion,
        manifest_sha256: manifestSha256,
        registered_manifest_current:
          provider.manifest_sha256 === manifestSha256,
        dataset_count: datasets.length,
        read_summary: readSummary,
        read_capabilities: readCapabilities,
        datasets,
        writes: summarizeWrites(code, catalogRoot),
        accounts,
        maintenance: {
          latest: projectionForMaintenance(
            maintenanceByProvider.get(code) ?? null,
          ),
          open_work_orders: workOrdersByProvider.get(code) ?? {
            open_count: 0,
            p0_count: 0,
            p1_count: 0,
            p2_count: 0,
          },
        },
        external_writes_performed: 0,
      };
    }),
  };
}

async function rowsForAccounts(client, sql, accountIds) {
  if (accountIds.length === 0) return [];
  const result = await client.query(sql, [accountIds]);
  return result.rows;
}

export async function getWmsCapabilityOverview({
  pool,
  providerCode = null,
  providerRoot = path.join(projectRoot, 'config', 'wms', 'providers'),
  catalogRoot = path.join(projectRoot, 'config', 'wms', 'write-capabilities'),
  now = () => new Date(),
} = {}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new Error('WMS capability overview requires PostgreSQL pool');
  }
  if (
    providerCode !== null
    && (
      typeof providerCode !== 'string'
      || !PROVIDER_CODE.test(providerCode)
    )
  ) {
    throw new Error('WMS capability filter provider invalid');
  }
  const loadedProviders = loadValidatedWmsProviders(providerRoot);
  const manifests = new Map(
    loadedProviders.map((item) => [
      item.manifest.providerCode,
      {
        manifest: item.manifest,
        manifestSha256: item.manifestSha256,
      },
    ]),
  );
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const providers = await client.query(
      `SELECT p.provider_code,
              p.display_name AS provider_display_name,
              p.adapter_version,
              p.manifest_sha256,
              p.enabled AS provider_enabled,
              a.source_account_id::text,
              a.display_name AS account_display_name,
              a.enabled AS account_enabled,
              a.region,
              a.timezone,
              a.default_currency,
              COALESCE(o.stage, 'not_onboarded') AS onboarding_stage
         FROM wms.provider p
         JOIN wms.source_account a ON a.provider_code = p.provider_code
         LEFT JOIN LATERAL (
           SELECT stage
             FROM wms.provider_onboarding onboarding
            WHERE onboarding.provider_code = p.provider_code
            ORDER BY onboarding.updated_at DESC,
                     onboarding.onboarding_id DESC
            LIMIT 1
         ) o ON true
        WHERE p.enabled = true
          AND ($1::text IS NULL OR p.provider_code = $1)
        ORDER BY p.provider_code, a.created_at, a.source_account_id`,
      [providerCode],
    );
    if (providers.rows.length === 0 && providerCode !== null) {
      throw new Error(`Enabled WMS provider not found: ${providerCode}`);
    }
    const accountIds = [...new Set(
      providers.rows.map((row) => String(row.source_account_id).toLowerCase()),
    )];
    const providerCodes = [...new Set(
      providers.rows.map((row) => row.provider_code),
    )];
    const capabilities = await rowsForAccounts(
      client,
      `SELECT source_account_id::text,
              capability_code,
              support_status,
              delivery_mode,
              verified_at,
              updated_at
         FROM wms.provider_capability
        WHERE source_account_id = ANY($1::uuid[])
        ORDER BY source_account_id, capability_code`,
      accountIds,
    );
    const syncRuns = await rowsForAccounts(
      client,
      `SELECT DISTINCT ON (source_account_id, dataset)
              source_account_id::text,
              dataset,
              run_id::text,
              status,
              started_at,
              completed_at,
              page_count,
              request_count,
              record_count,
              failed_count,
              complete_pagination,
              error_code
         FROM wms.sync_run
        WHERE source_account_id = ANY($1::uuid[])
          AND sync_mode = 'full'
        ORDER BY source_account_id, dataset,
                 started_at DESC, run_id::text DESC`,
      accountIds,
    );
    const mappings = await rowsForAccounts(
      client,
      `SELECT source_account_id::text,
              status,
              count(*)::int AS row_count
         FROM wms.channel_catalog_mapping
        WHERE source_account_id = ANY($1::uuid[])
        GROUP BY source_account_id, status
        ORDER BY source_account_id, status`,
      accountIds,
    );
    const authorities = await rowsForAccounts(
      client,
      `SELECT source_account_id::text,
              status,
              count(*)::int AS row_count
         FROM wms.inventory_authority
        WHERE source_account_id = ANY($1::uuid[])
        GROUP BY source_account_id, status
        ORDER BY source_account_id, status`,
      accountIds,
    );
    const maintenanceRuns = providerCodes.length === 0 ? [] : (
      await client.query(
        `SELECT DISTINCT ON (
                  COALESCE(NULLIF(health_summary->>'providerCode', ''),
                           'boostware')
                )
                COALESCE(NULLIF(health_summary->>'providerCode', ''),
                         'boostware') AS provider_code,
                maintenance_run_id::text,
                trigger_source,
                status,
                started_at,
                completed_at,
                duration_ms,
                COALESCE(
                  (health_summary->>'findingCount')::int, 0
                ) AS finding_count,
                COALESCE(
                  (collection_summary->>'failureCount')::int, 0
                ) AS collection_failure_count,
                error_summary IS NOT NULL AS error_present
           FROM wms.maintenance_run
          WHERE COALESCE(NULLIF(health_summary->>'providerCode', ''),
                         'boostware') = ANY($1::text[])
          ORDER BY
            COALESCE(NULLIF(health_summary->>'providerCode', ''),
                     'boostware'),
            started_at DESC, maintenance_run_id::text DESC`,
        [providerCodes],
      )
    ).rows;
    const workOrders = providerCodes.length === 0 ? [] : (
      await client.query(
        `SELECT COALESCE(
                  NULLIF(evidence->>'wmsProviderCode', ''),
                  'boostware'
                ) AS provider_code,
                count(*)::int AS open_count,
                count(*) FILTER (WHERE severity = 'P0')::int AS p0_count,
                count(*) FILTER (WHERE severity = 'P1')::int AS p1_count,
                count(*) FILTER (WHERE severity = 'P2')::int AS p2_count
           FROM ops.work_order
          WHERE status NOT IN ('resolved', 'closed')
            AND evidence->>'maintenanceDomain' = 'wms'
          GROUP BY 1
          ORDER BY 1`,
      )
    ).rows.filter((row) => providerCodes.includes(row.provider_code));
    const counts = new Map();
    for (const provider of providers.rows) {
      const core = await client.query(CORE_COUNT_SQL, [
        provider.source_account_id,
        provider.provider_code,
      ]);
      const auxiliary = await client.query(AUXILIARY_COUNT_SQL, [
        provider.source_account_id,
        provider.provider_code,
      ]);
      counts.set(
        accountKey(provider.source_account_id, provider.provider_code),
        {
          core: Object.fromEntries(
            Object.entries(core.rows[0] ?? {})
              .map(([key, value]) => [key, integer(value)])
              .sort(([left], [right]) => left.localeCompare(right)),
          ),
          auxiliary: Object.fromEntries(
            auxiliary.rows.map((row) => [
              String(row.dataset),
              integer(row.rows),
            ]),
          ),
        },
      );
    }
    await client.query('COMMIT');
    return projectWmsCapabilityOverview({
      generatedAt: now().toISOString(),
      providers: providers.rows,
      manifests,
      capabilities: capabilities.map((row) => ({
        capability_code: row.capability_code,
        source_account_id: row.source_account_id,
        support_status: row.support_status,
        delivery_mode: row.delivery_mode,
        verified_at: row.verified_at,
        updated_at: row.updated_at,
        provider_code: providerCodes.find((code) => (
          providers.rows.some(
            (provider) => provider.provider_code === code
              && String(provider.source_account_id).toLowerCase()
                === String(row.source_account_id).toLowerCase(),
          )
        )),
      })),
      syncRuns,
      maintenanceRuns,
      mappings,
      authorities,
      workOrders,
      counts,
      catalogRoot,
      providerCode,
    });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve original failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export const wmsCapabilityOverviewInternals = Object.freeze({
  CORE_COUNT_SQL,
  AUXILIARY_COUNT_SQL,
  SAFE_CAPABILITY_FIELDS,
  CAPABILITY_BLOCKERS,
});
