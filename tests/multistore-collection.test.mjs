import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  buildCollectorSteps,
  chooseOrderMode,
  parseAllShopCollectionOptions,
  renderCollectionMarkdown,
  resolveCollectionReportPaths,
  runAllShopCollection,
  runCollectorStep,
} from '../scripts/collect-all-shops.mjs';
import { projectRoot } from '../lib/runtime.mjs';

const SHOP_ID = '7494467531156522689';

test('all-shop options default to bounded parallel full content sync', () => {
  assert.deepEqual(parseAllShopCollectionOptions([]), {
    concurrency: 3,
    ordersMode: 'auto',
    lookbackMinutes: 1_440,
    steps: [
      'products',
      'orders',
      'finance',
      'finance-details',
      'after-sales',
    ],
    shopId: null,
    output: null,
    stepTimeoutMinutes: 120,
  });
  assert.deepEqual(
    parseAllShopCollectionOptions([
      '--concurrency=4',
      '--orders-mode', 'incremental',
      '--lookback-minutes=90',
      '--steps=orders,finance',
      `--shop-id=${SHOP_ID}`,
      '--output=reports/custom-collection.json',
      '--step-timeout-minutes=30',
    ]),
    {
      concurrency: 4,
      ordersMode: 'incremental',
      lookbackMinutes: 90,
      steps: ['orders', 'finance'],
      shopId: SHOP_ID,
      output: 'reports/custom-collection.json',
      stepTimeoutMinutes: 30,
    },
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--concurrency=9']),
    /from 1 to 8/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--orders-mode=all']),
    /auto, baseline, or incremental/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--shop-id=bad']),
    /numeric platform shop ID/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--unknown=1']),
    /Unsupported option/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--steps=,']),
    /at least one collector step/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--steps=orders,unknown']),
    /Unsupported collector step: unknown/u,
  );
  assert.throws(
    () => parseAllShopCollectionOptions(['--steps=orders,orders']),
    /Duplicate collector step: orders/u,
  );
});

test('collector plan isolates shop and picks baseline for a new store', () => {
  assert.equal(chooseOrderMode({
    ordersMode: 'auto',
    hasSuccessfulOrderCollection: false,
  }), 'baseline');
  assert.equal(chooseOrderMode({
    ordersMode: 'auto',
    hasSuccessfulOrderCollection: true,
  }), 'incremental');

  const steps = buildCollectorSteps(
    { shopId: SHOP_ID },
    {
      ordersMode: 'auto',
      lookbackMinutes: 1_440,
      hasSuccessfulOrderCollection: false,
    },
  );
  assert.deepEqual(steps.map((step) => step.name), [
    'products',
    'orders',
    'finance',
    'finance-details',
    'after-sales',
  ]);
  for (const step of steps) {
    assert.ok(step.args.includes(`--shop-id=${SHOP_ID}`));
  }
  const orders = steps.find((step) => step.name === 'orders');
  assert.deepEqual(orders.args, [
    `--shop-id=${SHOP_ID}`,
    '--baseline',
  ]);
  assert.equal(orders.orderMode, 'baseline');

  const incremental = buildCollectorSteps(
    { shopId: SHOP_ID },
    {
      ordersMode: 'auto',
      lookbackMinutes: 120,
      hasSuccessfulOrderCollection: true,
    },
  ).find((step) => step.name === 'orders');
  assert.deepEqual(incremental.args, [
    `--shop-id=${SHOP_ID}`,
    '--incremental',
    '--lookback-minutes=120',
  ]);

  assert.deepEqual(
    buildCollectorSteps(
      { shopId: SHOP_ID },
      {
        ordersMode: 'incremental',
        hasSuccessfulOrderCollection: true,
        steps: ['finance', 'orders'],
      },
    ).map((step) => step.name),
    ['orders', 'finance'],
  );
});

test('report path is constrained to reports and produces JSON and Markdown siblings', () => {
  assert.deepEqual(
    resolveCollectionReportPaths(null, '2026-12-31T08:01:02.003Z'),
    {
      jsonPath: path.resolve(
        projectRoot,
        'reports',
        'multistore-collection-20261231T080102003Z.json',
      ),
      markdownPath: path.resolve(
        projectRoot,
        'reports',
        'multistore-collection-20261231T080102003Z.md',
      ),
    },
  );
  assert.throws(
    () => resolveCollectionReportPaths('../outside.json', '2026-12-31T08:00:00Z'),
    /escaped reports directory/u,
  );
  assert.throws(
    () => resolveCollectionReportPaths('reports/result.txt', '2026-12-31T08:00:00Z'),
    /must end with \.json/u,
  );
});

