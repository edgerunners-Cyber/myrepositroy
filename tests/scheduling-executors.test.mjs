import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  CONTROLLED_COLLECTOR_TASKS,
  createControlledCollectorRegistry,
  runCollectorProcess,
} from '../scheduling-platform/executors.mjs';

const EXPECTED_TASKS = [
  'boostware-sg.wms.maintenance.read',
  'miaoshou-erp-sg.miaoshou.warehouse_core.read',
  'tiktok-ads-sg.ads.account.read',
  'tiktok-ads-sg.ads.entities.read',
  'tiktok-ads-sg.ads.identity.read',
  'tiktok-ads-sg.ads.report.read',
  'tiktok-shop-sg.shop.after_sales.read',
  'tiktok-shop-sg.shop.commerce_catalog_policy.read',
  'tiktok-shop-sg.shop.commerce_intelligence.read',
  'tiktok-shop-sg.shop.commerce_operations.read',
  'tiktok-shop-sg.shop.orders.read',
  'tiktok-shop-sg.shop.packages.read',
  'tiktok-shop-sg.shop.products.read',
  'tiktok-shop-sg.shop.tracking.read',
];

test('controlled collector allowlist maps only implemented read tasks', () => {
  assert.deepEqual(CONTROLLED_COLLECTOR_TASKS, EXPECTED_TASKS);
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('tiktok-shop-sg.shop.compliance.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('tiktok-shop-sg.shop.returns.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('tiktok-shop-sg.shop.product_performance.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('boostware-sg.wms.packages.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('boostware-sg.wms.warehouses.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('boostware-sg.wms.inventory.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('boostware-sg.wms.orders.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('boostware-sg.wms.returns.read'),
    false,
  );
  assert.equal(
    CONTROLLED_COLLECTOR_TASKS.includes('tiktok-ads-sg.ads.marketing_api.read'),
    false,
  );
});

test('collector registry uses fixed scripts, fixed arguments and no shell', async () => {
  const calls = [];
  const registry = createControlledCollectorRegistry({
    projectRoot: 'C:\\fixed\\project',
    nodePath: 'C:\\fixed\\node.exe',
    runner: async (request) => {
      calls.push(request);
      return { status: 'succeeded', errorCode: null };
    },
  });
  assert.equal(Object.isFrozen(registry), true);
  assert.equal(Object.isFrozen(registry['tiktok-shop-sg.shop.orders.read']), true);
  assert.equal(registry['tiktok-ads-sg.ads.marketing_api.read'], undefined);

  await registry['tiktok-shop-sg.shop.orders.read']({
    taskId: 'tiktok-shop-sg.shop.orders.read',
    timeoutMs: 120000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'C:\\fixed\\node.exe');
  assert.equal(calls[0].cwd, path.resolve('C:\\fixed\\project'));
  assert.deepEqual(calls[0].args, [
    path.resolve('C:\\fixed\\project', 'scripts', 'collect-orders.mjs'),
    '--incremental',
    '--lookback-minutes=1440',
  ]);
  assert.equal(calls[0].timeoutMs, 120000);
  assert.equal('shell' in calls[0], false);
  assert.equal(calls[0].args.some((argument) => argument.includes('&')), false);
});

test('commerce operations keeps historical price-detail backfill paused', async () => {
  const calls = [];
  const registry = createControlledCollectorRegistry({
    projectRoot: 'C:\\fixed\\project',
    nodePath: 'C:\\fixed\\node.exe',
    runner: async (request) => {
      calls.push(request);
      return { status: 'succeeded', errorCode: null };
    },
  });
  await registry['tiktok-shop-sg.shop.commerce_operations.read']({
    taskId: 'tiktok-shop-sg.shop.commerce_operations.read',
  });
  assert.deepEqual(calls[0].args, [
    path.resolve('C:\\fixed\\project', 'scripts', 'collect-commerce-operations.mjs'),
    '--lookback-days=30',
    '--order-limit=250',
    '--backfill=false',
  ]);
});

test('Boostware maintenance is bound as one fixed read-only lifecycle task', async () => {
  const calls = [];
  const registry = createControlledCollectorRegistry({
    projectRoot: 'C:\\fixed\\project',
    nodePath: 'C:\\fixed\\node.exe',
    runner: async (request) => {
      calls.push(request);
      return { status: 'succeeded', errorCode: null };
    },
  });

  await registry['boostware-sg.wms.maintenance.read']({
    taskId: 'boostware-sg.wms.maintenance.read',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    path.resolve('C:\\fixed\\project', 'scripts', 'maintain-wms.mjs'),
    '--trigger=scheduled-runtime',
  ]);
  assert.equal('shell' in calls[0], false);
});

test('collector binding rejects a mismatched task identity', async () => {
  const registry = createControlledCollectorRegistry({
    runner: async () => ({ status: 'succeeded', errorCode: null }),
  });
  await assert.rejects(
    () => registry['tiktok-shop-sg.shop.orders.read']({
      taskId: 'tiktok-shop-sg.shop.tracking.read',
    }),
    /binding mismatch/,
  );
});

test('collector process reports pre-aborted work as outcome_unknown', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runCollectorProcess({
    command: 'unused',
    args: [],
    cwd: process.cwd(),
    signal: controller.signal,
  });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.errorCode, 'COLLECTOR_ABORTED');
  assert.equal(result.aborted, true);
});

test('collector process spawn uncertainty is never a retryable failure', async () => {
  const result = await runCollectorProcess({
    command: path.join(
      process.cwd(),
      '.scheduling-test-command-that-does-not-exist',
    ),
    args: [],
    cwd: process.cwd(),
  });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.errorCode, 'COLLECTOR_SPAWN_UNCERTAIN');
});
