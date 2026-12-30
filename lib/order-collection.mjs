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

function safeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function unverified(reason) {
  return {
    verified: false,
    status: 'unverified',
    reason,
  };
}

export function resolveOrderCollectionCoverage(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return unverified('missing_metadata');
  }
  const mode = metadata.mode;
  if (!['baseline', 'incremental'].includes(mode)) {
    return unverified('invalid_mode');
  }
  const upperBoundaryEpoch = safeEpoch(metadata.upperBoundaryEpoch);
  if (upperBoundaryEpoch === null) {
    return unverified('invalid_upper_boundary');
  }
  const windowStartEpoch = mode === 'baseline'
    ? 0
    : safeEpoch(metadata.windowStartEpoch);
  if (windowStartEpoch === null || windowStartEpoch >= upperBoundaryEpoch) {
    return unverified('invalid_window');
  }
  const counts = metadata.counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    return unverified('missing_counts');
  }
  const pages = Number.isSafeInteger(counts.pages) && counts.pages > 0
    ? counts.pages
    : null;
  const returnedCount = Number.isSafeInteger(counts.ordersReturned)
    && counts.ordersReturned >= 0
    ? counts.ordersReturned
    : null;
  const distinctCount = Number.isSafeInteger(counts.distinctOrderIds)
    && counts.distinctOrderIds >= 0
    ? counts.distinctOrderIds
    : null;
  const firstTotalCount = Number.isSafeInteger(metadata.firstTotalCount)
    && metadata.firstTotalCount >= 0
    ? metadata.firstTotalCount
    : null;
  const lastTotalCount = Number.isSafeInteger(metadata.lastTotalCount)
    && metadata.lastTotalCount >= 0
    ? metadata.lastTotalCount
    : null;
  const qualityIssues = counts.qualityIssues ?? 0;
  const duplicateOrderAppearances = counts.duplicateOrderAppearances ?? 0;
  if (
    pages === null
    || returnedCount === null
    || distinctCount === null
    || firstTotalCount === null
    || lastTotalCount === null
  ) {
    return unverified('invalid_counts');
  }
  if (
    firstTotalCount !== lastTotalCount
    || returnedCount !== firstTotalCount
    || distinctCount !== firstTotalCount
  ) {
    return unverified('count_mismatch');
  }
  if (
    !Number.isSafeInteger(qualityIssues)
    || qualityIssues < 0
    || qualityIssues !== 0
  ) {
    return unverified('quality_issues');
  }
  if (
    !Number.isSafeInteger(duplicateOrderAppearances)
    || duplicateOrderAppearances < 0
    || duplicateOrderAppearances !== 0
  ) {
    return unverified('duplicate_orders');
  }
  return {
    verified: true,
    status: 'complete',
    mode,
    sort_field: metadata.sortField ?? null,
    window_start_epoch: windowStartEpoch,
    covered_through_epoch: upperBoundaryEpoch,
    window_start_at: new Date(windowStartEpoch * 1000).toISOString(),
    covered_through_at: new Date(upperBoundaryEpoch * 1000).toISOString(),
    pages,
    api_total_count: firstTotalCount,
    returned_count: returnedCount,
    distinct_count: distinctCount,
    quality_issues: qualityIssues,
    duplicate_order_appearances: duplicateOrderAppearances,
  };
}

export function mergeOrderCoverageWindows(windows) {
  const normalized = windows
    .map((window) => ({
      startEpoch: safeEpoch(window.startEpoch),
      endEpoch: safeEpoch(window.endEpoch),
      runId: window.runId ?? null,
    }))
    .filter(
      (window) =>
        window.startEpoch !== null
        && window.endEpoch !== null
        && window.startEpoch < window.endEpoch,
    )
    .sort((left, right) => left.startEpoch - right.startEpoch);
  const merged = [];
  for (const window of normalized) {
    const previous = merged.at(-1);
    if (!previous || window.startEpoch > previous.endEpoch) {
      merged.push({ ...window });
      continue;
    }
    if (window.endEpoch > previous.endEpoch) {
      previous.endEpoch = window.endEpoch;
      previous.runId = window.runId;
    }
  }
  return merged;
}

function validBusinessDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
  );
}

export function classifyOrderDateCoverage({
  businessDate,
  localCount,
  coverageWindows,
}) {
  if (!validBusinessDate(businessDate)) {
    throw new Error('businessDate must be YYYY-MM-DD');
  }
  if (!Number.isSafeInteger(localCount) || localCount < 0) {
    throw new Error('localCount must be a non-negative integer');
  }
  const dayStartEpoch = Math.floor(
    Date.parse(`${businessDate}T00:00:00+08:00`) / 1000,
  );
  const dayEndEpoch = dayStartEpoch + 86_400;
  let coveredThroughEpoch = dayStartEpoch;
  for (const window of mergeOrderCoverageWindows(coverageWindows)) {
    if (window.startEpoch > coveredThroughEpoch) break;
    if (window.endEpoch > coveredThroughEpoch) {
      coveredThroughEpoch = window.endEpoch;
    }
  }
  const dayComplete = coveredThroughEpoch >= dayEndEpoch;
  if (localCount > 0) {
    return {
      status: 'observed',
      local_count: localCount,
      coverage_started: coveredThroughEpoch > dayStartEpoch,
      covered_through_epoch: coveredThroughEpoch > dayStartEpoch
        ? coveredThroughEpoch
        : null,
      covered_through_at: coveredThroughEpoch > dayStartEpoch
        ? new Date(coveredThroughEpoch * 1000).toISOString()
        : null,
      day_complete: dayComplete,
    };
  }
  if (dayComplete) {
    return {
      status: 'covered_zero',
      local_count: 0,
      coverage_started: true,
      covered_through_epoch: coveredThroughEpoch,
      covered_through_at: new Date(coveredThroughEpoch * 1000).toISOString(),
      day_complete: true,
    };
  }
  if (coveredThroughEpoch > dayStartEpoch) {
    return {
      status: 'covered_partial_zero',
      local_count: 0,
      coverage_started: true,
      covered_through_epoch: coveredThroughEpoch,
      covered_through_at: new Date(coveredThroughEpoch * 1000).toISOString(),
      day_complete: false,
    };
  }
  return {
    status: 'not_yet_covered',
    local_count: 0,
    coverage_started: false,
    covered_through_epoch: null,
    covered_through_at: null,
    day_complete: false,
  };
}
