import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyOfficialToolFailure,
  classifyOfficialToolRun,
} from '../lib/tiktok-ads-official-run.mjs';

test('rejected request followed by accepted response is recovered success', () => {
  assert.equal(
    classifyOfficialToolRun({
      hadSuccess: true,
      hadError: true,
      hadEmpty: false,
      rowCount: 10,
      lastOk: true,
    }),
    'succeeded',
  );
});

test('final rejected request remains an error', () => {
  assert.equal(
    classifyOfficialToolRun({
      hadSuccess: true,
      hadError: true,
      hadEmpty: false,
      rowCount: 10,
      lastOk: false,
    }),
    'error',
  );
});

test('no accepted response remains an error when all calls failed', () => {
  assert.equal(
    classifyOfficialToolRun({
      hadSuccess: false,
      hadError: true,
      hadEmpty: false,
      rowCount: 0,
      lastOk: false,
    }),
    'error',
  );
});

test('official internal service error gets a specific classification', () => {
  assert.deepEqual(
    classifyOfficialToolFailure({
      apiCode: '51041',
      apiMessage: 'Internal service error.Please try in sometime.',
    }),
    {
      kind: 'official_internal_error',
      label: 'TikTok 官方内部服务暂不可用',
    },
  );
});

test('permission and invalid request failures stay distinct', () => {
  assert.equal(
    classifyOfficialToolFailure({
      apiCode: '40002',
      apiMessage: "You don't have finance permission.",
    }).kind,
    'permission',
  );
  assert.equal(
    classifyOfficialToolFailure({
      apiCode: '40002',
      apiMessage: "Invalid value for 'metrics_fields'.",
    }).kind,
    'invalid_request',
  );
});
