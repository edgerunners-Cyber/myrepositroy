const defaultMaxConsecutiveEmptyPages = 5;
export const IDENTITY_VIDEO_PAGE_SIZE = 20;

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
  if (nextCursor === null || nextCursor === undefined || nextCursor === '') {
    return {
      action: 'fail',
      kind: 'missing_next_cursor',
      consecutiveEmptyPages: nextConsecutiveEmptyPages,
      error: `${toolName} reported has_more without a new usable cursor`,
    };
  }

  const normalizedCursor = String(nextCursor);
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
