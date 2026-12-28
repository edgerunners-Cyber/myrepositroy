import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IDENTITY_VIDEO_PAGE_SIZE,
  classifyIncrementalCollectionOutcome,
  classifyOfficialCursorFailure,
  evaluateCursorPage,
  normalizeCursorCheckpoint,
  paginateOfficialCursor,
  parseOfficialMcpText,
} from '../lib/tiktok-ads-cursor.mjs';

test('identity video pagination stays within the official count limit', () => {
  assert.equal(IDENTITY_VIDEO_PAGE_SIZE, 20);
});

test('official MCP text parser separates valid JSON from HTML responses', () => {
  assert.deepEqual(parseOfficialMcpText('{"code":0,"data":{}}'), {
    parsed: { code: 0, data: {} },
    parseError: null,
  });

  const html = parseOfficialMcpText('<html>\n<head></head></html>');
  assert.equal(html.parsed, null);
  assert.match(html.parseError, /Unexpected token/);
});

test('transient official cursor failures receive bounded retry policies', () => {
  assert.deepEqual(
    classifyOfficialCursorFailure({
      apiCode: 51041,
      apiMessage: 'Internal service error.Please try in sometime.',
    }),
    {
      kind: 'official_internal_error',
      retryable: true,
      maxRetries: 2,
    },
  );
  assert.equal(
    classifyOfficialCursorFailure({
      error: 'tool call timed out awaiting tools/call after 120s',
    }).kind,
    'mcp_transport_timeout',
  );
  assert.equal(
    classifyOfficialCursorFailure({
      parseError:
        'Unexpected token \'<\', "<html>\\n<he"... is not valid JSON',
    }).kind,
    'invalid_json_response',
  );
  assert.deepEqual(
    classifyOfficialCursorFailure({
      parseError: 'Unexpected token \'r\', "rate limit exceeded" is not valid JSON',
    }),
    {
      kind: 'official_rate_limited',
      retryable: true,
      maxRetries: 6,
      minimumDelayMs: 10_000,
    },
  );
  assert.equal(
    classifyOfficialCursorFailure({
      apiCode: 40002,
      apiMessage:
        "Tt4d_open_api.GetUserInfo : invalid character 'u' looking for beginning of value.",
    }).maxRetries,
    1,
  );
});

test('permission and user errors are not retried', () => {
  assert.deepEqual(
    classifyOfficialCursorFailure({
      apiCode: 40002,
      apiMessage: 'Failed to get user info.',
    }),
    {
      kind: 'permission_or_user_error',
      retryable: false,
      maxRetries: 0,
    },
  );
});

test('identity video user-info failures are classified separately', () => {
  assert.deepEqual(
    classifyOfficialCursorFailure({
      apiCode: 40002,
      apiMessage: 'Failed to get user info.',
      toolName: 'identity_video_get',
    }),
    {
      kind: 'identity_unavailable',
      retryable: false,
      maxRetries: 0,
    },
  );
});

test('known official identity limitations do not turn a completed run into a collector failure', () => {
  const outcome = classifyIncrementalCollectionOutcome([
    {
      scopeKey: 'identity-ok',
      toolName: 'identity_video_get',
      ok: true,
      complete: true,
      truncated: false,
      pagination: null,
    },
    {
      scopeKey: 'identity-unavailable',
      toolName: 'identity_video_get',
      ok: false,
      complete: false,
      truncated: false,
      pagination: { failureKind: 'identity_unavailable' },
    },
    {
      scopeKey: 'identity-empty-contract',
      toolName: 'identity_video_get',
      ok: false,
      complete: false,
      truncated: false,
      pagination: { failureKind: 'empty_page_without_item_time_cursor' },
    },
  ]);

  assert.equal(outcome.status, 'succeeded');
  assert.equal(outcome.errorMessage, null);
  assert.equal(outcome.incompleteScopes.length, 2);
  assert.equal(outcome.sourceScopeLimitations.length, 2);
  assert.equal(outcome.collectorFailures.length, 0);
  assert.deepEqual(
    outcome.sourceScopeLimitations.map((item) => item.scopeKey),
    ['identity-unavailable', 'identity-empty-contract'],
  );
});

