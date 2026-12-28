const defaultMaxConsecutiveEmptyPages = 5;
const defaultCheckpointSeenCursorLimit = 100;
export const IDENTITY_VIDEO_PAGE_SIZE = 20;
const identityItemTimeCursorTypes = new Set(['BC_AUTH_TT', 'TT_USER']);
const officialSourceScopeLimitations = new Set([
  'identity_unavailable',
  'empty_page_without_item_time_cursor',
]);

function isOfficialSourceScopeLimitation(result) {
  return (
    result?.toolName === 'identity_video_get' &&
    result.ok === false &&
    result.complete === false &&
    result.truncated !== true &&
    officialSourceScopeLimitations.has(result.pagination?.failureKind)
  );
}

export function classifyIncrementalCollectionOutcome(results = []) {
  const incompleteScopes = results.filter(
    (result) => !result.ok || !result.complete,
  );
  const sourceScopeLimitations = incompleteScopes.filter(
    isOfficialSourceScopeLimitation,
  );
  const collectorFailures = incompleteScopes.filter(
    (result) => !isOfficialSourceScopeLimitation(result),
  );
  return {
    status: collectorFailures.length === 0 ? 'succeeded' : 'partial',
    errorMessage:
      collectorFailures.length === 0
        ? null
        : `${collectorFailures.length} incremental scope(s) incomplete`,
    incompleteScopes,
    sourceScopeLimitations,
    collectorFailures,
  };
}

function usesIdentityItemTimeCursor(toolName, identityType) {
  return (
    toolName === 'identity_video_get' &&
    identityItemTimeCursorTypes.has(String(identityType ?? '').toUpperCase())
  );
}

