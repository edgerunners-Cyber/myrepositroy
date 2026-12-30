import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INTERNAL_TOOL_CATALOG,
  getInternalTool,
  hashInternalToolInput,
  internalToolCatalogSummary,
  listInternalToolsByDomain,
  validateInternalToolCatalog,
} from '../lib/internal-tools/registry.mjs';
import {
  MANAGEMENT_TOOL_ID,
  buildManagementMonitor,
} from '../lib/internal-tools/management.mjs';

function healthyInput() {
  return {
    businessDate: '2026-12-30',
    current7d: {
      createdOrders: 20,
      paidOrders: 18,
      paidGmv: 2000,
      completedProductGmv: 1500,
      billedRevenue: 1900,
      platformSettlement: 1100,
      adReportedCostUsd: 50,
      adAttributedGmvUsd: 100,
      completedRefunds: 1,
      refundAmount: 50,
      lowStockSkus: 0,
      staleFulfillmentOrders: 0,
    },
    previous7d: {
      createdOrders: 20,
      paidOrders: 18,
      paidGmv: 1950,
      completedProductGmv: 1450,
      billedRevenue: 1880,
      platformSettlement: 1080,
      adReportedCostUsd: 48,
      adAttributedGmvUsd: 96,
      completedRefunds: 1,
      refundAmount: 48,
      lowStockSkus: 0,
      staleFulfillmentOrders: 0,
    },
    watermarks: {
      orders: '2026-12-28',
      finance: '2026-12-24',
      refunds: '2026-12-30',
      ads: '2026-12-30',
      inventory: '2026-12-30',
    },
  };
}

test('internal catalog registers five read-only tools with stable contracts', () => {
  assert.equal(INTERNAL_TOOL_CATALOG.tools.length, 5);
  assert.equal(
    INTERNAL_TOOL_CATALOG.tools.every(
      (tool) =>
        tool.capabilityClass === 'internal_read'
        && tool.executionMode === 'read_only'
        && tool.externalWriteAllowed === false
        && tool.safety.externalActions === 0
        && /^[a-f0-9]{64}$/.test(tool.toolHash),
    ),
    true,
  );
  assert.equal(
    getInternalTool('internal.ecommerce.management-monitor.read').domain,
    'management',
  );
  assert.equal(
    listInternalToolsByDomain('management').length,
    1,
  );
  const summary = internalToolCatalogSummary();
  assert.equal(summary.toolCount, 5);
  assert.equal(summary.externalWriteTools, 0);
  assert.equal(Object.isFrozen(INTERNAL_TOOL_CATALOG), true);
  assert.equal(validateInternalToolCatalog(INTERNAL_TOOL_CATALOG).length, 0);
});

test('internal catalog rejects external write or approval expansion', () => {
  const expanded = {
    ...INTERNAL_TOOL_CATALOG,
    tools: INTERNAL_TOOL_CATALOG.tools.map((tool, index) => (
      index === 0
        ? {
          ...tool,
          externalWriteAllowed: true,
          requiresApproval: true,
        }
        : tool
    )),
  };
  const errors = validateInternalToolCatalog(expanded);
  assert.ok(errors.some((error) => error.includes('external writes must be forbidden')));
  assert.ok(errors.some((error) => error.includes('must not request external approval')));
  assert.equal(
    validateInternalToolCatalog({
      ...expanded,
      tools: [...expanded.tools, expanded.tools[0]],
    }).some((error) => error.includes('duplicate toolId')),
    true,
  );
  assert.throws(
    () => getInternalTool('internal.unknown.read'),
    /not registered/,
  );
});

test('input hash is deterministic across object key order', () => {
  assert.equal(
    hashInternalToolInput({ businessDate: '2026-12-30', current7d: { a: 1, b: 2 } }),
    hashInternalToolInput({ current7d: { b: 2, a: 1 }, businessDate: '2026-12-30' }),
  );
});

