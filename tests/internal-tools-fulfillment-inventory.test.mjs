import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzeFulfillmentExceptions,
} from '../lib/internal-tools/fulfillment.mjs';
import {
  analyzeInventoryRisks,
} from '../lib/internal-tools/inventory-risk.mjs';

const NOW = '2026-12-30T04:00:00.000Z';

test('fulfillment triage finds overdue, stalled, missing tracking and contradictions', () => {
  const result = analyzeFulfillmentExceptions({
    orders: [
      {
        orderId: 'ORDER-1',
        status: 'AWAITING_SHIPMENT',
        paidAt: '2026-12-27T00:00:00Z',
        fetchedAt: '2026-12-30T03:00:00Z',
        paidTotalMinor: '16030',
        currency: 'SGD',
      },
      {
        orderId: 'ORDER-2',
        status: 'IN_TRANSIT',
        paidAt: '2026-12-26T00:00:00Z',
        fetchedAt: '2026-12-30T03:00:00Z',
        paidTotalMinor: '20000',
      },
      {
        orderId: 'ORDER-3',
        status: 'CANCELLED',
        paidAt: '2026-12-28T00:00:00Z',
        paidTotalMinor: '5000',
      },
    ],
    packages: [
      { orderId: 'ORDER-2', packageId: 'PKG-2' },
      { orderId: 'ORDER-3', packageId: 'PKG-3' },
    ],
    tracking: [
      {
        orderId: 'ORDER-2',
        packageId: 'PKG-2',
        hasTrackingNumber: false,
        lastEventAt: '2026-12-27T00:00:00Z',
      },
      { orderId: 'ORDER-3', packageId: 'PKG-3', hasTrackingNumber: true },
    ],
    now: NOW,
  });
  assert.equal(result.read_only, true);
  assert.equal(result.external_writes, 0);
  assert.deepEqual(
    result.exceptions.map((item) => item.type).sort(),
    [
      'awaiting_shipment_overdue',
      'cancelled_order_has_fulfillment',
      'tracking_missing',
      'tracking_stalled',
    ],
  );
  assert.equal(result.exceptions.every((item) => item.requires_external_write === false), true);
  assert.equal(
    result.exceptions.every((item) => item.action_draft.type === 'internal_task'),
    true,
  );
  assert.equal(JSON.stringify(result).includes('Tracking-Number-PII'), false);
});

test('fulfillment triage uses latest tracking movement rather than an older event', () => {
  const result = analyzeFulfillmentExceptions({
    orders: [{
      orderId: 'ORDER-MULTI',
      status: 'IN_TRANSIT',
      paidAt: '2026-12-20T00:00:00Z',
      paidTotalMinor: '1000',
    }],
    tracking: [
      { orderId: 'ORDER-MULTI', lastEventAt: '2026-12-21T00:00:00Z', hasTrackingNumber: true },
      { orderId: 'ORDER-MULTI', lastEventAt: '2026-12-29T20:00:00Z', hasTrackingNumber: true },
    ],
    now: NOW,
  });
  assert.equal(result.summary.exceptions, 0);
});

test('fulfillment triage is deterministic and prioritizes severity and amount', () => {
  const result = analyzeFulfillmentExceptions({
    orders: [
      {
        orderId: 'SMALL',
        status: 'AWAITING_SHIPMENT',
        paidAt: '2026-12-25T00:00:00Z',
        paidTotalMinor: '5000',
      },
      {
        orderId: 'LARGE',
        status: 'AWAITING_SHIPMENT',
        paidAt: '2026-12-25T00:00:00Z',
        paidTotalMinor: '50000',
      },
    ],
    now: NOW,
  });
  assert.deepEqual(result.exceptions.map((item) => item.order_id), ['LARGE', 'SMALL']);
  assert.deepEqual(result.summary.by_type, { awaiting_shipment_overdue: 2 });
});

test('inventory risk finds quantity, mapping, authority, reconciliation and stale risks', () => {
  const result = analyzeInventoryRisks({
    inventories: [{
      providerCode: 'miaoshou_erp',
      externalWarehouseId: '285871',
      skuId: 'SKU-1',
      sellerSku: 'SELLER-SKU-1',
      onHand: '5',
      available: '0',
      allocated: '3',
      quarantined: '3',
      authorityStatus: 'missing',
      fetchedAt: '2026-12-28T00:00:00Z',
    }],
    mappings: [],
    reconciliations: [{ providerCode: 'miaoshou_erp', openCount: 3 }],
    now: NOW,
  });
  const types = new Set(result.risks.map((risk) => risk.type));
  assert.equal(types.has('inventory_quantity_inconsistent'), true);
  assert.equal(types.has('zero_available'), true);
  assert.equal(types.has('quarantined_inventory'), true);
  assert.equal(types.has('mapping_missing'), true);
  assert.equal(types.has('inventory_authority_missing'), true);
  assert.equal(types.has('inventory_snapshot_stale'), true);
  assert.equal(types.has('provider_reconciliation_open'), true);
  assert.equal(result.external_writes, 0);
  assert.equal(
    result.risks.every((risk) => risk.action_draft.proposed_quantity === null),
    true,
  );
});

test('inventory tool never turns order line counts into sales quantity', () => {
  const result = analyzeInventoryRisks({
    inventories: [{
      providerCode: 'boostware',
      externalWarehouseId: 'warehouse-1',
      skuId: 'SKU-2',
      onHand: '20',
      available: '8',
      allocated: '0',
      quarantined: '0',
      authorityStatus: 'approved',
      mappingStatus: 'approved',
      fetchedAt: '2026-12-30T03:00:00Z',
      orderLineCount: 100,
    }],
    mappings: [{
      providerCode: 'boostware',
      skuId: 'SKU-2',
      status: 'approved',
    }],
    now: NOW,
  });
  assert.equal(result.summary.by_type.low_available, 1);
  assert.equal(result.summary.replenishment_quantity_mode, 'null_until_wms_outflow_moq_lead_time_are_approved');
  assert.equal(JSON.stringify(result).includes('salesUnits'), false);
  assert.equal(result.risks[0].action_draft.proposed_quantity, null);
});

test('inventory risk is deterministic and approves mapped authoritative stock', () => {
  const result = analyzeInventoryRisks({
    inventories: [{
      providerCode: 'boostware',
      externalWarehouseId: 'warehouse-1',
      skuId: 'SKU-3',
      onHand: '50',
      available: '25',
      allocated: '0',
      quarantined: '0',
      authorityStatus: 'approved',
      mappingStatus: 'approved',
      fetchedAt: '2026-12-30T03:00:00Z',
    }],
    mappings: [{
      providerCode: 'boostware',
      skuId: 'SKU-3',
      status: 'approved',
    }],
    now: NOW,
  });
  assert.equal(result.summary.risks, 0);
  assert.deepEqual(result.risks, []);
});
