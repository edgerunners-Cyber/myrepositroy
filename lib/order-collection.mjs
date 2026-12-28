export function orderCursorCanAdvance({
  paginationComplete,
  firstTotalCount,
  lastTotalCount,
  returnedCount,
  distinctCount,
}) {
  return (
    paginationComplete === true &&
    Number.isSafeInteger(firstTotalCount) &&
    firstTotalCount >= 0 &&
    firstTotalCount === lastTotalCount &&
    returnedCount === firstTotalCount &&
    distinctCount === firstTotalCount
  );
}

export function selectCompletedOrderWatermark({
  baselineCursor,
  incrementalCursor,
  lookbackSeconds,
  upperBoundaryEpoch,
}) {
  if (baselineCursor?.cursor?.complete !== true || !baselineCursor.watermark) {
    throw new Error('Order incremental collection requires a completed baseline');
  }
  const baselineWatermark = baselineCursor.watermark;
  const incrementalWatermark =
    incrementalCursor?.cursor?.complete === true
      ? incrementalCursor.watermark
      : null;
  const previousWatermark = incrementalWatermark ?? baselineWatermark;
  const previousEpoch = Math.floor(new Date(previousWatermark).getTime() / 1000);
  if (!Number.isSafeInteger(previousEpoch) || previousEpoch < 0) {
    throw new Error('Order cursor has an invalid watermark');
  }
  const windowStartEpoch = Math.max(0, previousEpoch - lookbackSeconds);
  if (upperBoundaryEpoch <= windowStartEpoch) {
    throw new Error('Incremental update window is empty');
  }
  return {
    previousWatermark,
    previousEpoch,
    windowStartEpoch,
    effectiveWatermark: new Date(
      Math.max(
        new Date(previousWatermark).getTime(),
        upperBoundaryEpoch * 1000,
      ),
    ),
  };
}
