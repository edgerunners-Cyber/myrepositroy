import crypto from 'node:crypto';
import { getPool } from '../postgres.mjs';
import { idsToRefresh } from './core/detail-refresh-policy.mjs';
import {
  WMS_DETAIL_DATASETS,
  WMS_RECONCILIATION_KINDS,
  WMS_SNAPSHOT_DATASETS,
  collectWmsData,
  compactWmsFailure,
  findEnabledWmsContext,
  reconcileWmsData,
} from './operations.mjs';
import { auditWmsConnectionCoverage } from './core/connection-coverage.mjs';
import { WmsMappingService } from './core/mapping-service.mjs';
import { createWmsRuntime } from './runtime.mjs';

export const WMS_MAINTENANCE_DOMAIN = 'wms';
export const WMS_MAINTENANCE_FAILURE_KEY = 'wms_maintenance_failure';
export const WMS_STALE_RUN_MAX_AGE_MS = 30 * 60 * 1000;

export const WMS_FRESHNESS_SLA_MINUTES = Object.freeze({
  merchant: 1440,
  warehouse: 1440,
  product: 60,
  inventory_balance: 60,
  asn: 60,
  outbound_order: 60,
  return_order: 60,
  stock_movement: 1440,
  turnover_stat: 1440,
  supplier: 1440,
  purchase_order: 1440,
});

export const WMS_ROOT_DATASETS = Object.freeze([
  {
    dataset: 'asn',
    observationTable: 'wms.inbound_order_observation',
    currentView: 'wms.inbound_order_current_v1',
    keyColumn: 'external_asn_id',
  },
  {
    dataset: 'warehouse',
    observationTable: 'wms.warehouse_source_record',
    currentView: 'wms.warehouse_current_v1',
    keyColumn: 'external_warehouse_id',
  },
  {
    dataset: 'outbound_order',
    observationTable: 'wms.outbound_order_observation',
    currentView: 'wms.outbound_order_current_v1',
    keyColumn: 'external_order_id',
  },
  {
    dataset: 'package',
    observationTable: 'wms.shipment_package_observation',
    currentView: 'wms.shipment_package_current_v1',
    keyColumn: 'external_package_id',
  },
  {
    dataset: 'return',
    observationTable: 'wms.return_order_observation',
    currentView: 'wms.return_order_current_v1',
    keyColumn: 'external_return_id',
  },
]);

function providerScopedKey(providerCode, baseKey) {
  return providerCode === 'boostware'
    ? baseKey
    : `wms:${providerCode}:${baseKey}`;
}

export function resolveWmsMaintenanceProfile(providerCode, manifest) {
  if (
    typeof providerCode !== 'string'
    || !/^[a-z][a-z0-9_]{1,63}$/.test(providerCode)
    || !manifest
    || !manifest.datasets
    || typeof manifest.datasets !== 'object'
  ) {
    throw new Error('WMS maintenance provider profile invalid');
  }
  const snapshotDatasets = Object.freeze(
    Object.keys(manifest.datasets)
      .filter(
        (dataset) => manifest.capabilities?.[dataset] !== 'unsupported',
      )
      .sort(),
  );
  if (snapshotDatasets.length === 0) {
    throw new Error('WMS maintenance provider has no datasets');
  }
  const boostware = providerCode === 'boostware';
  const inventoryOnly = !manifest.datasets.outbound_order
    && !manifest.datasets.return_order
    && !manifest.datasets.asn;
  return Object.freeze({
    providerCode,
    snapshotDatasets,
    detailDatasets: Object.freeze(
      boostware ? [...WMS_DETAIL_DATASETS] : [],
    ),
    rootDatasets: Object.freeze(
      boostware ? [...WMS_ROOT_DATASETS] : [],
    ),
    reconciliationKinds: Object.freeze(
      inventoryOnly
        ? ['inventory']
        : [...WMS_RECONCILIATION_KINDS],
    ),
    detailBatchLimit: boostware ? 96 : null,
    detailCatchupRounds: boostware ? 1 : 0,
    proposeSkuMappings: true,
    proposeOrderLinks: Boolean(manifest.datasets.outbound_order),
    proposePackageLinks: boostware,
  });
}

