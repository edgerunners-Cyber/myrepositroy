import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOptimizationCheckpointWindows,
  evaluateOptimizationPerformance,
  optimizationEvaluationPolicy,
  shouldEvaluateOptimizationCheckpoint,
  sgtDate,
  summarizeProductPerformance,
} from '../workflow-platform/optimization-monitor.mjs';

function metrics(overrides = {}) {
  return {
    schema_version: 'optimization-product-performance.v1',
    currency: 'SGD',
    product_impressions: 1000,
    unique_product_impressions: 800,
    product_clicks: 50,
    unique_clicks: 45,
    add_cart_count: 10,
    add_cart_users: 10,
    orders: 5,
    sku_orders: 5,
    items_sold: 5,
    gmv_amount: '500',
    refund_amount: '0',
    refunded_items: 0,
    refund_customers: 0,
    gpm_amount: '100',
    ctr: 0.05,
    click_order_rate: 0.1,
    add_cart_rate: 0.1,
    ...overrides,
  };
}

function measurement(overrides = {}) {
  return {
    sampleState: 'complete',
    metrics: metrics(),
    ...overrides,
  };
}

test('seven-day windows use SGT full days with one-day reporting settle', () => {
  const effectiveAt = '2026-12-31T04:30:00.000Z';
  assert.equal(sgtDate(effectiveAt), '2026-12-31');

  const onPublishDate = buildOptimizationCheckpointWindows(
    effectiveAt,
    '2026-12-31T12:00:00+08:00',
  );
  assert.deepEqual(
    onPublishDate.find((item) => item.checkpointDay === 0),
    {
      checkpointDay: 0,
      windowStart: '2026-12-24',
      windowEnd: '2026-12-31',
      dueAt: '2026-12-31',
      due: true,
    },
  );
  assert.equal(
    onPublishDate.find((item) => item.checkpointDay === 7).due,
    false,
  );

  const onDecisionDay = buildOptimizationCheckpointWindows(
    effectiveAt,
    '2027-01-09T05:30:00+08:00',
  );
  assert.deepEqual(
    onDecisionDay.find((item) => item.checkpointDay === 7),
    {
      checkpointDay: 7,
      windowStart: '2027-01-01',
      windowEnd: '2027-01-08',
      dueAt: '2027-01-09',
      due: true,
    },
  );
});

test('official product performance summary keeps allowlisted metrics only', () => {
  const result = summarizeProductPerformance({
    total_performance: {
      product_impressions: 1271,
      unique_product_impressions: 960,
      product_clicks: 22,
      add_cart_count: 1,
      orders: 1,
      items_sold: 1,
      gmv: { amount: '103.93', currency: 'SGD' },
      refunds: { amount: '0', currency: 'SGD' },
      gpm: { amount: '81.77', currency: 'SGD' },
      ctr: '0.0173',
      click_order_rate: '0.0455',
      private_note: 'must not survive',
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.metrics.gmv_amount, '103.93');
  assert.equal(result.metrics.product_impressions, 1271);
  assert.equal(result.metrics.ctr, 0.0173);
  assert.equal(
    JSON.stringify(result).includes('private_note'),
    false,
  );
});

test('optimization evaluation distinguishes improved and no-effect results', () => {
  const baseline = measurement();
  const improved = evaluateOptimizationPerformance({
    baseline,
    current: measurement({
      metrics: metrics({
        gmv_amount: '700',
        orders: 7,
      }),
    }),
    currentDays: 7,
  });
  assert.equal(improved.decision, 'improved');
  assert.equal(improved.action, 'hold');
  assert.ok(improved.deltas.gmv_daily > 0.3);

  const noEffect = evaluateOptimizationPerformance({
    baseline,
    current: measurement({
      metrics: metrics({
        gmv_amount: '505',
        orders: 5,
        product_clicks: 51,
        add_cart_count: 10,
      }),
    }),
    currentDays: 7,
  });
  assert.equal(noEffect.decision, 'no_effect');
  assert.equal(noEffect.action, 'reoptimize');
});

test('low traffic, refund deterioration and incomplete data do not misclassify', () => {
  const baseline = measurement();
  assert.equal(
    evaluateOptimizationPerformance({
      baseline: measurement({
        metrics: metrics({
          product_impressions: 20,
        }),
      }),
      current: measurement({
        metrics: metrics({
          product_impressions: 30,
        }),
      }),
      currentDays: 7,
    }).decision,
    'inconclusive',
  );
  assert.equal(
    evaluateOptimizationPerformance({
      baseline,
      current: measurement({
        metrics: metrics({
          refund_amount: '100',
        }),
      }),
      currentDays: 7,
    }).decision,
    'worse',
  );
  assert.equal(
    evaluateOptimizationPerformance({
      baseline,
      current: measurement({
        sampleState: 'partial',
      }),
      currentDays: 7,
    }).decision,
    'inconclusive',
  );
  assert.equal(optimizationEvaluationPolicy().checkpointDays.at(-1), 30);
  assert.equal(
    shouldEvaluateOptimizationCheckpoint(
      [{ decision: 'improved' }],
      14,
    ),
    false,
  );
  assert.equal(
    shouldEvaluateOptimizationCheckpoint(
      [{ decision: 'improved' }],
      30,
    ),
    true,
  );
});
