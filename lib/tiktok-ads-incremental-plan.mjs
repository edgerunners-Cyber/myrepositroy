const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RECONCILE_HOURS = 24;
export const DEFAULT_LOOKBACK_DAYS = 7;

export function shiftDate(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date: ${dateText}`);
  }
  return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

export function dateInTimeZone(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

export function buildIncrementalPlan({
  now = new Date(),
  timeZone,
  previous = null,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  reconcileHours = DEFAULT_RECONCILE_HOURS,
  forceReconcile = false,
}) {
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1) {
    throw new Error('lookbackDays must be a positive integer');
  }
  if (!Number.isFinite(reconcileHours) || reconcileHours <= 0) {
    throw new Error('reconcileHours must be positive');
  }
  const today = dateInTimeZone(now, timeZone);
  const previousSuccess = previous?.lastReconcileSuccessAt
    ? new Date(previous.lastReconcileSuccessAt)
    : null;
  const previousValid =
    previousSuccess instanceof Date && !Number.isNaN(previousSuccess.getTime());
  const reconcileDue =
    forceReconcile ||
    !previousValid ||
    now.getTime() - previousSuccess.getTime() >=
      reconcileHours * 60 * 60 * 1000;
  const start = reconcileDue
    ? shiftDate(today, -(lookbackDays - 1))
    : shiftDate(today, -1);
  return {
    today,
    startDate: start,
    endDate: today,
    windowKind: reconcileDue ? 'reconciliation' : 'rolling',
    reconcileDue,
  };
}

export function shouldAdvanceSuccessWatermark({
  success,
  complete,
  truncated,
  failedScopes = [],
}) {
  return (
    success === true &&
    complete === true &&
    truncated !== true &&
    Array.isArray(failedScopes) &&
    failedScopes.length === 0
  );
}

export function planHour(endDate, page, pageSize = 1000) {
  return {
    start_date: endDate,
    end_date: endDate,
    page,
    page_size: pageSize,
  };
}
