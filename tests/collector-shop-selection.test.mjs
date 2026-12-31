import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function runCollector(script, args) {
  return spawnSync(
    process.execPath,
    [path.join(projectRoot, 'scripts', script), ...args],
    {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    },
  );
}

function combinedOutput(result) {
  return `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
}

test('order collector accepts shop selection with incremental options', () => {
  const result = runCollector('collect-orders.mjs', [
    '--incremental',
    '--lookback-minutes=60',
    '--shop-id=invalid',
  ]);
  assert.notEqual(result.status, 0);
  assert.match(combinedOutput(result), /--shop-id must be a numeric TikTok shop id/u);
});

test('order collector rejects duplicate shop selection', () => {
  const result = runCollector('collect-orders.mjs', [
    '--shop-id=123456789',
    '--shop-id=987654321',
  ]);
  assert.notEqual(result.status, 0);
  assert.match(combinedOutput(result), /Choose only one --shop-id/u);
});

test('finance collectors accept shop selection argument', () => {
  for (const script of ['collect-finance.mjs', 'collect-finance-details.mjs']) {
    const result = runCollector(script, ['--shop-id=invalid']);
    assert.notEqual(result.status, 0);
    assert.match(combinedOutput(result), /--shop-id must be a numeric TikTok shop id/u);
  }
});

test('finance detail collector composes shop selection with limit', () => {
  const result = runCollector('collect-finance-details.mjs', [
    '--limit=25',
    '--shop-id=invalid',
  ]);
  assert.notEqual(result.status, 0);
  assert.match(combinedOutput(result), /--shop-id must be a numeric TikTok shop id/u);
});

test('collectors still reject unknown arguments', () => {
  for (const script of [
    'collect-orders.mjs',
    'collect-finance.mjs',
    'collect-finance-details.mjs',
  ]) {
    const result = runCollector(script, ['--unknown-option']);
    assert.notEqual(result.status, 0);
    assert.match(combinedOutput(result), /Unsupported collector arguments/u);
  }
});
