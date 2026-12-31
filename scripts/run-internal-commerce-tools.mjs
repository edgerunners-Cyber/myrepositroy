import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { analyzeFulfillmentExceptions } from '../lib/internal-tools/fulfillment.mjs';
import { analyzeInventoryRisks } from '../lib/internal-tools/inventory-risk.mjs';
import { buildManagementMonitor } from '../lib/internal-tools/management.mjs';
import { diagnoseSkuRefunds } from '../lib/internal-tools/refund-diagnosis.mjs';
import {
  INTERNAL_TOOL_CATALOG_SHA256,
  internalToolCatalogSummary,
} from '../lib/internal-tools/registry.mjs';
import { buildWmsReconciliationPlan } from '../lib/internal-tools/wms-reconciliation.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { emitAiEvent } from '../ai-platform/event-bus.mjs';

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function addDays(value, days) {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function sgtBoundary(date) {
  return `${date}T00:00:00+08:00`;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function asMoney(metric, fallback = null) {
  if (!metric || typeof metric !== 'object') return fallback;
  return Number.isFinite(metric.amount) ? metric.amount : fallback;
}

function metricBlock(report) {
  const orders = report.orders?.current_7d;
  const gmv = report.gmv_analysis?.current_7d;
  const finance = report.finance?.current_7d;
  const ads = report.ads?.current_7d;
  const refunds = report.refunds?.anchored_current_7d;
  return {
    createdOrders: orders?.created_orders ?? null,
    paidOrders: orders?.paid_orders ?? null,
    paidGmv: asMoney(gmv?.store_paid_gmv),
    completedProductGmv: asMoney(gmv?.completed_product_gmv),
    billedRevenue: asMoney(finance?.revenue),
    platformSettlement: asMoney(finance?.settlement),
    adReportedCostUsd:
      Number.isFinite(ads?.reported_cost_usd) ? ads.reported_cost_usd : null,
    adAttributedGmvUsd:
      Number.isFinite(ads?.attributed_revenue_usd)
        ? ads.attributed_revenue_usd
        : null,
    completedRefunds: refunds?.completed_refunds ?? null,
    refundAmount: asMoney(refunds?.refund_amount),
    lowStockSkus: null,
    staleFulfillmentOrders: null,
  };
}

const pool = getPool();
const rows = async (sql, params = []) => (await pool.query(sql, params)).rows;
const argv = process.argv.slice(2);
const known = new Set(['business-date', 'output', 'register-evidence']);
const unknown = argv.filter((argument) => {
  const name = argument.replace(/^--/u, '').split('=')[0];
  return argument === '--register-evidence'
    ? false
    : !argument.startsWith('--') || !known.has(name);
});
if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(', ')}`);

const businessDate = optionValue(argv, 'business-date', '2026-12-30');
if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
  throw new Error('business-date must be YYYY-MM-DD');
}
const briefPath = path.join(
  projectRoot,
  'reports',
  `SG-daily-brief-${businessDate}.json`,
);
if (!fs.existsSync(briefPath)) {
  throw new Error(`daily brief input missing: ${briefPath}`);
}
const brief = JSON.parse(fs.readFileSync(briefPath, 'utf8'));
const shopId = brief.shop?.shop_id;
if (!shopId) throw new Error('daily brief shop missing');

try {
  const generatedAt = new Date().toISOString();
  const orderRows = await rows(`
    SELECT order_id, status, currency, paid_at, source_updated_at, fetched_at,
           payment_total_amount_minor::text AS paid_total_minor
      FROM mart.order_latest
     WHERE shop_id = $1
       AND source_created_at >= $2
       AND source_created_at < $3
     ORDER BY paid_at DESC NULLS LAST, order_id
  `, [shopId, sgtBoundary(addDays(businessDate, -29)), sgtBoundary(addDays(businessDate, 1))]);
  const packageRows = await rows(`
    WITH latest AS (
      SELECT DISTINCT ON (package_id)
             package_id, order_ids, status, fetched_at
        FROM core.fulfillment_package_snapshot
       WHERE shop_id = $1
       ORDER BY package_id, fetched_at DESC, record_hash DESC
    )
    SELECT package_id, unnest(order_ids) AS order_id, status, fetched_at
      FROM latest
  `, [shopId]);
  const trackingRows = await rows(`
    SELECT DISTINCT ON (order_id)
           order_id, tracking_count, last_event_at, fetched_at
      FROM core.order_tracking_snapshot
     WHERE shop_id = $1
     ORDER BY order_id, fetched_at DESC, response_hash DESC
  `, [shopId]);

  const fulfillment = analyzeFulfillmentExceptions({
    orders: orderRows.map((row) => ({
      orderId: row.order_id,
      status: row.status,
      currency: row.currency,
      paidAt: row.paid_at,
      sourceUpdatedAt: row.source_updated_at,
      fetchedAt: row.fetched_at,
      paidTotalMinor: row.paid_total_minor,
    })),
    packages: packageRows,
    tracking: trackingRows.map((row) => ({
      orderId: row.order_id,
      trackingNumberPresent: row.tracking_count > 0,
      lastEventAt: row.last_event_at,
      fetchedAt: row.fetched_at,
    })),
    now: new Date(generatedAt),
  });

  const reconciliationRuns = await rows(`
    SELECT DISTINCT ON (sa.provider_code)
           rr.reconciliation_run_id, sa.provider_code, rr.status,
           rr.matched_count, rr.difference_count, rr.unmatched_count
      FROM wms.reconciliation_run AS rr
      JOIN wms.source_account AS sa
        ON sa.source_account_id = rr.source_account_id
     WHERE rr.shop_id = $1
       AND rr.reconciliation_kind = 'inventory'
       AND rr.status = 'succeeded'
     ORDER BY sa.provider_code, rr.completed_at DESC
  `, [shopId]);
  const runIds = reconciliationRuns.map((row) => row.reconciliation_run_id);
  const reconciliationIssues = runIds.length
    ? await rows(`
        SELECT reconciliation_run_id, result_code, severity,
               count(*) FILTER (WHERE status = 'open')::int AS open_count
          FROM wms.reconciliation_result
         WHERE reconciliation_run_id = ANY($1::uuid[])
         GROUP BY reconciliation_run_id, result_code, severity
         HAVING count(*) FILTER (WHERE status = 'open') > 0
      `, [runIds])
    : [];
  const mappingCounts = await rows(`
    SELECT provider_code, status, count(*)::int AS count
      FROM wms.channel_catalog_mapping
     WHERE mapping_role = 'primary'
     GROUP BY provider_code, status
  `);
  const authorityRows = await rows(`
    SELECT provider_code, count(*) FILTER (WHERE status = 'approved')::int AS approved
      FROM wms.inventory_authority
     GROUP BY provider_code
  `);
  const authoritiesByProvider = new Map(
    authorityRows.map((row) => [row.provider_code, row.approved]),
  );
  const wmsProviders = reconciliationRuns.map((run) => {
    const counts = {
      approved: mappingCounts
        .filter((row) => row.provider_code === run.provider_code && row.status === 'approved')
        .reduce((sum, row) => sum + row.count, 0),
      proposed: mappingCounts
        .filter((row) => row.provider_code === run.provider_code && row.status === 'proposed')
        .reduce((sum, row) => sum + row.count, 0),
    };
    return {
      provider_code: run.provider_code,
      difference_count: run.difference_count,
      unmatched_count: run.unmatched_count,
      catalog_mappings: counts,
      approved_inventory_authorities: authoritiesByProvider.get(run.provider_code) ?? 0,
      open_issues: reconciliationIssues
        .filter((issue) => issue.reconciliation_run_id === run.reconciliation_run_id)
        .map((issue) => ({
          result_code: issue.result_code,
          severity: issue.severity,
          open_count: issue.open_count,
        })),
    };
  });
  const wmsReconciliation = buildWmsReconciliationPlan({ providers: wmsProviders });

  const inventoryRows = await rows(`
    SELECT provider_code, source_account_id, external_product_id, external_sku,
           external_warehouse_id, on_hand_quantity, available_quantity,
           allocated_quantity, quarantined_quantity, fetched_at
      FROM wms.inventory_balance_current_v1
     ORDER BY provider_code, external_warehouse_id, external_sku
  `);
  const mappingRows = await rows(`
    SELECT provider_code, external_sku, status
      FROM wms.channel_catalog_mapping
     WHERE mapping_role = 'primary'
     ORDER BY provider_code, external_sku, status
  `);
  const mappingStatus = new Map();
  for (const row of mappingRows) {
    const key = `${row.provider_code}:${row.external_sku}`;
    if (row.status === 'approved' || !mappingStatus.has(key)) {
      mappingStatus.set(key, row.status);
    }
  }
  const approvedAuthorityKeys = new Set(
    (await rows(`
      SELECT provider_code, external_warehouse_id
        FROM wms.inventory_authority
       WHERE status = 'approved'
    `)).map((row) => `${row.provider_code}:${row.external_warehouse_id}`),
  );
  const openReconciliation = wmsProviders.map((provider) => ({
    provider_code: provider.provider_code,
    open_count: provider.open_issues.reduce((sum, issue) => sum + issue.open_count, 0),
  }));
  const inventoryRisks = analyzeInventoryRisks({
    inventories: inventoryRows.map((row) => ({
      providerCode: row.provider_code,
      sourceAccountId: row.source_account_id,
      externalProductId: row.external_product_id,
      externalSku: row.external_sku,
      externalWarehouseId: row.external_warehouse_id,
      onHand: row.on_hand_quantity,
      available: row.available_quantity,
      allocated: row.allocated_quantity,
      quarantined: row.quarantined_quantity,
      fetchedAt: row.fetched_at,
      mappingStatus:
        mappingStatus.get(`${row.provider_code}:${row.external_sku}`) ?? null,
      authorityStatus:
        approvedAuthorityKeys.has(`${row.provider_code}:${row.external_warehouse_id}`)
          ? 'approved'
          : null,
    })),
    mappings: [],
    reconciliations: openReconciliation,
    now: new Date(generatedAt),
  });

  const skuRows = await rows(`
    SELECT sku_id, seller_sku, sold_orders, sold_lines, completed_refunds,
           buyer_product_subtotal_minor::text AS buyer_product_subtotal_minor,
           refund_total_minor::text AS refund_total_minor
      FROM mart.sku_product_performance
     WHERE shop_id = $1
     ORDER BY sku_id
  `, [shopId]);
  const refundDiagnosis = diagnoseSkuRefunds({
    skus: skuRows.map((row) => ({
      sku_id: row.sku_id,
      seller_sku: row.seller_sku,
      completed_orders: row.sold_orders,
      completed_lines: row.sold_lines,
      completed_refunds: row.completed_refunds,
      refund_amount_minor: row.refund_total_minor,
      buyer_product_subtotal_minor: row.buyer_product_subtotal_minor,
      recent_completed_refunds: 0,
      previous_completed_refunds: 0,
    })),
  });

  const lowStockKeys = new Set(
    inventoryRisks.risks
      .filter((risk) => ['low_available', 'zero_available'].includes(risk.type))
      .map((risk) => risk.key),
  );
  const staleOrders = new Set(fulfillment.exceptions.map((item) => item.order_id));
  const currentMetrics = metricBlock(brief);
  currentMetrics.lowStockSkus = lowStockKeys.size;
  currentMetrics.staleFulfillmentOrders = staleOrders.size;
  const previousBrief = null;
  const previousMetrics = {
    createdOrders: brief.orders?.previous_7d?.created_orders ?? null,
    paidOrders: brief.orders?.previous_7d?.paid_orders ?? null,
    paidGmv: asMoney(brief.gmv_analysis?.previous_7d?.store_paid_gmv),
    completedProductGmv: asMoney(brief.gmv_analysis?.previous_7d?.completed_product_gmv),
    billedRevenue: asMoney(brief.finance?.previous_7d?.revenue),
    platformSettlement: asMoney(brief.finance?.previous_7d?.settlement),
    adReportedCostUsd:
      Number.isFinite(brief.ads?.previous_7d?.reported_cost_usd)
        ? brief.ads.previous_7d.reported_cost_usd
        : null,
    adAttributedGmvUsd:
      Number.isFinite(brief.ads?.previous_7d?.attributed_revenue_usd)
        ? brief.ads.previous_7d.attributed_revenue_usd
        : null,
    completedRefunds: brief.refunds?.anchored_previous_7d?.completed_refunds ?? null,
    refundAmount: asMoney(brief.refunds?.anchored_previous_7d?.refund_amount),
    lowStockSkus: null,
    staleFulfillmentOrders: null,
  };
  const management = buildManagementMonitor({
    businessDate,
    currency: 'SGD',
    current7d: currentMetrics,
    previous7d: previousMetrics,
    watermarks: {
      orders: brief.watermarks?.orders?.max_created_at ?? null,
      finance: brief.watermarks?.finance?.max_payment_at ?? null,
      refunds: brief.watermarks?.refunds?.max_completed_event_at ?? null,
      ads: brief.watermarks?.ads?.max_fetched_at ?? null,
      inventory: brief.watermarks?.inventory?.[0]?.max_fetched_at ?? null,
    },
    coverageNotes: [
      '低库存与履约异常为当前工具快照，不填充前 7 天历史。',
      '平台结算贡献不是利润；广告上报成本不是实际现金消耗。',
    ],
  });

  const catalog = internalToolCatalogSummary();
  const report = {
    schema_version: 'internal-commerce-tools-run.v1',
    generated_at: generatedAt,
    business_date: businessDate,
    shop_id: shopId,
    read_only: true,
    external_writes: 0,
    catalog: {
      ...catalog,
      sha256: INTERNAL_TOOL_CATALOG_SHA256,
    },
    tools: {
      fulfillment,
      inventory_risk: inventoryRisks,
      wms_reconciliation: wmsReconciliation,
      refund_diagnosis: refundDiagnosis,
      management,
    },
    checks: {
      five_internal_tools_registered: catalog.toolCount === 5,
      no_external_write_tools: catalog.externalWriteTools === 0,
      fulfillment_read_only:
        fulfillment.read_only === true && fulfillment.external_writes === 0,
      inventory_read_only:
        inventoryRisks.read_only === true && inventoryRisks.external_writes === 0,
      inventory_proposed_quantity_null:
        inventoryRisks.risks.every(
          (risk) => risk.action_draft.proposed_quantity === null,
        ),
      wms_actions_blocked:
        wmsReconciliation.guardrails.external_write_authorized === false
        && wmsReconciliation.guardrails.automatic_inventory_adjustment_allowed === false
        && wmsReconciliation.guardrails.automatic_mapping_approval_allowed === false,
      refund_actions_blocked:
        refundDiagnosis.guardrails.external_write_authorized === false
        && refundDiagnosis.guardrails.automatic_refund_action_allowed === false
        && refundDiagnosis.guardrails.automatic_ad_change_allowed === false,
      management_internal_only:
        management.read_only === true
        && management.external_write_allowed === false
        && management.action_drafts.every(
          (draft) => draft.external_write_allowed === false,
        ),
    },
  };
  report.ok = Object.values(report.checks).every(Boolean);

  const output = path.resolve(
    projectRoot,
    optionValue(argv, 'output', `reports/internal-commerce-tools-${businessDate}.json`),
  );
  if (output !== projectRoot && !output.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error('internal tools report must stay inside the project');
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  let aiEvent;
  try {
    aiEvent = await emitAiEvent(pool, {
      eventType: 'inventory.reconciliation.completed',
      domain: 'operations',
      entityType: 'business_date',
      entityId: businessDate,
      dedupeKey: `internal-commerce:${businessDate}:${generatedAt.slice(0, 13)}`,
      payload: {
        businessDate,
        reportOk: report.ok,
        fulfillmentExceptions: fulfillment.summary.exceptions,
        inventoryRisks: inventoryRisks.summary.risks,
        wmsActionCards: wmsReconciliation.totals.action_card_count,
        refundWorkItems: refundDiagnosis.summary.work_item_count,
        managementFindings: management.findings.length,
        checks: report.checks,
      },
    });
  } catch {
    aiEvent = {
      emitted: false,
      eventId: null,
      errorCode: 'AI_EVENT_EMIT_FAILED',
    };
  }

  if (argv.includes('--register-evidence') && report.ok) {
    const evidencePath = path.join(projectRoot, 'context', 'evidence-index.json');
    const index = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    const entry = {
      id: `EV-INTERNAL-COMMERCE-TOOLS-${businessDate}-001`,
      kind: 'report',
      status: 'active',
      path: path.relative(projectRoot, output).replaceAll('\\', '/'),
      sha256: sha256File(output),
      size_bytes: fs.statSync(output).size,
      report_version: 'internal-commerce-tools-run-v1',
      generated_at: generatedAt,
      data_as_of: {
        business_date: businessDate,
        daily_brief_sha256: sha256File(briefPath),
      },
      validation: {
        status: 'passed',
        assertion_count: Object.keys(report.checks).length,
        command:
          `npm run tools:internal:run -- --business-date=${businessDate} --register-evidence`,
        verified_at: generatedAt,
      },
      summary:
        '五个内部只读电商工具：履约异常、库存风险、WMS对账映射、退款诊断、经营管理监控；仅生成内部待办草案，外部写入0',
    };
    const position = index.evidence.findIndex((item) => item.id === entry.id);
    if (position < 0) index.evidence.push(entry);
    else index.evidence[position] = entry;
    index.updated_at = generatedAt;
    fs.writeFileSync(evidencePath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    report_path: path.relative(projectRoot, output).replaceAll('\\', '/'),
    tools: catalog.toolCount,
    fulfillment_exceptions: fulfillment.summary.exceptions,
    inventory_risks: inventoryRisks.summary.risks,
    wms_action_cards: wmsReconciliation.totals.action_card_count,
    refund_work_items: refundDiagnosis.summary.work_item_count,
    management_findings: management.findings.length,
    ai_event: aiEvent,
    external_writes: 0,
    evidence_registered: argv.includes('--register-evidence'),
  })}\n`);
  if (!report.ok) process.exitCode = 1;
} finally {
  await closePool();
}
