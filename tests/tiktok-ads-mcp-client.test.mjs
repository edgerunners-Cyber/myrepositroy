import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  isRetryableTikTokAdsMcpError,
  resolveCodexPath,
} from '../lib/tiktok-ads-mcp-client.mjs';

test('TikTok Ads MCP resolves the current Codex executable at runtime', () => {
  assert.equal(
    resolveCodexPath({
      environment: {},
      platform: 'win32',
      readCachedExecutable: () => null,
      discoverExecutable: () => null,
    }),
    'codex.exe',
  );
  assert.equal(
    resolveCodexPath({
      environment: {},
      platform: 'linux',
      readCachedExecutable: () => null,
      discoverExecutable: () => null,
    }),
    'codex',
  );
  assert.equal(
    resolveCodexPath({
      environment: { CODEX_CLI_PATH: 'custom-codex' },
      platform: 'win32',
      readCachedExecutable: () => null,
      discoverExecutable: () => null,
    }),
    'custom-codex',
  );
});

test('TikTok Ads MCP prefers cached and discovered absolute Codex paths', () => {
  assert.equal(
    resolveCodexPath({
      environment: {},
      platform: 'win32',
      executableExists: (value) => value === 'C:\\runtime\\codex.exe',
      readCachedExecutable: () => 'C:\\runtime\\codex.exe',
      discoverExecutable: () => 'C:\\other\\codex.exe',
    }),
    'C:\\runtime\\codex.exe',
  );
  assert.equal(
    resolveCodexPath({
      environment: {},
      platform: 'win32',
      executableExists: (value) => value === 'C:\\runtime\\codex.exe',
      readCachedExecutable: () => null,
      discoverExecutable: () => 'C:\\runtime\\codex.exe',
    }),
    'C:\\runtime\\codex.exe',
  );
});

test('TikTok Ads MCP rejects an absent explicit executable path', () => {
  assert.throws(
    () =>
      resolveCodexPath({
        environment: {
          CODEX_CLI_PATH: 'C:\\missing\\codex.exe',
        },
        platform: 'win32',
        executableExists: () => false,
      }),
    /Configured CODEX_CLI_PATH does not exist/,
  );
});

test('TikTok Ads MCP does not retry missing runtime or invalid transport', () => {
  assert.equal(
    isRetryableTikTokAdsMcpError({ code: 'ENOENT' }),
    false,
  );
  assert.equal(
    isRetryableTikTokAdsMcpError(
      new Error('failed to load configuration: invalid transport'),
    ),
    false,
  );
  assert.equal(
    isRetryableTikTokAdsMcpError(
      new Error(
        'TikTok Ads MCP is not connected: {"runtimeStatus":"authenticationRequired"}',
      ),
    ),
    false,
  );
  assert.equal(
    isRetryableTikTokAdsMcpError(
      new Error('TikTok Ads MCP is not connected'),
    ),
    true,
  );
});

test('Ad workflow migration keeps Creative Boost create exposure positive', () => {
  const migration = fs.readFileSync(
    path.resolve(
      'database',
      'migrations',
      '051_ads_workflow_creative_boost_planned_days.sql',
    ),
    'utf8',
  );
  assert.match(
    migration,
    /'gmv_max_create',\s*'gmv_max_creative_boost_create'[\s\S]*planned_days > 0/,
  );
  assert.match(
    migration,
    /'gmv_max_creative_boost_update',\s*'gmv_max_creative_boost_delete'[\s\S]*planned_days = 0/,
  );
});