test('real collector failures remain partial and are never masked as source limitations', () => {
  const outcome = classifyIncrementalCollectionOutcome([
    {
      scopeKey: 'transport-error',
      toolName: 'identity_video_get',
      ok: false,
      complete: false,
      truncated: false,
      pagination: { failureKind: 'mcp_transport_timeout' },
    },
    {
      scopeKey: 'truncated',
      toolName: 'identity_video_get',
      ok: true,
      complete: false,
      truncated: true,
      pagination: { failureKind: 'max_pages_reached' },
    },
    {
      scopeKey: 'wrong-tool',
      toolName: 'report_get',
      ok: false,
      complete: false,
      truncated: false,
      pagination: { failureKind: 'identity_unavailable' },
    },
  ]);

  assert.equal(outcome.status, 'partial');
  assert.equal(
    outcome.errorMessage,
    '3 incremental scope(s) incomplete',
  );
  assert.equal(outcome.sourceScopeLimitations.length, 0);
  assert.equal(outcome.collectorFailures.length, 3);
});

test('cursor checkpoints normalize persisted fields safely', () => {
  const checkpoint = normalizeCursorCheckpoint({
    next_cursor: 'cursor-2',
    pages_processed: 3,
    consecutive_empty_pages: 1,
    seen_cursors: ['cursor-1', 'cursor-2', '', 42],
    last_success_at: '2026-12-28T08:00:00.000Z',
  });
  assert.equal(checkpoint.nextCursor, 'cursor-2');
  assert.equal(checkpoint.pagesProcessed, 3);
  assert.equal(checkpoint.consecutiveEmptyPages, 1);
  assert.deepEqual([...checkpoint.seenCursors], ['cursor-1', 'cursor-2']);
  assert.equal(checkpoint.lastSuccessAt, '2026-12-28T08:00:00.000Z');

  assert.deepEqual(normalizeCursorCheckpoint(null), {
    nextCursor: null,
    pagesProcessed: 0,
    consecutiveEmptyPages: 0,
    seenCursors: new Set(),
    lastSuccessAt: null,
  });
});

test('cursor pagination resumes, checkpoints each page, and clears on completion', async () => {
  const requestedCursors = [];
  const checkpoints = [];
  const responses = [
    {
      ok: true,
      rows: [{ id: 1 }],
      data: { has_more: true, cursor: 'cursor-3' },
    },
    {
      ok: true,
      rows: [{ id: 2 }],
      data: { has_more: false, cursor: null },
    },
  ];
  const result = await paginateOfficialCursor({
    fetchPage: async ({ args }) => {
      requestedCursors.push(args.cursor);
      return responses.shift();
    },
    toolName: 'identity_video_get',
    baseArgs: { advertiser_id: '1' },
    count: 20,
    maxPages: 10,
    identityType: 'BC_AUTH_TT',
    checkpoint: {
      next_cursor: 'cursor-2',
      pages_processed: 3,
      consecutive_empty_pages: 0,
      seen_cursors: ['cursor-1', 'cursor-2'],
      last_success_at: '2026-12-28T08:00:00.000Z',
    },
    onCheckpoint: async (value) => checkpoints.push(value),
    now: () => '2026-12-28T08:01:00.000Z',
  });

  assert.deepEqual(requestedCursors, ['cursor-2', 'cursor-3']);
  assert.equal(result.ok, true);
  assert.equal(result.complete, true);
  assert.equal(result.checkpoint, null);
  assert.deepEqual(result.rows, [{ id: 1 }, { id: 2 }]);
  assert.equal(result.pagination.resumedFromCursor, 'cursor-2');
  assert.equal(result.pagination.pagesProcessedBeforeResume, 3);
  assert.equal(result.pagination.cursorMode, 'last_returned_item_time');
  assert.equal(checkpoints.length, 2);
  assert.deepEqual(checkpoints[0], {
    next_cursor: 'cursor-3',
    pages_processed: 4,
    consecutive_empty_pages: 0,
    seen_cursors: ['cursor-1', 'cursor-2', 'cursor-3'],
    last_success_at: '2026-12-28T08:01:00.000Z',
  });
  assert.equal(checkpoints[1], null);
});

