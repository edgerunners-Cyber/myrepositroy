export const PACKAGE_PAGE_CAP = 10_000;

function positiveInteger(value, name, allowZero = false) {
  const number = Number(value);
  if (
    !Number.isSafeInteger(number) ||
    (allowZero ? number < 0 : number <= 0)
  ) {
    throw new Error(`${name} must be ${allowZero ? 'zero or ' : ''}positive`);
  }
  return number;
}

function epochSeconds(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (value instanceof Date || typeof value === 'number') {
    const milliseconds = value instanceof Date
      ? value.getTime()
      : value > 1_000_000_000_000
        ? value
        : value * 1000;
    return Number.isFinite(milliseconds)
      ? Math.floor(milliseconds / 1000)
      : null;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return Math.floor(
      numeric > 1_000_000_000_000 ? numeric / 1000 : numeric,
    );
  }
  const milliseconds = value instanceof Date
    ? value.getTime()
    : Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    return null;
  }
  return Math.floor(milliseconds / 1000);
}

function monthWindows(lowerEpoch, upperEpoch) {
  const windows = [];
  let boundary = lowerEpoch;
  while (boundary < upperEpoch) {
    const date = new Date(boundary * 1000);
    const nextMonth = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      1,
    ) / 1000;
    const nextBoundary = Math.min(nextMonth, upperEpoch);
    windows.push({
      updateTimeGe: null,
      updateTimeLt: null,
      createTimeGe: boundary,
      createTimeLt: nextBoundary,
    });
    boundary = nextBoundary;
  }
  return windows;
}

export function parsePackageCollectorOptions(argv = []) {
  let requestedMode = 'auto';
  let lookbackMinutes = 1440;
  let reconcileHours = 168;
  let indexLagSeconds = 120;
  let concurrency = 32;
  let intervalMs = 25;

  for (const argument of argv) {
    if (argument === '--full') {
      requestedMode = 'full';
    } else if (argument === '--incremental') {
      requestedMode = 'incremental';
    } else if (argument.startsWith('--mode=')) {
      requestedMode = argument.slice('--mode='.length);
    } else if (argument.startsWith('--lookback-minutes=')) {
      lookbackMinutes = positiveInteger(
        argument.slice('--lookback-minutes='.length),
        '--lookback-minutes',
      );
    } else if (argument.startsWith('--reconcile-hours=')) {
      reconcileHours = positiveInteger(
        argument.slice('--reconcile-hours='.length),
        '--reconcile-hours',
      );
    } else if (argument.startsWith('--index-lag-seconds=')) {
      indexLagSeconds = positiveInteger(
        argument.slice('--index-lag-seconds='.length),
        '--index-lag-seconds',
        true,
      );
    } else if (argument.startsWith('--concurrency=')) {
      concurrency = positiveInteger(
        argument.slice('--concurrency='.length),
        '--concurrency',
      );
      if (concurrency > 32) {
        throw new Error('--concurrency must be an integer from 1 to 32');
      }
    } else if (argument.startsWith('--interval-ms=')) {
      intervalMs = positiveInteger(
        argument.slice('--interval-ms='.length),
        '--interval-ms',
      );
      if (intervalMs < 20) {
        throw new Error('--interval-ms must be at least 20');
      }
    } else {
      throw new Error(`Unsupported collector argument: ${argument}`);
    }
  }

  if (!['auto', 'full', 'incremental'].includes(requestedMode)) {
    throw new Error('--mode must be auto, full, or incremental');
  }
  return {
    requestedMode,
    lookbackSeconds: lookbackMinutes * 60,
    reconcileIntervalSeconds: reconcileHours * 3600,
    indexLagSeconds,
    concurrency,
    intervalMs,
  };
}

