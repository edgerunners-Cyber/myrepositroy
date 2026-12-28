import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveProductHistoryGapOutcome } from '../lib/product-history-gap-policy.mjs';

const historyOnlySummary = {
  missingProductIdLines: 0,
  missingSkuIdLines: 0,
  observedHistoricalOnlySkus: 101,
  unresolvedLineItems: 0,
  unresolvedSkus: 0,
};

test('observed history-only identities do not keep a complete scan partial', () => {
  assert.deepEqual(
    deriveProductHistoryGapOutcome({
      productsFailed: 0,
      productsFetched: 0,
      productsRejected: 0,
      limit: null,
      summary: historyOnlySummary,
    }),
    {
      errorMessage: null,
      gapClosed: true,
      status: 'succeeded',
    },
  );
});

test('unresolved identities keep a complete scan partial', () => {
  const outcome = deriveProductHistoryGapOutcome({
    productsFailed: 0,
    productsFetched: 0,
    productsRejected: 0,
    limit: null,
    summary: {
      ...historyOnlySummary,
      unresolvedLineItems: 3,
      unresolvedSkus: 2,
    },
  });
  assert.equal(outcome.gapClosed, false);
  assert.equal(outcome.status, 'partial');
  assert.match(outcome.errorMessage, /^2 unresolved SKU identity/);
});

test('API failures remain visible even when no identity is unresolved', () => {
  const outcome = deriveProductHistoryGapOutcome({
    productsFailed: 1,
    productsFetched: 1,
    productsRejected: 0,
    limit: null,
    summary: historyOnlySummary,
  });
  assert.equal(outcome.gapClosed, true);
  assert.equal(outcome.status, 'partial');
  assert.match(outcome.errorMessage, /^1 API\/transport failure/);
});

test('a scan with no successful detail response is failed', () => {
  const outcome = deriveProductHistoryGapOutcome({
    productsFailed: 1,
    productsFetched: 0,
    productsRejected: 0,
    limit: null,
    summary: historyOnlySummary,
  });
  assert.equal(outcome.gapClosed, true);
  assert.equal(outcome.status, 'failed');
});
