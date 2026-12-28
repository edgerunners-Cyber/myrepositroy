import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildIncrementalPlan,
  dateInTimeZone,
  shouldAdvanceSuccessWatermark,
  shiftDate,
} from '../lib/tiktok-ads-incremental-plan.mjs';

test('account timezone controls the collection date', () => {
  assert.equal(
    dateInTimeZone(new Date('2026-12-25T18:30:00.000Z'), 'Asia/Ho_Chi_Minh'),
    '2026-12-26',
  );
});

test('first run uses a bounded seven-day baseline', () => {
  const plan = buildIncrementalPlan({
    now: new Date('2026-12-25T18:30:00.000Z'),
    timeZone: 'Asia/Ho_Chi_Minh',
  });
  assert.deepEqual(
    {
      startDate: plan.startDate,
      endDate: plan.endDate,
      windowKind: plan.windowKind,
    },
    {
      startDate: '2026-12-20',
      endDate: '2026-12-26',
      windowKind: 'reconciliation',
    },
  );
});

test('rolling run covers yesterday and account today', () => {
  const plan = buildIncrementalPlan({
    now: new Date('2026-12-25T06:00:00.000Z'),
    timeZone: 'Asia/Ho_Chi_Minh',
    previous: { lastReconcileSuccessAt: '2026-12-25T05:00:00.000Z' },
  });
  assert.equal(plan.startDate, '2026-12-24');
  assert.equal(plan.endDate, '2026-12-25');
  assert.equal(plan.windowKind, 'rolling');
});

test('seven-day revision scan runs again after cooldown', () => {
  const plan = buildIncrementalPlan({
    now: new Date('2026-12-26T05:00:00.000Z'),
    timeZone: 'Asia/Ho_Chi_Minh',
    previous: { lastReconcileSuccessAt: '2026-12-25T05:00:00.000Z' },
  });
  assert.equal(plan.startDate, '2026-12-20');
  assert.equal(plan.endDate, '2026-12-26');
  assert.equal(plan.reconcileDue, true);
});

test('incomplete paging never advances a success watermark', () => {
  assert.equal(
    shouldAdvanceSuccessWatermark({
      success: true,
      complete: true,
      truncated: false,
      failedScopes: [],
    }),
    true,
  );
  assert.equal(
    shouldAdvanceSuccessWatermark({
      success: true,
      complete: false,
      truncated: false,
      failedScopes: [],
    }),
    false,
  );
  assert.equal(
    shouldAdvanceSuccessWatermark({
      success: true,
      complete: true,
      truncated: true,
      failedScopes: [],
    }),
    false,
  );
  assert.equal(
    shouldAdvanceSuccessWatermark({
      success: true,
      complete: true,
      truncated: false,
      failedScopes: ['gmv_max_report_get'],
    }),
    false,
  );
  assert.equal(
    shouldAdvanceSuccessWatermark({
      success: false,
      complete: true,
      truncated: false,
      failedScopes: [],
    }),
    false,
  );
  assert.equal(shiftDate('2026-12-25', -6), '2026-12-19');
});