export function parseOfficialMcpText(text) {
  try {
    return { parsed: JSON.parse(text), parseError: null };
  } catch (error) {
    return {
      parsed: null,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

export function classifyOfficialCursorFailure({
  apiCode,
  apiMessage,
  parseError,
  error,
  toolName = null,
} = {}) {
  const code =
    apiCode === null || apiCode === undefined ? '' : String(apiCode);
  const message = [apiMessage, parseError, error]
    .filter((value) => value !== null && value !== undefined)
    .map((value) => String(value))
    .join(' ');

  if (
    code === '51041' ||
    /internal service error|try in sometime/i.test(message)
  ) {
    return {
      kind: 'official_internal_error',
      retryable: true,
      maxRetries: 2,
    };
  }
  if (/rate limit exceeded|too many requests|\b429\b/i.test(message)) {
    return {
      kind: 'official_rate_limited',
      retryable: true,
      maxRetries: 6,
      minimumDelayMs: 10_000,
    };
  }
  if (
    /Unexpected token\s*['"]?</i.test(message) ||
    /is not valid JSON|<!doctype\s+html|<html[\s>]/i.test(message)
  ) {
    return {
      kind: 'invalid_json_response',
      retryable: true,
      maxRetries: 2,
    };
  }
  if (/timed out|timeout|socket hang up|connection closed/i.test(message)) {
    return {
      kind: 'mcp_transport_timeout',
      retryable: true,
      maxRetries: 2,
    };
  }
  if (
    code === '40002' &&
    /Tt4d_open_api\.GetUserInfo.*invalid character/i.test(message)
  ) {
    return {
      kind: 'upstream_user_info_parse_error',
      retryable: true,
      maxRetries: 1,
    };
  }
  if (
    toolName === 'identity_video_get' &&
    code === '40002' &&
    /failed to get user info/i.test(message)
  ) {
    return {
      kind: 'identity_unavailable',
      retryable: false,
      maxRetries: 0,
    };
  }
  if (
    code === '40001' ||
    code === '40002' ||
    /permission|finance role|failed to get user info/i.test(message)
  ) {
    return {
      kind: 'permission_or_user_error',
      retryable: false,
      maxRetries: 0,
    };
  }
  return {
    kind: 'official_api_error',
    retryable: false,
    maxRetries: 0,
  };
}

export function evaluateCursorPage({
  data,
  rowCount,
  seenCursors = new Set(),
  consecutiveEmptyPages = 0,
  maxConsecutiveEmptyPages = defaultMaxConsecutiveEmptyPages,
  toolName = 'cursor_paginate',
  identityType = null,
}) {
  const nextCursor =
    data?.cursor ?? data?.page_info?.cursor ?? data?.next_cursor ?? null;
  const hasMore =
    data?.has_more === true || data?.page_info?.has_more === true;
  const nextConsecutiveEmptyPages =
    rowCount === 0 ? consecutiveEmptyPages + 1 : 0;

  if (!hasMore) {
    return {
      action: 'complete',
      nextCursor: nextCursor === null ? null : String(nextCursor),
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
    };
  }
  const itemTimeCursor = usesIdentityItemTimeCursor(toolName, identityType);
  const normalizedCursor =
    nextCursor === null || nextCursor === undefined || nextCursor === ''
      ? null
      : String(nextCursor);
  if (itemTimeCursor && rowCount === 0) {
    return {
      action: 'fail',
      kind: 'empty_page_without_item_time_cursor',
      ...(normalizedCursor === null ? {} : { nextCursor: normalizedCursor }),
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
      error:
        `${toolName} identity_type=${String(identityType).toUpperCase()} ` +
        'returned an empty page with has_more=true; item-time cursor mode ' +
        'requires a cursor from the last returned item',
    };
  }
  if (normalizedCursor === null) {
    return {
      action: 'fail',
      kind: 'missing_next_cursor',
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
      error: `${toolName} reported has_more without a new usable cursor`,
    };
  }

  if (seenCursors.has(normalizedCursor)) {
    return {
      action: 'fail',
      kind: 'repeated_cursor',
      nextCursor: normalizedCursor,
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
      error: `${toolName} reported has_more with a repeated cursor`,
    };
  }
  if (nextConsecutiveEmptyPages > maxConsecutiveEmptyPages) {
    return {
      action: 'fail',
      kind: 'consecutive_empty_pages',
      nextCursor: normalizedCursor,
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
      error:
        `${toolName} returned ${nextConsecutiveEmptyPages} consecutive empty ` +
        `pages with has_more=true; threshold=${maxConsecutiveEmptyPages}`,
    };
  }
  return {
    action: 'continue',
    nextCursor: normalizedCursor,
    consecutiveEmptyPages: nextConsecutiveEmptyPages,
  };
}

export function retryDelayMs(attempt) {
  return Math.min(500 * 2 ** Math.max(0, attempt - 1), 4_000);
}

export function normalizeCursorCheckpoint(
  value,
  { toolName = null, identityType = null } = {},
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      nextCursor: null,
      pagesProcessed: 0,
      consecutiveEmptyPages: 0,
      seenCursors: new Set(),
      lastSuccessAt: null,
    };
  }
  const nextCursor =
    typeof value.next_cursor === 'string' && value.next_cursor !== ''
      ? value.next_cursor
      : null;
  const pagesProcessed = Number.isSafeInteger(value.pages_processed) &&
    value.pages_processed >= 0
    ? value.pages_processed
    : 0;
  const consecutiveEmptyPages =
    Number.isSafeInteger(value.consecutive_empty_pages) &&
    value.consecutive_empty_pages >= 0
      ? value.consecutive_empty_pages
      : 0;
  const lastSuccessAt =
    typeof value.last_success_at === 'string'
      ? value.last_success_at
      : null;
  if (
    usesIdentityItemTimeCursor(toolName, identityType) &&
    pagesProcessed === 0
  ) {
    return {
      nextCursor: null,
      pagesProcessed: 0,
      consecutiveEmptyPages: 0,
      seenCursors: new Set(),
      lastSuccessAt,
    };
  }
  const seenCursors = new Set(
    Array.isArray(value.seen_cursors)
      ? value.seen_cursors.filter(
          (cursor) => typeof cursor === 'string' && cursor !== '',
        )
      : [],
  );
  return {
    nextCursor,
    pagesProcessed,
    consecutiveEmptyPages,
    seenCursors,
    lastSuccessAt,
  };
}

function checkpointJson({
  nextCursor,
  pagesProcessed,
  consecutiveEmptyPages,
  seenCursors,
  lastSuccessAt,
}) {
  return {
    next_cursor: nextCursor,
    pages_processed: pagesProcessed,
    consecutive_empty_pages: consecutiveEmptyPages,
    seen_cursors: [...seenCursors].slice(-defaultCheckpointSeenCursorLimit),
    last_success_at: lastSuccessAt,
  };
}

export async function paginateOfficialCursor({
  fetchPage,
  toolName,
  baseArgs,
  count,
  maxPages,
  identityType = null,
  checkpoint = null,
  onCheckpoint = async () => {},
  maxRetriesPerScope = 6,
  retryDelay = retryDelayMs,
  sleep = async () => {},
  now = () => new Date().toISOString(),
  maxConsecutiveEmptyPages = defaultMaxConsecutiveEmptyPages,
}) {
  const normalized = normalizeCursorCheckpoint(checkpoint, {
    toolName,
    identityType,
  });
  let cursor = normalized.nextCursor;
  const seenCursors = new Set(normalized.seenCursors);
  let pagesProcessed = normalized.pagesProcessed;
  let consecutiveEmptyPages = normalized.consecutiveEmptyPages;
  let maxConsecutiveEmptyPagesSeen = consecutiveEmptyPages;
  const rows = [];
  let pagesFetched = 0;
  let retryCount = 0;
  let hasRequestedPage = false;
  const pagination = {
    resumedFromCursor: cursor,
    pagesProcessedBeforeResume: normalized.pagesProcessed,
    firstRequestedCursor: null,
    lastRequestedCursor: null,
    firstReturnedCursor: null,
    lastReturnedCursor: null,
    retryCount: 0,
    consecutiveEmptyPages: 0,
    maxConsecutiveEmptyPages: 0,
    maxAllowedConsecutiveEmptyPages: maxConsecutiveEmptyPages,
    identityType:
      identityType === null || identityType === undefined
        ? null
        : String(identityType).toUpperCase(),
    cursorMode: usesIdentityItemTimeCursor(toolName, identityType)
      ? 'last_returned_item_time'
      : 'opaque',
  };
  const snapshotPagination = (kind = null) => ({
    ...pagination,
    retryCount,
    consecutiveEmptyPages,
    maxConsecutiveEmptyPages: maxConsecutiveEmptyPagesSeen,
    failureKind: kind,
  });

  for (let page = 0; page < maxPages; page += 1) {
    const args = { ...baseArgs, count };
    if (cursor) {
      args.cursor = cursor;
    }
    if (!hasRequestedPage) {
      pagination.firstRequestedCursor = cursor;
      hasRequestedPage = true;
    }
    pagination.lastRequestedCursor = cursor;

    let response;
    let attempt = 1;
    while (true) {
      response = await fetchPage({ args, attempt });
      pagesFetched += 1;
      if (response.ok) {
        break;
      }
      const failure = response.failure ?? classifyOfficialCursorFailure({
        error: response.error,
        toolName,
      });
      const canRetry =
        failure.retryable === true &&
        attempt <= failure.maxRetries &&
        retryCount < maxRetriesPerScope;
      if (!canRetry) {
        return {
          ok: false,
          complete: false,
          truncated: false,
          rows,
          pagesFetched,
          pagination: snapshotPagination(failure.kind),
          checkpoint: checkpointJson({
            nextCursor: cursor,
            pagesProcessed,
            consecutiveEmptyPages,
            seenCursors,
            lastSuccessAt: normalized.lastSuccessAt,
          }),
          error: response.error,
        };
      }
      retryCount += 1;
      const minimumDelayMs = Number.isSafeInteger(failure.minimumDelayMs)
        ? failure.minimumDelayMs
        : 0;
      await sleep(Math.max(retryDelay(attempt), minimumDelayMs));
      attempt += 1;
    }

    rows.push(...response.rows);
    const decision = evaluateCursorPage({
      data: response.data,
      rowCount: response.rows.length,
      seenCursors,
      consecutiveEmptyPages,
      maxConsecutiveEmptyPages,
      toolName,
      identityType,
    });
    consecutiveEmptyPages = decision.consecutiveEmptyPages;
    maxConsecutiveEmptyPagesSeen = Math.max(
      maxConsecutiveEmptyPagesSeen,
      consecutiveEmptyPages,
    );
    pagesProcessed += 1;
    if (decision.nextCursor !== null && decision.nextCursor !== undefined) {
      if (pagination.firstReturnedCursor === null) {
        pagination.firstReturnedCursor = decision.nextCursor;
      }
      pagination.lastReturnedCursor = decision.nextCursor;
    }
    if (decision.action === 'complete') {
      await onCheckpoint(null);
      return {
        ok: true,
        complete: true,
        truncated: false,
        rows,
        pagesFetched,
        pagination: snapshotPagination(),
        checkpoint: null,
      };
    }
    if (decision.action === 'fail') {
      return {
        ok: false,
        complete: false,
        truncated: false,
        rows,
        pagesFetched,
        pagination: snapshotPagination(decision.kind),
        checkpoint: checkpointJson({
          nextCursor: cursor,
          pagesProcessed: Math.max(0, pagesProcessed - 1),
          consecutiveEmptyPages:
            Math.max(0, consecutiveEmptyPages - (response.rows.length === 0 ? 1 : 0)),
          seenCursors,
          lastSuccessAt: normalized.lastSuccessAt,
        }),
        error: decision.error,
      };
    }
    seenCursors.add(decision.nextCursor);
    cursor = decision.nextCursor;
    const nextCheckpoint = checkpointJson({
      nextCursor: cursor,
      pagesProcessed,
      consecutiveEmptyPages,
      seenCursors,
      lastSuccessAt: now(),
    });
    await onCheckpoint(nextCheckpoint);
  }
  return {
    ok: true,
    complete: false,
    truncated: true,
    rows,
    pagesFetched,
    pagination: snapshotPagination('max_pages_reached'),
    checkpoint: checkpointJson({
      nextCursor: cursor,
      pagesProcessed,
      consecutiveEmptyPages,
      seenCursors,
      lastSuccessAt: normalized.lastSuccessAt,
    }),
    error: `${toolName} reached cursor maxPages=${maxPages}; success watermark stays unchanged`,
  };
}
