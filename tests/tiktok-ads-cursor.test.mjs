import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IDENTITY_VIDEO_PAGE_SIZE,
  classifyOfficialCursorFailure,
  evaluateCursorPage,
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
    }),
    {
      action: 'continue',
      nextCursor: 'cursor-4',
      consecutiveEmptyPages: 0,
    },
  );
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