test('management monitor returns healthy comparisons and no high-risk findings', () => {
  const report = buildManagementMonitor(healthyInput());
  assert.equal(report.tool_id, MANAGEMENT_TOOL_ID);
  assert.equal(report.read_only, true);
  assert.equal(report.external_write_allowed, false);
  assert.equal(report.data_quality.status, 'complete');
  assert.equal(report.metrics.paidGmv.current, 2000);
  assert.equal(report.metrics.paidGmv.previous, 1950);
  assert.equal(report.severity_counts.P0, 0);
  assert.equal(report.severity_counts.P1, 0);
  assert.equal(report.action_drafts.length, 0);
  assert.equal(
    report.limitations.some((item) => item.includes('平台结算贡献不是利润')),
    true,
  );
});

test('management monitor surfaces GMV, refund, ads, inventory and fulfillment risks', () => {
  const input = healthyInput();
  input.current7d = {
    ...input.current7d,
    paidOrders: 5,
    paidGmv: 100,
    completedProductGmv: 0,
    billedRevenue: 100,
    platformSettlement: 45,
    adReportedCostUsd: 50,
    adAttributedGmvUsd: 0,
    completedRefunds: 1,
    refundAmount: 30,
    lowStockSkus: 3,
    staleFulfillmentOrders: 2,
  };
  input.previous7d = {
    ...input.previous7d,
    paidOrders: 18,
    paidGmv: 2000,
    billedRevenue: 1900,
    platformSettlement: 1100,
  };
  const report = buildManagementMonitor(input);
  const codes = report.findings.map((item) => item.code);
  assert.ok(codes.includes('paid_gmv_collapse'));
  assert.ok(codes.includes('paid_order_volume_decline'));
  assert.ok(codes.includes('refund_scale_vs_paid_gmv'));
  assert.ok(codes.includes('ad_cost_without_attribution'));
  assert.ok(codes.includes('settlement_contribution_rate_drop'));
  assert.ok(codes.includes('inventory_low_stock'));
  assert.ok(codes.includes('fulfillment_exceptions'));
  assert.equal(report.findings[0].severity, 'P0');
  assert.equal(report.action_drafts.length, report.findings.length);
  assert.equal(
    report.action_drafts.every(
      (draft) =>
        draft.kind === 'internal_todo'
        && draft.external_write_allowed === false
        && draft.execution_authority === 'none',
    ),
    true,
  );
});

test('management monitor preserves missing data as null and emits data gap', () => {
  const input = healthyInput();
  input.current7d.paidGmv = null;
  delete input.current7d.lowStockSkus;
  input.watermarks.finance = null;
  const report = buildManagementMonitor(input);
  assert.equal(report.metrics.paidGmv.current, null);
  assert.equal(report.metrics.paidGmv.change_percent, null);
  assert.equal(report.metrics.paidGmv.status, 'missing');
  assert.equal(report.metrics.lowStockSkus.current, null);
  assert.equal(report.data_quality.status, 'partial');
  const gap = report.findings.find((item) => item.code === 'management_data_incomplete');
  assert.ok(gap);
  assert.equal(gap.severity, 'P2');
  assert.deepEqual(
    gap.evidence.missing_watermarks,
    ['finance'],
  );
  assert.ok(gap.evidence.missing_metrics.includes('paidGmv'));
  assert.ok(gap.evidence.missing_metrics.includes('lowStockSkus'));
});

test('management monitor rejects invalid inputs and never grants external action', () => {
  assert.throws(
    () => buildManagementMonitor({ ...healthyInput(), businessDate: 'invalid' }),
    /businessDate/,
  );
  assert.throws(
    () => buildManagementMonitor({ ...healthyInput(), currency: 'sgd' }),
    /currency/,
  );
  const invalid = healthyInput();
  invalid.current7d.paidGmv = '1000';
  assert.throws(
    () => buildManagementMonitor(invalid),
    /paidGmv must be a finite number or null/,
  );
  const report = buildManagementMonitor(healthyInput());
  assert.equal(report.external_write_allowed, false);
  assert.equal(report.evidence_contract.buyer_pii_allowed, false);
});
