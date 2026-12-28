export function deriveProductHistoryGapOutcome({
  productsFailed,
  productsFetched,
  productsRejected,
  limit,
  summary,
}) {
  const selectedScopeComplete = productsFailed === 0 && productsRejected === 0;
  const gapClosed =
    summary.unresolvedLineItems === 0 &&
    summary.missingProductIdLines === 0 &&
    summary.missingSkuIdLines === 0;
  const status = !selectedScopeComplete
    ? productsFetched > 0
      ? 'partial'
      : 'failed'
    : limit === null && !gapClosed
      ? 'partial'
      : 'succeeded';

  let errorMessage = null;
  if (status !== 'succeeded') {
    errorMessage =
      productsFailed > 0 || productsRejected > 0
        ? `${productsFailed} API/transport failure(s), ` +
          `${productsRejected} rejected detail response(s); ` +
          `${summary.unresolvedSkus} unresolved SKU identity(ies)`
        : `${summary.unresolvedSkus} unresolved SKU identity(ies); ` +
          `${summary.observedHistoricalOnlySkus} official order-history-only ` +
          'identity(ies) remain outside current catalog';
  }

  return { errorMessage, gapClosed, status };
}