test('cursor truncation and terminal failure keep the last usable checkpoint', async () => {
  const truncated = await paginateOfficialCursor({
    fetchPage: async () => ({
      ok: true,
      rows: [{ id: 1 }],
      data: { has_more: true, cursor: 'cursor-2' },
    }),
    toolName: 'identity_video_get',
    baseArgs: { advertiser_id: '1' },
    count: 20,
    maxPages: 1,
  });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.complete, false);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.checkpoint.next_cursor, 'cursor-2');
  assert.equal(truncated.pagination.failureKind, 'max_pages_reached');

  const failed = await paginateOfficialCursor({
    fetchPage: async () => ({
      ok: false,
      rows: [],
      error: 'identity_video_get failed: code=40002 message=Failed to get user info.',
      failure: {
        kind: 'identity_unavailable',
        retryable: false,
        maxRetries: 0,
      },
    }),
    toolName: 'identity_video_get',
    baseArgs: { advertiser_id: '1' },
    count: 20,
    maxPages: 10,
    checkpoint: {
      next_cursor: 'cursor-2',
      pages_processed: 3,
      consecutive_empty_pages: 0,
      seen_cursors: ['cursor-1', 'cursor-2'],
      last_success_at: '2026-12-28T08:00:00.000Z',
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.complete, false);
  assert.equal(failed.pagination.failureKind, 'identity_unavailable');
  assert.equal(failed.checkpoint.next_cursor, 'cursor-2');
  assert.equal(failed.checkpoint.pages_processed, 3);
});

test('rate-limited pages honor the official retry floor', async () => {
  const sleeps = [];
  const responses = [
    {
      ok: false,
      rows: [],
      error: 'rate limit exceeded',
      failure: {
        kind: 'official_rate_limited',
        retryable: true,
        maxRetries: 6,
        minimumDelayMs: 10_000,
      },
    },
    {
      ok: true,
      rows: [{ id: 1 }],
      data: { has_more: false, cursor: null },
    },
  ];
  const result = await paginateOfficialCursor({
    fetchPage: async () => responses.shift(),
    toolName: 'identity_video_get',
    baseArgs: { advertiser_id: '1' },
    count: 20,
    maxPages: 2,
    retryDelay: () => 500,
    sleep: async (milliseconds) => sleeps.push(milliseconds),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(sleeps, [10_000]);
});

test('has_more=false completes even when the final page is empty', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: false, video_list: [] },
      rowCount: 0,
      toolName: 'identity_video_get',
    }),
    {
      action: 'complete',
      nextCursor: null,
      consecutiveEmptyPages: 1,
    },
  );
});

test('empty page with a new cursor continues within the finite threshold', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor: 'cursor-2' },
      rowCount: 0,
      consecutiveEmptyPages: 0,
      maxConsecutiveEmptyPages: 2,
      toolName: 'identity_video_get',
      identityType: 'AUTH_CODE',
    }),
    {
      action: 'continue',
      nextCursor: 'cursor-2',
      consecutiveEmptyPages: 1,
    },
  );
});

test('repeated empty pages continue through the configured threshold', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor: 'cursor-3' },
      rowCount: 0,
      consecutiveEmptyPages: 1,
      maxConsecutiveEmptyPages: 2,
      toolName: 'identity_video_get',
      identityType: 'AUTH_CODE',
    }),
    {
      action: 'continue',
      nextCursor: 'cursor-3',
      consecutiveEmptyPages: 2,
    },
  );
});

test('repeated empty pages fail only after exceeding the threshold', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor: 'cursor-4' },
      rowCount: 0,
      consecutiveEmptyPages: 2,
      maxConsecutiveEmptyPages: 2,
      toolName: 'identity_video_get',
      identityType: 'AUTH_CODE',
    }),
    {
      action: 'fail',
      kind: 'consecutive_empty_pages',
      nextCursor: 'cursor-4',
      consecutiveEmptyPages: 3,
      error:
        'identity_video_get returned 3 consecutive empty pages with ' +
        'has_more=true; threshold=2',
    },
  );
});

test('a non-empty page resets the consecutive empty-page count', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor: 'cursor-4' },
      rowCount: 3,
      consecutiveEmptyPages: 2,
      toolName: 'identity_video_get',
      identityType: 'AUTH_CODE',
    }),
    {
      action: 'continue',
      nextCursor: 'cursor-4',
      consecutiveEmptyPages: 0,
    },
  );
});

