import assert from 'node:assert/strict';
import test from 'node:test';

import { buildWmsReconciliationPlan } from '../lib/internal-tools/wms-reconciliation.mjs';
import { diagnoseSkuRefunds } from '../lib/internal-tools/refund-diagnosis.mjs';

test('WMS reconciliation keeps providers isolated and creates human-review work items', () => {
  const result = buildWmsReconciliationPlan({
    providers: [
      {
        provider_code: 'miaoshou_erp',
        difference_count: 52,
        unmatched_count: 4701,
        open_issues: [
          {
            result_code: 'warehouse_scope_mismatch',
            severity: 'error',
            open_count: 11,
          },
          {
            result_code: 'quantity_mismatch',
            severity: 'error',
            open_count: 41,
          },
          {
            result_code: 'unmapped_tiktok_sku',
            severity: 'warning',
            open_count: 4566,
          },
        ],
        catalog_mappings: { approved: 77, proposed: 0 },
        approved_inventory_authorities: 2,
      },
      {
        provider_code: 'boostware',
        unmatched_count: 6367,
        open_issues: [
          {
            result_code: 'unmapped_tiktok_sku',
            severity: 'warning',
            open_count: 4643,
          },
        ],
        catalog_mappings: { approved: 0, proposed: 469 },
        approved_inventory_authorities: 1,
      },
    ],
  });

  assert.equal(result.providers.length, 2);
  const miaoshou = result.providers.find(
    (provider) => provider.provider_code === 'miaoshou_erp',
  );
  assert.equal(miaoshou.status, 'blocked_for_inventory_actions');
  assert.deepEqual(
    miaoshou.work_items.slice(0, 2).map((item) => item.kind),
    ['quantity_mismatch', 'warehouse_scope_mismatch'],
  );
  assert.equal(miaoshou.work_items.every((item) => item.requires_human_review), true);
  assert.equal(miaoshou.action_cards.every((card) => card.status === 'open'), true);
  assert.equal(miaoshou.guardrails.automatic_inventory_adjustment_allowed, false);
  assert.equal(miaoshou.guardrails.automatic_mapping_approval_allowed, false);
  assert.equal(miaoshou.mapping_review_packet.automatic_approval_allowed, false);

  const boostware = result.providers.find(
    (provider) => provider.provider_code === 'boostware',
  );
  assert.equal(boostware.mapping_review_packet.proposed, 469);
  assert.equal(boostware.mapping_review_packet.requires_human_review, true);
  assert.ok(
    boostware.work_items.some((item) => item.kind === 'mapping_review'),
  );
  assert.equal(result.totals.provider_balances_not_combined, undefined);
  assert.equal(result.guardrails.provider_balances_not_combined, true);
  assert.equal(result.totals.p1_work_items, 2);
  assert.equal(result.totals.blocked_provider_count, 1);
});

test('WMS reconciliation fails closed for duplicate providers and missing authority', () => {
  assert.throws(
    () => buildWmsReconciliationPlan({
      providers: [
        { provider_code: 'boostware', approved_inventory_authorities: 1 },
        { provider_code: 'boostware', approved_inventory_authorities: 1 },
      ],
    }),
    /duplicate WMS provider/,
  );
  const result = buildWmsReconciliationPlan({
    providers: [{
      provider_code: 'boostware',
      approved_inventory_authorities: 0,
      catalog_mappings: { approved: 0, proposed: 0 },
    }],
  });
  assert.equal(result.providers[0].status, 'blocked_for_inventory_actions');
  assert.equal(
    result.providers[0].work_items.some(
      (item) => item.kind === 'inventory_authority_missing',
    ),
    true,
  );
});

test('refund diagnosis refuses non-completed status and small samples', () => {
  assert.throws(
    () => diagnoseSkuRefunds({
      refundStatus: 'RETURN_OR_REFUND_REQUEST_PENDING',
      skus: [],
    }),
    /completed refunds only/,
  );
  const result = diagnoseSkuRefunds({
    skus: [{
      sku_id: 'sku-1',
      seller_sku: 'SKU-1',
      completed_orders: 3,
      completed_lines: 3,
      completed_refunds: 1,
      refund_amount_minor: '7684',
      buyer_product_subtotal_minor: '10393',
    }],
  });
  const sku = result.skus[0];
  assert.equal(sku.metrics.sample_sufficient, false);
  assert.equal(sku.work_items[0].kind, 'insufficient_sample_review');
  assert.equal(sku.work_items[0].priority, 'P3');
  assert.equal(sku.work_items[0].causal_claim_allowed, false);
  assert.equal(result.guardrails.order_lines_are_not_units, true);
  assert.equal(result.guardrails.automatic_refund_action_allowed, false);
});

test('refund diagnosis flags high refund risk only with sufficient sample', () => {
  const result = diagnoseSkuRefunds({
    skus: [{
      sku_id: 'sku-2',
      seller_sku: 'SKU-2',
      completed_orders: 30,
      completed_lines: 30,
      completed_refunds: 8,
      refund_amount_minor: '50000',
      buyer_product_subtotal_minor: '200000',
      recent_completed_refunds: 5,
      previous_completed_refunds: 2,
    }],
  });
  const sku = result.skus[0];
  assert.equal(sku.metrics.sample_sufficient, true);
  assert.equal(sku.metrics.refund_to_completed_sales_ratio, 0.25);
  assert.equal(sku.metrics.recent_refund_spike, true);
  assert.equal(
    sku.work_items.some((item) => item.kind === 'high_refund_risk' && item.priority === 'P1'),
    true,
  );
  assert.equal(
    sku.work_items.some((item) => item.kind === 'recent_refund_spike' && item.priority === 'P1'),
    true,
  );
});

test('refund diagnosis separates timing mismatch from recent completed sales', () => {
  const result = diagnoseSkuRefunds({
    skus: [{
      sku_id: 'sku-3',
      seller_sku: 'SKU-3',
      completed_orders: 0,
      completed_lines: 0,
      completed_refunds: 1,
      refund_amount_minor: '7684',
      buyer_product_subtotal_minor: '0',
    }],
  });
  const kinds = result.skus[0].work_items.map((item) => item.kind);
  assert.ok(kinds.includes('refund_without_recent_completed_sales'));
  assert.ok(kinds.includes('insufficient_sample_review'));
  assert.equal(
    result.action_cards.every((card) => card.external_execution_allowed === false),
    true,
  );
  assert.throws(
    () => diagnoseSkuRefunds({
      skus: [
        { sku_id: 'duplicate' },
        { sku_id: 'duplicate' },
      ],
    }),
    /duplicate refund diagnosis SKU/,
  );
});