test('collector step parses counts and redacts sensitive failure text', async () => {
  const successChild = new EventEmitter();
  successChild.stdout = new PassThrough();
  successChild.stderr = new PassThrough();
  successChild.kill = () => {};
  let tick = 0;
  const successPromise = runCollectorStep(
    { name: 'products', script: 'scripts/collect-products.mjs', args: [] },
    {
      timeoutMs: 1_000,
      spawnProcess: () => successChild,
      now: () => {
        tick += 5;
        return tick;
      },
    },
  );
  successChild.stdout.write(`${JSON.stringify({
    ok: true,
    runId: 'run-1',
    counts: { productsReturned: 12 },
  })}\n`);
  successChild.emit('close', 0, null);
  assert.deepEqual(await successPromise, {
    name: 'products',
    status: 'succeeded',
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 5,
    runId: 'run-1',
    counts: { productsReturned: 12 },
  });

  const failureChild = new EventEmitter();
  failureChild.stdout = new PassThrough();
  failureChild.stderr = new PassThrough();
  failureChild.kill = () => {};
  const failurePromise = runCollectorStep(
    { name: 'orders', script: 'scripts/collect-orders.mjs', args: [] },
    {
      timeoutMs: 1_000,
      spawnProcess: () => failureChild,
      now: () => tick,
    },
  );
  failureChild.stderr.write(
    'Error: access_token=secret sign=abc code=credential\n',
  );
  failureChild.emit('close', 1, null);
  const failure = await failurePromise;
  assert.equal(failure.status, 'failed');
  assert.equal(failure.exitCode, 1);
  assert.doesNotMatch(failure.error, /secret|abc|credential/u);
  assert.match(failure.error, /\[redacted\]/u);
});

test('orchestrator runs all five collectors per shop and writes a failure-safe report', async () => {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const output = `reports/.test-multistore-collection-${suffix}.json`;
  const paths = resolveCollectionReportPaths(
    output,
    '2026-12-31T08:00:00.000Z',
  );
  const pool = {
    async query() {
      return { rows: [{ present: false }] };
    },
  };
  const seen = [];
  try {
    const { report } = await runAllShopCollection(
      parseAllShopCollectionOptions([`--output=${output}`]),
      {
        pool,
        profiles: [{
          shopId: SHOP_ID,
          shopCode: 'SGSGLCCVLL3U',
          shopName: 'Food SG',
          region: 'SG',
          credentialStatus: 'authorized',
          runtimeProfileStatus: 'ready',
        }],
        generatedAt: '2026-12-31T08:00:00.000Z',
        onEvent: () => {},
        stepRunner: async (step) => {
          seen.push(step.name);
          return {
            name: step.name,
            status: 'succeeded',
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 25,
          };
        },
      },
    );
    assert.deepEqual(seen, [
      'products',
      'orders',
      'finance',
      'finance-details',
      'after-sales',
    ]);
    assert.equal(report.shopCount, 1);
    assert.equal(report.succeededShopCount, 1);
    assert.equal(report.failedStepCount, 0);
    assert.equal(report.externalWrites, 0);
    assert.match(
      await fs.readFile(paths.markdownPath, 'utf8'),
      /Food SG/u,
    );
    assert.equal(
      JSON.parse(await fs.readFile(paths.jsonPath, 'utf8')).shopCount,
      1,
    );
  } finally {
    await fs.rm(paths.jsonPath, { force: true });
    await fs.rm(paths.markdownPath, { force: true });
  }
});

test('collection Markdown shows partial and failed steps without hiding errors', () => {
  const markdown = renderCollectionMarkdown({
    completedAt: '2026-12-31T08:00:00.000Z',
    shopCount: 1,
    succeededShopCount: 0,
    partialShopCount: 1,
    failedShopCount: 0,
    failedStepCount: 1,
    shops: [{
      shopName: 'Food SG',
      shopCode: 'SGSGLCCVLL3U',
      region: 'SG',
      status: 'partial',
      steps: [
        { name: 'products', status: 'succeeded', durationMs: 1_200 },
        {
          name: 'orders',
          status: 'failed',
          exitCode: 1,
          error: 'HTTP 401',
        },
        { name: 'finance', status: 'succeeded', durationMs: 800 },
        {
          name: 'finance-details',
          status: 'succeeded',
          durationMs: 500,
        },
        { name: 'after-sales', status: 'succeeded', durationMs: 700 },
      ],
    }],
  });
  assert.match(markdown, /\| Food SG \| `SGSGLCCVLL3U` \| partial \|/u);
  assert.match(markdown, /failed \(1\)/u);
  assert.match(markdown, /Food SG（`SGSGLCCVLL3U`）\/orders：HTTP 401/u);
  assert.match(markdown, /外部写入 0/u);
});
