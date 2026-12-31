import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  listShopAuthorizationProfiles,
} from '../workflow-platform/shop-authorization-registry.mjs';

const SHOP_ID = /^\d{6,30}$/;
const ORDER_MODES = new Set(['auto', 'baseline', 'incremental']);
const OUTPUT_LIMIT = 512 * 1024;
const COLLECTORS = Object.freeze({
  products: 'scripts/collect-products.mjs',
  orders: 'scripts/collect-orders.mjs',
  finance: 'scripts/collect-finance.mjs',
  'finance-details': 'scripts/collect-finance-details.mjs',
  'after-sales': 'scripts/collect-after-sales.mjs',
});
const COLLECTOR_STEP_NAMES = Object.freeze(Object.keys(COLLECTORS));

function parseStepNames(raw) {
  const names = String(raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) {
    throw new Error('--steps must contain at least one collector step');
  }
  const seen = new Set();
  for (const name of names) {
    if (!Object.hasOwn(COLLECTORS, name)) {
      throw new Error(`Unsupported collector step: ${name}`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate collector step: ${name}`);
    }
    seen.add(name);
  }
  return names;
}

function requiredPositiveInteger(name, raw, maximum) {
  if (!/^\d+$/.test(String(raw ?? ''))) {
    throw new Error(`--${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`--${name} must be from 1 to ${maximum}`);
  }
  return value;
}

function parseArguments(argv) {
  const seen = new Set();
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--') || argument === '--') {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const equalsIndex = argument.indexOf('=');
    const name = equalsIndex === -1
      ? argument.slice(2)
      : argument.slice(2, equalsIndex);
    const raw = equalsIndex === -1
      ? argv[index + 1]
      : argument.slice(equalsIndex + 1);
    if (equalsIndex === -1) index += 1;
    if (raw === undefined || raw === '' || raw.startsWith('--')) {
      throw new Error(`Option requires a value: --${name}`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate option: --${name}`);
    }
    seen.add(name);
    values.set(name, raw);
  }
  return values;
}

export function parseAllShopCollectionOptions(argv = []) {
  const values = parseArguments(argv);
  const supported = new Set([
    'concurrency',
    'orders-mode',
    'lookback-minutes',
    'steps',
    'shop-id',
    'output',
    'step-timeout-minutes',
  ]);
  for (const name of values.keys()) {
    if (!supported.has(name)) {
      throw new Error(`Unsupported option: --${name}`);
    }
  }
  const ordersMode = values.get('orders-mode') ?? 'auto';
  if (!ORDER_MODES.has(ordersMode)) {
    throw new Error('--orders-mode must be auto, baseline, or incremental');
  }
  const shopId = values.get('shop-id') ?? null;
  if (shopId !== null && !SHOP_ID.test(shopId)) {
    throw new Error('--shop-id must be a numeric platform shop ID');
  }
  return {
    concurrency: values.has('concurrency')
      ? requiredPositiveInteger('concurrency', values.get('concurrency'), 8)
      : 3,
    ordersMode,
    lookbackMinutes: values.has('lookback-minutes')
      ? requiredPositiveInteger(
        'lookback-minutes',
        values.get('lookback-minutes'),
        43_200,
      )
      : 1_440,
    steps: values.has('steps')
      ? parseStepNames(values.get('steps'))
      : [...COLLECTOR_STEP_NAMES],
    shopId,
    output: values.get('output') ?? null,
    stepTimeoutMinutes: values.has('step-timeout-minutes')
      ? requiredPositiveInteger(
        'step-timeout-minutes',
        values.get('step-timeout-minutes'),
        240,
      )
      : 120,
  };
}

export function resolveCollectionReportPaths(output, generatedAt) {
  const reportsRoot = path.resolve(projectRoot, 'reports');
  const timestamp = String(generatedAt).replace(/[-:.]/gu, '');
  const candidate = output === null
    ? path.join(reportsRoot, `multistore-collection-${timestamp}.json`)
    : path.resolve(projectRoot, output);
  const jsonPath = path.resolve(candidate);
  if (
    jsonPath === reportsRoot
    || !jsonPath.startsWith(`${reportsRoot}${path.sep}`)
  ) {
    throw new Error('collection report output escaped reports directory');
  }
  if (!jsonPath.toLowerCase().endsWith('.json')) {
    throw new Error('collection report output must end with .json');
  }
  return {
    jsonPath,
    markdownPath: jsonPath.replace(/\.json$/iu, '.md'),
  };
}

export function chooseOrderMode({
  ordersMode,
  hasSuccessfulOrderCollection,
}) {
  if (ordersMode !== 'auto') return ordersMode;
  return hasSuccessfulOrderCollection ? 'incremental' : 'baseline';
}

export function buildCollectorSteps(
  profile,
  {
    ordersMode = 'auto',
    lookbackMinutes = 1_440,
    hasSuccessfulOrderCollection = false,
    steps = COLLECTOR_STEP_NAMES,
  } = {},
) {
  if (!profile || !SHOP_ID.test(String(profile.shopId ?? ''))) {
    throw new Error('collector profile requires a valid shopId');
  }
  const shopArgument = `--shop-id=${profile.shopId}`;
  const selectedOrderMode = chooseOrderMode({
    ordersMode,
    hasSuccessfulOrderCollection,
  });
  const selectedSteps = new Set(steps);
  if (selectedSteps.size === 0) {
    throw new Error('collector step selection must not be empty');
  }
  for (const name of selectedSteps) {
    if (!Object.hasOwn(COLLECTORS, name)) {
      throw new Error(`Unsupported collector step: ${name}`);
    }
  }
  return [
    {
      name: 'products',
      script: COLLECTORS.products,
      args: [shopArgument],
    },
    {
      name: 'orders',
      script: COLLECTORS.orders,
      args: [
        shopArgument,
        selectedOrderMode === 'baseline' ? '--baseline' : '--incremental',
        ...(selectedOrderMode === 'incremental'
          ? [`--lookback-minutes=${lookbackMinutes}`]
          : []),
      ],
      orderMode: selectedOrderMode,
    },
    {
      name: 'finance',
      script: COLLECTORS.finance,
      args: [shopArgument],
    },
    {
      name: 'finance-details',
      script: COLLECTORS['finance-details'],
      args: [shopArgument],
    },
    {
      name: 'after-sales',
      script: COLLECTORS['after-sales'],
      args: [shopArgument],
    },
  ].filter((step) => selectedSteps.has(step.name));
}

function appendBounded(current, chunk) {
  const combined = `${current}${chunk}`;
  return combined.length <= OUTPUT_LIMIT
    ? combined
    : combined.slice(-OUTPUT_LIMIT);
}

export function safeCollectorError(value) {
  return String(value ?? '')
    .replace(
      /\b(access_token|app_key|sign|code|secret|password)=([^&\s]+)/giu,
      '$1=[redacted]',
    )
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 500);
}

function parseLastJsonLine(output) {
  const lines = String(output ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Collector stderr can contain non-JSON diagnostics.
    }
  }
  return null;
}

function safeCollectorDetails(parsed) {
  if (!parsed) return {};
  const details = {};
  if (typeof parsed.runId === 'string') details.runId = parsed.runId;
  if (parsed.counts && typeof parsed.counts === 'object') {
    details.counts = parsed.counts;
  }
  if (Number.isSafeInteger(parsed.expectedReturnCount)) {
    details.expectedReturnCount = parsed.expectedReturnCount;
  }
  return details;
}

export function runCollectorStep(
  step,
  {
    timeoutMs,
    onEvent = () => {},
    spawnProcess = spawn,
    now = () => performance.now(),
  },
) {
  return new Promise((resolve) => {
    const startedAt = now();
    const child = spawnProcess(
      process.execPath,
      [step.script, ...step.args],
      {
        cwd: projectRoot,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, String(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, String(chunk));
    });

    const finish = ({ code = null, signal = null, spawnError = null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const parsed = parseLastJsonLine(stdout);
      const succeeded = !spawnError
        && !timedOut
        && code === 0
        && parsed?.ok !== false;
      const failureText = timedOut
        ? `collector timed out after ${timeoutMs}ms`
        : spawnError
          ? safeCollectorError(spawnError.message)
          : succeeded
            ? null
            : safeCollectorError(
              stderr.trim()
              || stdout.trim().split(/\r?\n/u).at(-1)
              || `collector exited with code ${code ?? 'unknown'}`,
            );
      const result = {
        name: step.name,
        status: succeeded ? 'succeeded' : 'failed',
        exitCode: code,
        signal,
        timedOut,
        durationMs: Math.max(0, Math.round(now() - startedAt)),
        ...(step.orderMode ? { orderMode: step.orderMode } : {}),
        ...safeCollectorDetails(parsed),
        ...(failureText ? { error: failureText } : {}),
      };
      onEvent({
        event: 'step_finished',
        name: step.name,
        status: result.status,
        durationMs: result.durationMs,
        ...(failureText ? { error: failureText } : {}),
      });
      resolve(result);
    };

    child.once('error', (error) => {
      finish({ spawnError: error });
    });
    child.once('close', (code, signal) => {
      finish({ code, signal });
    });
  });
}

function tableCell(value) {
  return String(value ?? '—')
    .replace(/\|/gu, '\\|')
    .replace(/\r?\n/gu, ' ');
}

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs)) return '—';
  if (durationMs < 1_000) return `${durationMs}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)}s`;
  return `${(durationMs / 60_000).toFixed(1)}m`;
}

function stepCell(step) {
  if (!step) return '—';
  if (step.status !== 'succeeded') {
    return `failed (${step.exitCode ?? 'timeout'})`;
  }
  return `ok (${formatDuration(step.durationMs)})`;
}

export function renderCollectionMarkdown(report) {
  const lines = [
    `# 多店内容同步｜${report.completedAt}`,
    '',
    `> 店铺 ${report.shopCount} 家｜成功 ${report.succeededShopCount} 家｜部分完成 ${report.partialShopCount} 家｜失败 ${report.failedShopCount} 家｜失败步骤 ${report.failedStepCount} 个`,
    '',
    '## 同步结果',
    '',
  ];
  const regions = [...new Set(report.shops.map((shop) => shop.region))]
    .sort();
  for (const region of regions) {
    lines.push(`### ${region}`, '');
    lines.push(
      '| 店铺 | Shop Code | 状态 | products | orders | finance | finance-details | after-sales |',
      '|---|---|---:|---:|---:|---:|---:|---:|',
    );
    for (const shop of report.shops.filter((item) => item.region === region)) {
      const steps = new Map(shop.steps.map((step) => [step.name, step]));
      lines.push(
        `| ${tableCell(shop.shopName)} | \`${tableCell(shop.shopCode)}\` | ${shop.status} | ${stepCell(steps.get('products'))} | ${stepCell(steps.get('orders'))} | ${stepCell(steps.get('finance'))} | ${stepCell(steps.get('finance-details'))} | ${stepCell(steps.get('after-sales'))} |`,
      );
    }
    lines.push('');
  }
  const failures = report.shops.flatMap((shop) =>
    shop.steps
      .filter((step) => step.status !== 'succeeded')
      .map((step) => ({
        shopCode: shop.shopCode,
        shopName: shop.shopName,
        ...step,
      })));
  if (failures.length > 0) {
    lines.push('## 失败明细', '');
    for (const failure of failures) {
      lines.push(
        `- ${failure.shopName}（\`${failure.shopCode}\`）/${failure.name}：${failure.error ?? 'collector failed'}`,
      );
    }
    lines.push('');
  }
  lines.push(
    '## 口径',
    '',
    '- 外部接口全部只读，外部写入 0。',
    '- 新店默认补齐全量订单基线；已完成成功采集的店铺使用增量订单窗口。',
    '- 每个店铺独立执行商品、订单、财务、财务明细和售后采集；失败不静默跳过。',
    '',
  );
  return lines.join('\n');
}

async function hasSuccessfulOrderCollection(pool, shopId) {
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1
         FROM meta.ingestion_run
        WHERE command = 'collect/orders'
          AND status = 'succeeded'
          AND metadata->>'shopId' = $1
     ) AS present`,
    [shopId],
  );
  return result.rows[0]?.present === true;
}

function shopStatus(steps) {
  const succeeded = steps.filter((step) => step.status === 'succeeded').length;
  if (succeeded === steps.length) return 'succeeded';
  return succeeded === 0 ? 'failed' : 'partial';
}

export async function runAllShopCollection(
  options = parseAllShopCollectionOptions([]),
  {
    pool = null,
    profiles = null,
    generatedAt = new Date().toISOString(),
    onEvent = (event) => {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    },
    stepRunner = runCollectorStep,
  } = {},
) {
  const activePool = pool ?? getPool();
  const allProfiles = profiles ?? await listShopAuthorizationProfiles(activePool);
  const shops = allProfiles
    .filter((profile) => (
      profile.credentialStatus === 'authorized'
      && profile.runtimeProfileStatus === 'ready'
      && (options.shopId === null || profile.shopId === options.shopId)
    ))
    .sort((left, right) => (
      left.region.localeCompare(right.region)
      || left.shopName.localeCompare(right.shopName)
      || left.shopCode.localeCompare(right.shopCode)
    ));
  if (shops.length === 0) {
    throw new Error('No authorized ready shops matched collection scope');
  }
  const successfulHistory = new Map(
    await Promise.all(shops.map(async (shop) => [
      shop.shopId,
      await hasSuccessfulOrderCollection(activePool, shop.shopId),
    ])),
  );
  const stepsByShop = new Map(shops.map((shop) => [
    shop.shopId,
    buildCollectorSteps(shop, {
      ordersMode: options.ordersMode,
      lookbackMinutes: options.lookbackMinutes,
      hasSuccessfulOrderCollection: successfulHistory.get(shop.shopId) === true,
      steps: options.steps,
    }),
  ]));
  const results = new Array(shops.length);
  let cursor = 0;
  const workerCount = Math.min(options.concurrency, shops.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < shops.length) {
      const index = cursor;
      cursor += 1;
      const shop = shops[index];
      onEvent({
        event: 'shop_started',
        index: index + 1,
        total: shops.length,
        shopCode: shop.shopCode,
        region: shop.region,
      });
      const steps = [];
      for (const step of stepsByShop.get(shop.shopId)) {
        onEvent({
          event: 'step_started',
          shopCode: shop.shopCode,
          name: step.name,
          orderMode: step.orderMode ?? null,
        });
        steps.push(await stepRunner(step, {
          timeoutMs: options.stepTimeoutMinutes * 60_000,
          onEvent,
        }));
      }
      const result = {
        shopId: shop.shopId,
        shopCode: shop.shopCode,
        shopName: shop.shopName,
        region: shop.region,
        status: shopStatus(steps),
        steps,
      };
      results[index] = result;
      onEvent({
        event: 'shop_finished',
        shopCode: shop.shopCode,
        status: result.status,
      });
    }
  }));

  const completedAt = new Date().toISOString();
  const stepResults = results.flatMap((shop) => shop.steps);
  const report = {
    schemaVersion: 'multistore-collection.v1',
    generatedAt,
    completedAt,
    shopCount: results.length,
    succeededShopCount: results.filter(
      (shop) => shop.status === 'succeeded',
    ).length,
    partialShopCount: results.filter(
      (shop) => shop.status === 'partial',
    ).length,
    failedShopCount: results.filter(
      (shop) => shop.status === 'failed',
    ).length,
    succeededStepCount: stepResults.filter(
      (step) => step.status === 'succeeded',
    ).length,
    failedStepCount: stepResults.filter(
      (step) => step.status !== 'succeeded',
    ).length,
    shops: results,
    externalWrites: 0,
  };
  const paths = resolveCollectionReportPaths(options.output, generatedAt);
  await fs.mkdir(path.dirname(paths.jsonPath), { recursive: true });
  await fs.writeFile(
    paths.jsonPath,
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  await fs.writeFile(
    paths.markdownPath,
    renderCollectionMarkdown(report),
    'utf8',
  );
  return { report, paths };
}

async function main() {
  let options;
  try {
    options = parseAllShopCollectionOptions(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`all-shop collection options failed: ${safeCollectorError(error.message)}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    const { report, paths } = await runAllShopCollection(options);
    process.stdout.write(`${JSON.stringify({
      event: 'collection_completed',
      ok: report.failedStepCount === 0,
      shopCount: report.shopCount,
      succeededShopCount: report.succeededShopCount,
      partialShopCount: report.partialShopCount,
      failedShopCount: report.failedShopCount,
      failedStepCount: report.failedStepCount,
      jsonPath: paths.jsonPath,
      markdownPath: paths.markdownPath,
      externalWrites: 0,
    })}\n`);
    if (report.failedStepCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : null;
if (import.meta.url === invokedPath) {
  await main();
}