test('item-time identities never treat an empty page timestamp as a next cursor', () => {
  for (const identityType of ['BC_AUTH_TT', 'TT_USER']) {
    assert.deepEqual(
      evaluateCursorPage({
        data: {
          has_more: true,
          cursor: '1797568094223',
          video_list: [],
        },
        rowCount: 0,
        toolName: 'identity_video_get',
        identityType,
      }),
      {
        action: 'fail',
        kind: 'empty_page_without_item_time_cursor',
        nextCursor: '1797568094223',
        consecutiveEmptyPages: 1,
        error:
          `identity_video_get identity_type=${identityType} returned an ` +
          'empty page with has_more=true; item-time cursor mode requires a ' +
          'cursor from the last returned item',
      },
    );
  }
});

test('item-time identity pagination stops immediately on an empty page', async () => {
  const requestedCursors = [];
  const responses = [
    {
      ok: true,
      rows: [{ video_id: 'video-1' }],
      data: { has_more: true, cursor: '1797568094223' },
    },
    {
      ok: true,
      rows: [],
      data: { has_more: true, cursor: '1796879596738' },
    },
  ];
  const result = await paginateOfficialCursor({
    fetchPage: async ({ args }) => {
      requestedCursors.push(args.cursor);
      return responses.shift();
    },
    toolName: 'identity_video_get',
    identityType: 'BC_AUTH_TT',
    baseArgs: { advertiser_id: '1', identity_id: 'a57b' },
    count: 20,
    maxPages: 10,
  });
  assert.deepEqual(requestedCursors, [undefined, '1797568094223']);
  assert.equal(result.ok, false);
  assert.equal(result.complete, false);
  assert.equal(result.pagesFetched, 2);
  assert.deepEqual(result.rows, [{ video_id: 'video-1' }]);
  assert.equal(
    result.pagination.failureKind,
    'empty_page_without_item_time_cursor',
  );
  assert.equal(result.pagination.lastRequestedCursor, '1797568094223');
  assert.equal(result.pagination.lastReturnedCursor, '1796879596738');
  assert.equal(result.checkpoint.next_cursor, '1797568094223');
  assert.equal(result.checkpoint.pages_processed, 1);
});

test('item-time identity ignores a legacy empty-page checkpoint without progress', async () => {
  const requestedCursors = [];
  const result = await paginateOfficialCursor({
    fetchPage: async ({ args }) => {
      requestedCursors.push(args.cursor);
      return {
        ok: true,
        rows: [],
        data: {
          has_more: true,
          cursor: '1794749271775',
          video_list: [],
        },
      };
    },
    toolName: 'identity_video_get',
    identityType: 'BC_AUTH_TT',
    baseArgs: { advertiser_id: '1', identity_id: 'a57b' },
    count: 20,
    maxPages: 10,
    checkpoint: {
      next_cursor: '1794749271775',
      pages_processed: 0,
      consecutive_empty_pages: 6,
      seen_cursors: ['1794749271775'],
      last_success_at: '2026-12-28T06:00:00.000Z',
    },
  });

  assert.deepEqual(requestedCursors, [undefined]);
  assert.equal(result.ok, false);
  assert.equal(
    result.pagination.failureKind,
    'empty_page_without_item_time_cursor',
  );
  assert.equal(result.pagination.resumedFromCursor, null);
  assert.equal(result.pagination.pagesProcessedBeforeResume, 0);
  assert.equal(result.checkpoint.next_cursor, null);
  assert.equal(result.checkpoint.pages_processed, 0);
  assert.equal(result.checkpoint.consecutive_empty_pages, 0);
});

test('missing or repeated cursors fail instead of guessing progress', () => {
  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor_token: 'not-an-official-field' },
      rowCount: 1,
      toolName: 'identity_video_get',
    }),
    {
      action: 'fail',
      kind: 'missing_next_cursor',
      consecutiveEmptyPages: 0,
      error:
        'identity_video_get reported has_more without a new usable cursor',
    },
  );

  assert.deepEqual(
    evaluateCursorPage({
      data: { has_more: true, cursor: 'same-cursor' },
      rowCount: 1,
      seenCursors: new Set(['same-cursor']),
      toolName: 'identity_video_get',
    }),
    {
      action: 'fail',
      kind: 'repeated_cursor',
      nextCursor: 'same-cursor',
      consecutiveEmptyPages: 0,
      error: 'identity_video_get reported has_more with a repeated cursor',
    },
  );
});