export function resolvePackageCollectionPlan({
  requestedMode = 'auto',
  fullCursor = null,
  incrementalCursor = null,
  historyStartEpoch,
  nowEpochSeconds,
  lookbackSeconds,
  reconcileIntervalSeconds,
  indexLagSeconds = 120,
}) {
  if (!['auto', 'full', 'incremental'].includes(requestedMode)) {
    throw new Error('requestedMode must be auto, full, or incremental');
  }
  const historyStart = positiveInteger(
    historyStartEpoch,
    'historyStartEpoch',
  );
  const nowEpoch = positiveInteger(nowEpochSeconds, 'nowEpochSeconds');
  const lookback = positiveInteger(
    lookbackSeconds,
    'lookbackSeconds',
    true,
  );
  const reconcileInterval = positiveInteger(
    reconcileIntervalSeconds,
    'reconcileIntervalSeconds',
  );
  const lag = positiveInteger(indexLagSeconds, 'indexLagSeconds', true);

  const full = fullCursor?.cursor ?? null;
  const fullComplete = full?.complete === true;
  const lastFullEpoch = fullComplete
    ? (
      epochSeconds(fullCursor.last_success_at) ??
      epochSeconds(full.coverage_to)
    )
    : null;
  let mode = requestedMode;
  if (mode === 'auto') {
    if (!fullComplete) {
      mode = 'full';
    } else if (
      lastFullEpoch === null ||
      nowEpoch - lastFullEpoch >= reconcileInterval
    ) {
      mode = 'full';
    } else {
      mode = 'incremental';
    }
  }
  if (mode === 'incremental' && !fullComplete) {
    throw new Error('Incremental package collection requires a complete baseline');
  }

  if (mode === 'full') {
    return {
      mode,
      coverageFromEpoch: historyStart,
      coverageToEpoch: nowEpoch,
      windowStartEpoch: null,
      windowEndEpoch: null,
      previousWatermarkEpoch: null,
      lookbackSeconds: 0,
      windows: monthWindows(historyStart, nowEpoch),
      reconcileDue:
        fullComplete &&
        (lastFullEpoch === null ||
          nowEpoch - lastFullEpoch >= reconcileInterval),
    };
  }

  const previousWatermarkEpoch =
    incrementalCursor?.cursor?.complete === true
      ? epochSeconds(incrementalCursor.watermark)
      : epochSeconds(full.coverage_to);
  if (previousWatermarkEpoch === null) {
    throw new Error('Package baseline has no valid coverage watermark');
  }
  const windowEndEpoch = Math.max(0, nowEpoch - lag);
  const windowStartEpoch = Math.max(
    0,
    previousWatermarkEpoch - lookback,
  );
  if (windowEndEpoch <= windowStartEpoch) {
    throw new Error('Package incremental update window is empty');
  }
  return {
    mode,
    coverageFromEpoch: full.coverage_from ?? null,
    coverageToEpoch: full.coverage_to ?? null,
    windowStartEpoch,
    windowEndEpoch,
    previousWatermarkEpoch,
    lookbackSeconds: lookback,
    windows: [{
      updateTimeGe: windowStartEpoch,
      updateTimeLt: windowEndEpoch,
      createTimeGe: null,
      createTimeLt: null,
    }],
    reconcileDue: false,
  };
}

export function packageWindowNeedsSplit(totalCount, cap = PACKAGE_PAGE_CAP) {
  if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error('totalCount must be a non-negative integer');
  }
  return totalCount >= positiveInteger(cap, 'cap');
}

export function packageWindowComplete({
  totalCount,
  observedCount,
  distinctCount,
  consistentTotalCount,
}) {
  return (
    totalCount === consistentTotalCount &&
    distinctCount === totalCount &&
    observedCount === totalCount
  );
}

export function packageRowTimeInWindow(
  row,
  {
    sortField,
    timeGe,
    timeLt,
  },
) {
  if (!['create_time', 'update_time'].includes(sortField)) {
    throw new Error(`Unsupported package sort field: ${sortField}`);
  }
  const raw = Number(row?.[sortField]);
  if (!Number.isFinite(raw) || raw <= 0) {
    return false;
  }
  const seconds = raw > 1_000_000_000_000
    ? Math.floor(raw / 1000)
    : Math.floor(raw);
  return seconds >= timeGe && seconds < timeLt;
}