function dateInSingapore(instant = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const byType = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function shiftDate(date, days) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function buildWmsDatasetQueries(providerCode, now = new Date()) {
  if (providerCode !== 'miaoshou_erp') return {};
  const today = dateInSingapore(now);
  const windowStart = shiftDate(today, -30);
  return {
    turnover_stat: {
      gmtStart: windowStart,
      gmtEnd: today,
    },
    sales_stat: {
      gmtStart: windowStart,
      gmtEnd: today,
    },
    order_stat_item: {
      dtStart: windowStart,
      dtEnd: today,
      currency: 'SGD',
      dimension: 'sku',
    },
    after_sales_return: {
      platform: 'tiktok',
      gmtStartFrom: windowStart,
      gmtStartTo: today,
    },
  };
}

function timestamp(value) {
  if (!value) return null;
  const parsed = Date.parse(value instanceof Date ? value.toISOString() : value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function recoverStaleWmsMaintenanceRuns(
  pool,
  now = new Date(),
) {
  const cutoff = new Date(now.getTime() - WMS_STALE_RUN_MAX_AGE_MS);
  const result = await pool.query(
    `UPDATE wms.maintenance_run
        SET status = 'failed',
            completed_at = $1,
            duration_ms = LEAST(
              2147483647,
              GREATEST(
                0,
                FLOOR(
                  EXTRACT(EPOCH FROM ($1::timestamptz - started_at)) * 1000
                )
              )
            )::integer,
            error_summary = 'WMS_MAINTENANCE_STALE_RECOVERY'
      WHERE status = 'running'
        AND started_at < $2
      RETURNING maintenance_run_id::text,
                trigger_source,
                started_at,
                error_summary`,
    [now, cutoff],
  );
  return result.rows.map((row) => ({
    maintenance_run_id: row.maintenance_run_id,
    trigger_source: row.trigger_source,
    started_at: row.started_at,
    error_summary: row.error_summary,
  }));
}

function finding(spec, providerCode = 'boostware') {
  return {
    ...spec,
    evidence: {
      maintenanceDomain: WMS_MAINTENANCE_DOMAIN,
      wmsProviderCode: providerCode,
      ...spec.evidence,
    },
  };
}

export function buildWmsMaintenanceFailureFinding(
  errorCode,
  { providerCode = 'boostware' } = {},
) {
  return finding({
    dedupeKey: providerScopedKey(
      providerCode,
      WMS_MAINTENANCE_FAILURE_KEY,
    ),
    severity: 'P1',
    category: 'run_failure',
    streamKey: null,
    title: 'WMS 自动维护任务失败',
    summary: `maintenance_error=${errorCode ?? 'null'}`,
    evidence: {
      signal: 'maintenance_failure',
      errorCode: errorCode ?? null,
    },
  }, providerCode);
}

export function buildWmsFindings({
  now = new Date(),
  providerCode = 'boostware',
  snapshotDatasets = WMS_SNAPSHOT_DATASETS,
  rootDatasets = WMS_ROOT_DATASETS,
  reconciliationKinds = WMS_RECONCILIATION_KINDS,
  fullSnapshots = [],
  detailBacklogs = [],
  rootConsistency = [],
  reconciliations = [],
  collectionFailures = [],
  reconciliationFailures = [],
  sourceIssues = [],
}) {
  const active = new Map();
  const put = (item) => {
    const scoped = finding({
      ...item,
      dedupeKey: providerScopedKey(providerCode, item.dedupeKey),
    }, providerCode);
    active.set(scoped.dedupeKey, scoped);
  };
  const snapshotsByDataset = new Map(
    fullSnapshots.map((row) => [row.dataset, row]),
  );

  for (const dataset of snapshotDatasets) {
    const latest = snapshotsByDataset.get(dataset) ?? null;
    const failed =
      latest?.status === 'failed' ||
      latest?.status === 'partial';
    if (failed) {
      const status = latest.status === 'partial' ? 'partial' : 'failed';
      put({
        dedupeKey: `wms_snapshot_failure:${dataset}`,
        severity: status === 'failed' ? 'P1' : 'P2',
        category: 'run_failure',
        streamKey: null,
        title: `WMS 全量同步${status === 'failed' ? '失败' : '部分失败'}: ${dataset}`,
        summary:
          `dataset=${dataset}; status=${status}; ` +
          `error=${latest.error_code ?? 'null'}`,
        evidence: {
          signal: 'snapshot_failure',
          dataset,
          runId: latest.run_id ?? null,
          status,
          errorCode: latest.error_code ?? null,
          completedAt: latest.completed_at ?? null,
        },
      });
    }

    const slaMinutes = WMS_FRESHNESS_SLA_MINUTES[dataset] ?? 1440;
    const lastSuccessAt = timestamp(latest?.last_success_at);
    const ageSeconds = lastSuccessAt === null
      ? null
      : Math.max(0, Math.floor((now.getTime() - lastSuccessAt) / 1000));
    if (ageSeconds === null || ageSeconds > slaMinutes * 60) {
      put({
        dedupeKey: `wms_freshness:${dataset}`,
        severity: ageSeconds === null ? 'P1' : 'P2',
        category: 'freshness',
        streamKey: null,
        title:
          ageSeconds === null
            ? `WMS 数据从未成功同步: ${dataset}`
            : `WMS 数据超过时效: ${dataset}`,
        summary:
          `dataset=${dataset}; age_seconds=${ageSeconds ?? 'null'}; ` +
          `sla_seconds=${slaMinutes * 60}; ` +
          `last_success_at=${latest?.last_success_at ?? 'null'}`,
        evidence: {
          signal: 'freshness',
          dataset,
          ageSeconds,
          slaSeconds: slaMinutes * 60,
          lastSuccessAt: latest?.last_success_at ?? null,
        },
      });
    }
  }

  for (const item of detailBacklogs) {
    if (!Number.isSafeInteger(item.pending) || item.pending <= 0) continue;
    put({
      dedupeKey: `wms_detail_backlog:${item.dataset}`,
      severity: 'P2',
      category: 'integrity',
      streamKey: null,
      title: `WMS 详情补数未清空: ${item.dataset}`,
      summary: `dataset=${item.dataset}; pending=${item.pending}`,
      evidence: {
        signal: 'detail_backlog',
        dataset: item.dataset,
        pending: item.pending,
      },
    });
  }

  for (const root of rootDatasets) {
    const item = rootConsistency.find((row) => row.dataset === root.dataset);
    const missing = Number(item?.missing_from_current ?? 0);
    const absent = Number(item?.absent_from_observations ?? 0);
    if (!item || (missing === 0 && absent === 0)) continue;
    put({
      dedupeKey: `wms_root_consistency:${root.dataset}`,
      severity: !item ? 'P1' : 'P1',
      category: 'integrity',
      streamKey: null,
      title: `WMS 根集合不一致: ${root.dataset}`,
      summary:
        `dataset=${root.dataset}; missing_from_current=${missing}; ` +
        `absent_from_observations=${absent}`,
      evidence: {
        signal: 'root_consistency',
        dataset: root.dataset,
        observationRoots: Number(item?.observation_roots ?? 0),
        currentRoots: Number(item?.current_roots ?? 0),
        missingFromCurrent: missing,
        absentFromObservations: absent,
      },
    });
  }

  const reconciliationByKind = new Map(
    reconciliations.map((row) => [row.reconciliation_kind, row]),
  );
  for (const kind of reconciliationKinds) {
    const latest = reconciliationByKind.get(kind);
    if (latest?.status === 'succeeded') continue;
    put({
      dedupeKey: `wms_reconciliation_failure:${kind}`,
      severity: latest?.status === 'partial' ? 'P2' : 'P1',
      category: 'integrity',
      streamKey: null,
      title:
        latest
          ? `WMS 对账${latest.status === 'partial' ? '部分失败' : '失败'}: ${kind}`
          : `WMS 对账从未成功: ${kind}`,
      summary:
        `kind=${kind}; status=${latest?.status ?? 'missing'}; ` +
        `error=${latest?.error_summary ?? 'null'}`,
      evidence: {
        signal: 'reconciliation_failure',
        kind,
        runId: latest?.reconciliation_run_id ?? null,
        status: latest?.status ?? 'missing',
        completedAt: latest?.completed_at ?? null,
      },
    });
  }

  for (const failure of collectionFailures) {
    if (failure.phase !== 'snapshot') continue;
    put({
      dedupeKey: `wms_snapshot_failure:${failure.dataset}`,
      severity: 'P1',
      category: 'run_failure',
      streamKey: null,
      title: `WMS 全量同步失败: ${failure.dataset}`,
      summary: `dataset=${failure.dataset}; error=${failure.code}`,
      evidence: {
        signal: 'snapshot_failure',
        dataset: failure.dataset,
        status: 'failed',
        errorCode: failure.code,
      },
    });
  }

  for (const failure of reconciliationFailures) {
    put({
      dedupeKey: `wms_reconciliation_failure:${failure.kind}`,
      severity: 'P1',
      category: 'integrity',
      streamKey: null,
      title: `WMS 对账失败: ${failure.kind}`,
      summary: `kind=${failure.kind}; error=${failure.code}`,
      evidence: {
        signal: 'reconciliation_failure',
        kind: failure.kind,
        status: 'failed',
        errorCode: failure.code,
      },
    });
  }

  for (const issue of sourceIssues) {
    const fatal = issue.severity === 'fatal';
    put({
      dedupeKey:
        `wms_source_issue:${issue.dataset}:${issue.rule_code}`,
      severity: fatal ? 'P1' : 'P2',
      category: 'integrity',
      streamKey: null,
      title: `WMS 来源数据问题: ${issue.dataset}`,
      summary:
        `rule=${issue.rule_code}; severity=${issue.severity}; ` +
        `rows=${Number(issue.row_count ?? 0)}`,
      evidence: {
        signal: 'source_issue',
        dataset: issue.dataset,
        ruleCode: issue.rule_code,
        issueSeverity: issue.severity,
        rowCount: Number(issue.row_count ?? 0),
      },
    });
  }

  return [...active.values()].sort(
    (left, right) =>
      left.severity.localeCompare(right.severity) ||
      left.dedupeKey.localeCompare(right.dedupeKey),
  );
}

async function upsertWorkOrder(client, spec) {
  const existing = await client.query(
    `SELECT work_order_id, status
       FROM ops.work_order
      WHERE dedupe_key = $1`,
    [spec.dedupeKey],
  );
  if (existing.rowCount === 0) {
    await client.query(
      `INSERT INTO ops.work_order (
         dedupe_key, severity, category, stream_key, title, summary,
         evidence, status, detected_at, last_seen_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'open', now(), now())`,
      [
        spec.dedupeKey,
        spec.severity,
        spec.category,
        spec.streamKey ?? null,
        spec.title,
        spec.summary,
        JSON.stringify(spec.evidence ?? {}),
      ],
    );
    return 'inserted';
  }
  const reopening = ['resolved', 'closed'].includes(existing.rows[0].status);
  await client.query(
    `UPDATE ops.work_order
        SET severity = $2,
            category = $3,
            stream_key = $4,
            title = $5,
            summary = $6,
            evidence = $7::jsonb,
            status = CASE WHEN $8 THEN 'open' ELSE status END,
            resolved_at = CASE WHEN $8 THEN NULL ELSE resolved_at END,
            resolution = CASE WHEN $8 THEN NULL ELSE resolution END,
            last_seen_at = now(),
            occurrence_count = occurrence_count + CASE WHEN $8 THEN 1 ELSE 0 END
      WHERE dedupe_key = $1`,
    [
      spec.dedupeKey,
      spec.severity,
      spec.category,
      spec.streamKey ?? null,
      spec.title,
      spec.summary,
      JSON.stringify(spec.evidence ?? {}),
      reopening,
    ],
  );
  return reopening ? 'reopened' : 'updated';
}

export async function syncWmsWorkOrders(
  client,
  findings,
  { providerCode = 'boostware' } = {},
) {
  const activeKeys = new Set();
  const actions = {
    inserted: 0,
    reopened: 0,
    updated: 0,
    resolved: 0,
  };
  for (const item of findings) {
    activeKeys.add(item.dedupeKey);
    actions[await upsertWorkOrder(client, item)] += 1;
  }
  const existing = await client.query(
    `SELECT dedupe_key
       FROM ops.work_order
      WHERE status NOT IN ('resolved', 'closed')
        AND evidence->>'maintenanceDomain' = $1
        AND COALESCE(evidence->>'wmsProviderCode', $2) = $2`,
    [WMS_MAINTENANCE_DOMAIN, providerCode],
  );
  for (const order of existing.rows) {
    if (activeKeys.has(order.dedupe_key)) continue;
    await client.query(
      `UPDATE ops.work_order
          SET status = 'resolved',
              resolved_at = COALESCE(resolved_at, now()),
              resolution = $2,
              last_seen_at = now()
        WHERE dedupe_key = $1
          AND status NOT IN ('resolved', 'closed')`,
      [
        order.dedupe_key,
        'WMS maintenance no longer observes this condition.',
      ],
    );
    actions.resolved += 1;
  }
  return actions;
}

async function loadFullSnapshots(pool, sourceAccountId, datasets) {
  const result = await pool.query(
    `SELECT requested.dataset,
            latest.run_id::text,
            latest.status,
            latest.completed_at,
            latest.complete_pagination,
            latest.error_code,
            success.last_success_at
       FROM unnest($2::text[]) AS requested(dataset)
       LEFT JOIN LATERAL (
         SELECT run_id, status, completed_at, complete_pagination, error_code
           FROM wms.sync_run
          WHERE source_account_id = $1
            AND dataset = requested.dataset
            AND sync_mode = 'full'
          ORDER BY started_at DESC, run_id::text DESC
          LIMIT 1
       ) latest ON true
       LEFT JOIN LATERAL (
         SELECT completed_at AS last_success_at
           FROM wms.sync_run
          WHERE source_account_id = $1
            AND dataset = requested.dataset
            AND sync_mode = 'full'
            AND status = 'succeeded'
          ORDER BY started_at DESC, run_id::text DESC
          LIMIT 1
       ) success ON true
      ORDER BY requested.dataset`,
    [sourceAccountId, datasets],
  );
  return result.rows;
}

async function loadDetailBacklogs(pool, sourceAccountId, datasets) {
  const output = [];
  for (const dataset of datasets) {
    const ids = await idsToRefresh(pool, sourceAccountId, dataset);
    output.push({ dataset, pending: ids.length });
  }
  return output;
}

async function loadRootConsistency(pool, sourceAccountId, definitions) {
  const output = [];
  for (const definition of definitions) {
    const result = await pool.query(
      `WITH observed_roots AS (
         SELECT DISTINCT ${definition.keyColumn} AS root_id
           FROM ${definition.observationTable}
          WHERE source_account_id = $1
       ),
       current_roots AS (
         SELECT DISTINCT ${definition.keyColumn} AS root_id
           FROM ${definition.currentView}
          WHERE source_account_id = $1
       )
       SELECT
         (SELECT count(*)::int FROM observed_roots) AS observation_roots,
         (SELECT count(*)::int FROM current_roots) AS current_roots,
         (SELECT count(*)::int
            FROM (
              SELECT root_id FROM observed_roots
              EXCEPT
              SELECT root_id FROM current_roots
            ) AS missing_from_current) AS missing_from_current,
         (SELECT count(*)::int
            FROM (
              SELECT root_id FROM current_roots
              EXCEPT
              SELECT root_id FROM observed_roots
            ) AS absent_from_observations) AS absent_from_observations`,
      [sourceAccountId],
    );
    output.push({ dataset: definition.dataset, ...result.rows[0] });
  }
  return output;
}

async function loadLatestReconciliations(
  pool,
  { shopId, sourceAccountId },
  kinds,
) {
  const result = await pool.query(
    `SELECT reconciliation_run_id::text, reconciliation_kind, status,
            matched_count, difference_count, unmatched_count,
            started_at, completed_at, error_summary
       FROM (
         SELECT DISTINCT ON (reconciliation_kind)
                reconciliation_run_id, reconciliation_kind, status,
                matched_count, difference_count, unmatched_count,
                started_at, completed_at, error_summary
           FROM wms.reconciliation_run
          WHERE shop_id = $1
            AND source_account_id = $2
            AND reconciliation_kind = ANY($3::text[])
          ORDER BY reconciliation_kind, started_at DESC,
                   reconciliation_run_id::text DESC
       ) latest
      ORDER BY reconciliation_kind`,
    [shopId, sourceAccountId, kinds],
  );
  return result.rows;
}

async function loadOpenSourceIssues(pool, sourceAccountId) {
  const result = await pool.query(
    `SELECT dataset,
            rule_code,
            severity,
            count(*)::int AS row_count
       FROM wms.source_issue
      WHERE source_account_id = $1
        AND status = 'open'
        AND severity IN ('error', 'fatal')
      GROUP BY dataset, rule_code, severity
      ORDER BY severity, dataset, rule_code`,
    [sourceAccountId],
  );
  return result.rows;
}

async function loadHealth(
  pool,
  binding,
  profile,
  { now, collection, reconciliation },
) {
  const [
    fullSnapshots,
    detailBacklogs,
    rootConsistency,
    reconciliations,
    sourceIssues,
  ] =
    await Promise.all([
      loadFullSnapshots(
        pool,
        binding.sourceAccountId,
        profile.snapshotDatasets,
      ),
      loadDetailBacklogs(
        pool,
        binding.sourceAccountId,
        profile.detailDatasets,
      ),
      loadRootConsistency(
        pool,
        binding.sourceAccountId,
        profile.rootDatasets,
      ),
      loadLatestReconciliations(
        pool,
        binding,
        profile.reconciliationKinds,
      ),
      loadOpenSourceIssues(pool, binding.sourceAccountId),
    ]);
  const findings = buildWmsFindings({
    now,
    providerCode: profile.providerCode,
    snapshotDatasets: profile.snapshotDatasets,
    rootDatasets: profile.rootDatasets,
    reconciliationKinds: profile.reconciliationKinds,
    fullSnapshots,
    detailBacklogs,
    rootConsistency,
    reconciliations,
    collectionFailures: collection.failures,
    reconciliationFailures: reconciliation.failures,
    sourceIssues,
  });
  return {
    fullSnapshots,
    detailBacklogs,
    rootConsistency,
    reconciliations,
    findings,
    summary: {
      findingCount: findings.length,
      bySeverity: findings.reduce((counts, item) => {
        counts[item.severity] = (counts[item.severity] ?? 0) + 1;
        return counts;
      }, {}),
      detailBacklog: detailBacklogs.reduce(
        (sum, item) => sum + item.pending,
        0,
      ),
      rootMismatchDatasets: rootConsistency.filter(
        (item) =>
          Number(item.missing_from_current ?? 0) > 0 ||
          Number(item.absent_from_observations ?? 0) > 0,
      ).length,
      reconciliationDifferenceCount: reconciliations.reduce(
        (sum, item) => sum + Number(item.difference_count ?? 0),
        0,
      ),
      reconciliationUnmatchedCount: reconciliations.reduce(
        (sum, item) => sum + Number(item.unmatched_count ?? 0),
        0,
      ),
    },
  };
}

export async function listEnabledWmsMaintenanceProviders(pool) {
  const result = await pool.query(
    `SELECT DISTINCT a.provider_code
       FROM wms.source_account a
       JOIN wms.provider p ON p.provider_code = a.provider_code
      WHERE a.enabled = true
        AND p.enabled = true
      ORDER BY a.provider_code`,
  );
  return result.rows
    .map((row) => row.provider_code)
    .filter((value) => typeof value === 'string' && value.length > 0);
}

export async function collectWmsMaintenanceData({
  profile,
  collect,
  baseOptions,
}) {
  const collection = await collect({
    ...baseOptions,
    datasets: profile.snapshotDatasets,
    detailDatasets: profile.detailDatasets,
    refreshDetails: profile.detailDatasets.length > 0,
    detailLimit: profile.detailBatchLimit,
    runSnapshots: true,
  });
  if (
    !collection.ok
    || profile.detailBatchLimit === null
    || collection.detail_count < profile.detailBatchLimit
  ) {
    return collection;
  }
  let merged = collection;
  for (let round = 0; round < profile.detailCatchupRounds; round += 1) {
    const followUp = await collect({
      ...baseOptions,
      datasets: profile.snapshotDatasets,
      detailDatasets: profile.detailDatasets,
      refreshDetails: true,
      detailLimit: profile.detailBatchLimit,
      runSnapshots: false,
    });
    merged = {
      ...merged,
      ok: merged.ok && followUp.ok,
      collected_at: followUp.collected_at,
      detail_count: merged.detail_count + followUp.detail_count,
      detail_summary: {
        created: merged.detail_summary.created + followUp.detail_summary.created,
        updated: merged.detail_summary.updated + followUp.detail_summary.updated,
        unchanged:
          merged.detail_summary.unchanged + followUp.detail_summary.unchanged,
        failed: merged.detail_summary.failed + followUp.detail_summary.failed,
      },
      failures: [...merged.failures, ...followUp.failures],
      skips: [...merged.skips, ...followUp.skips],
    };
    if (
      !followUp.ok
      || followUp.detail_count < profile.detailBatchLimit
    ) {
      break;
    }
  }
  return merged;
}

export async function runWmsMaintenanceForProvider({
  pool = getPool(),
  providerCode = 'boostware',
  sourceAccountId = null,
  triggerSource = 'manual',
  maxAgeMinutes = null,
  requestedConcurrency = null,
} = {}) {
  const maintenanceRunId = crypto.randomUUID();
  const started = new Date();
  const recoveredStaleRuns = await recoverStaleWmsMaintenanceRuns(
    pool,
    started,
  );
  await pool.query(
    `INSERT INTO wms.maintenance_run (
       maintenance_run_id, trigger_source, status, started_at
     ) VALUES ($1, $2, 'running', $3)`,
    [maintenanceRunId, triggerSource, started],
  );
  let binding = null;
  try {
    binding = await findEnabledWmsContext(pool, {
      providerCode,
      sourceAccountId,
    });
    const runtime = createWmsRuntime({
      pool,
      providerCode: binding.providerCode,
    });
    const profile = resolveWmsMaintenanceProfile(
      binding.providerCode,
      runtime.manifest,
    );
    const collection = await collectWmsMaintenanceData({
      profile,
      collect: collectWmsData,
      baseOptions: {
        pool,
        runtime,
        sourceAccountId: binding.sourceAccountId,
        datasetQueries: buildWmsDatasetQueries(
          binding.providerCode,
          started,
        ),
        requestedConcurrency,
      },
    });
    const mappingService = new WmsMappingService({ pool });
    const [
      skuCandidates,
      orderCandidates,
      packageCandidates,
      coverage,
      reconciliation,
    ] = await Promise.all([
      profile.proposeSkuMappings
        ? mappingService.proposeExactSkuMappings(binding)
        : Promise.resolve([]),
      profile.proposeOrderLinks
        ? mappingService.proposeExactOrderLinks(binding)
        : Promise.resolve([]),
      profile.proposePackageLinks
        ? mappingService.proposeExactPackageLinks(binding)
        : Promise.resolve([]),
      auditWmsConnectionCoverage({ pool, ...binding }),
      reconcileWmsData({
        pool,
        ...binding,
        kinds: profile.reconciliationKinds,
        maxAgeMinutes,
      }),
    ]);
    const completed = new Date();
    const health = await loadHealth(pool, binding, profile, {
      now: completed,
      collection,
      reconciliation,
    });
    const client = await pool.connect();
    let workOrders;
    try {
      await client.query('BEGIN');
      workOrders = await syncWmsWorkOrders(client, health.findings, {
        providerCode: binding.providerCode,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const status =
      collection.ok &&
      reconciliation.ok
        ? 'succeeded'
        : 'partial';
    const summary = {
      collection: {
        ok: collection.ok,
        concurrency: collection.concurrency,
        snapshotCount: collection.snapshots.length,
        detailCount: collection.detail_count,
        backfilledCount: collection.snapshots.reduce(
          (sum, item) => sum + Number(item.backfilledCount ?? 0),
          0,
        ),
        failureCount: collection.failures.length,
      },
      mapping: {
        skuProposedCount: skuCandidates.length,
        orderProposedCount: orderCandidates.length,
        packageProposedCount: packageCandidates.length,
        backfilledCount: collection.snapshots.reduce(
          (sum, item) => sum + Number(item.backfilledCount ?? 0),
          0,
        ),
        coverage,
      },
      reconciliation: {
        ok: reconciliation.ok,
        runCount: reconciliation.runs.length,
        failureCount: reconciliation.failures.length,
      },
      health: health.summary,
      workOrders,
      recoveredStaleRuns,
    };
    await pool.query(
      `UPDATE wms.maintenance_run
          SET status = $2,
              completed_at = $3,
              duration_ms = $4,
              collection_summary = $5::jsonb,
              reconciliation_summary = $6::jsonb,
              health_summary = $7::jsonb,
              mapping_summary = $8::jsonb
        WHERE maintenance_run_id = $1`,
      [
        maintenanceRunId,
        status,
        completed,
        completed.getTime() - started.getTime(),
        JSON.stringify(summary.collection),
        JSON.stringify(summary.reconciliation),
        JSON.stringify({
          ...summary.health,
          providerCode: binding.providerCode,
          sourceAccountId: binding.sourceAccountId,
          workOrders,
          recoveredStaleRuns,
        }),
        JSON.stringify(summary.mapping),
      ],
    );
    return {
      ok: status === 'succeeded',
      maintenance_run_id: maintenanceRunId,
      provider_code: binding.providerCode,
      source_account_id: binding.sourceAccountId,
      trigger_source: triggerSource,
      status,
      started_at: started.toISOString(),
      completed_at: completed.toISOString(),
      duration_ms: completed.getTime() - started.getTime(),
      ...summary,
      findings: health.findings,
    };
  } catch (error) {
    const completed = new Date();
    const failure = compactWmsFailure(error, 'WMS_MAINTENANCE_FAILED');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE wms.maintenance_run
            SET status = 'failed',
                completed_at = $2,
                duration_ms = $3,
                error_summary = $4,
                health_summary = health_summary || $5::jsonb
          WHERE maintenance_run_id = $1`,
        [
          maintenanceRunId,
          completed,
          completed.getTime() - started.getTime(),
          failure.code,
          JSON.stringify({
            providerCode,
            ...(binding?.sourceAccountId ?? sourceAccountId
              ? {
                  sourceAccountId:
                    binding?.sourceAccountId ?? sourceAccountId,
                }
              : {}),
          }),
        ],
      );
      await upsertWorkOrder(
        client,
        buildWmsMaintenanceFailureFinding(failure.code, {
          providerCode,
        }),
      );
      await client.query('COMMIT');
    } catch (persistenceError) {
      await client.query('ROLLBACK');
      const persistenceFailure = compactWmsFailure(
        persistenceError,
        'WMS_MAINTENANCE_FAILURE_PERSIST_FAILED',
      );
      const combined = new Error(
        `${failure.message}; failure persistence: ${persistenceFailure.code}`,
      );
      combined.code = failure.code;
      throw combined;
    } finally {
      client.release();
    }
    const wrapped = new Error(failure.message);
    wrapped.code = failure.code;
    wrapped.maintenanceRunId = maintenanceRunId;
    wrapped.providerCode = providerCode;
    throw wrapped;
  }
}

export async function runWmsMaintenanceProviders({
  providerCodes,
  runProvider,
  options = {},
}) {
  if (
    !Array.isArray(providerCodes)
    || typeof runProvider !== 'function'
  ) {
    throw new Error('WMS maintenance provider runner invalid');
  }
  const uniqueProviders = [...new Set(providerCodes)]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .sort();
  if (uniqueProviders.length === 0) {
    return {
      ok: false,
      status: 'failed',
      provider_count: 0,
      failed_provider_count: 0,
      error_code: 'WMS_MAINTENANCE_NO_ENABLED_PROVIDER',
      provider_runs: [],
    };
  }
  const runs = [];
  for (const providerCode of uniqueProviders) {
    try {
      runs.push(await runProvider({
        ...options,
        providerCode,
      }));
    } catch (error) {
      const failure = compactWmsFailure(
        error,
        'WMS_MAINTENANCE_PROVIDER_FAILED',
      );
      runs.push({
        ok: false,
        provider_code: providerCode,
        maintenance_run_id: error?.maintenanceRunId ?? null,
        status: 'failed',
        error_code: failure.code,
      });
    }
  }
  const failed = runs.filter((run) => run.ok !== true);
  return {
    ok: failed.length === 0,
    status: failed.length === 0
      ? 'succeeded'
      : runs.some((run) => run.ok === true)
        ? 'partial'
        : 'failed',
    provider_count: runs.length,
    failed_provider_count: failed.length,
    provider_runs: runs,
  };
}

export async function runWmsMaintenance({
  pool = getPool(),
  providerCode = null,
  sourceAccountId = null,
  triggerSource = 'manual',
  maxAgeMinutes = null,
  requestedConcurrency = null,
} = {}) {
  if (providerCode) {
    return runWmsMaintenanceForProvider({
      pool,
      providerCode,
      sourceAccountId,
      triggerSource,
      maxAgeMinutes,
      requestedConcurrency,
    });
  }
  const providerCodes = await listEnabledWmsMaintenanceProviders(pool);
  return runWmsMaintenanceProviders({
    providerCodes,
    runProvider: runWmsMaintenanceForProvider,
    options: {
      pool,
      triggerSource,
      maxAgeMinutes,
      requestedConcurrency,
    },
  });
}
