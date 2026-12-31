import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { createWorkbenchApplication } from './workbench-api.mjs';

function optionValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  return argv.find((item) => item.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

function positiveInteger(value, label, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}

function percentile(sorted, ratio) {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return sorted[index] ?? 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const requestCount = positiveInteger(
    optionValue(argv, 'requests', '500'),
    '--requests',
    10_000,
  );
  const concurrency = positiveInteger(
    optionValue(argv, 'concurrency', '25'),
    '--concurrency',
    100,
  );
  const pool = getPool();
  const application = await createWorkbenchApplication({
    pool,
    bindHost: '127.0.0.1',
    authMode: 'local-test',
  });
  await new Promise((resolve) => application.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${application.server.address().port}`;
  const endpoints = [
    '/health',
    '/api/session',
    '/api/overview',
    '/api/features',
    '/api/ads/overview',
    '/api/approvals',
    '/api/tasks?limit=50',
    '/api/reports',
  ];
  const results = [];
  let cursor = 0;
  const started = performance.now();
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < requestCount) {
        const index = cursor;
        cursor += 1;
        const endpoint = endpoints[index % endpoints.length];
        const requestStarted = performance.now();
        let status = 0;
        let ok = false;
        try {
          const response = await fetch(`${base}${endpoint}`);
          status = response.status;
          const payload = await response.json();
          ok = response.ok && payload?.ok === true;
        } catch {
          ok = false;
        }
        results.push({
          endpoint,
          status,
          ok,
          durationMs: performance.now() - requestStarted,
        });
      }
    }));
    const durationMs = performance.now() - started;
    const sorted = results.map((item) => item.durationMs).sort((a, b) => a - b);
    const failures = results.filter((item) => !item.ok);
    const byEndpoint = Object.fromEntries(endpoints.map((endpoint) => {
      const subset = results.filter((item) => item.endpoint === endpoint);
      const durations = subset.map((item) => item.durationMs).sort((a, b) => a - b);
      return [endpoint, {
        requests: subset.length,
        failures: subset.filter((item) => !item.ok).length,
        averageMs: Number((durations.reduce((sum, value) => sum + value, 0)
          / Math.max(1, durations.length)).toFixed(2)),
        p95Ms: Number(percentile(durations, 0.95).toFixed(2)),
      }];
    }));
    const report = {
      ok: failures.length === 0,
      generated_at: new Date().toISOString(),
      requests: requestCount,
      concurrency,
      duration_ms: Number(durationMs.toFixed(2)),
      requests_per_second: Number(((requestCount / durationMs) * 1000).toFixed(2)),
      failures: failures.length,
      latency_ms: {
        average: Number((sorted.reduce((sum, value) => sum + value, 0)
          / Math.max(1, sorted.length)).toFixed(2)),
        p50: Number(percentile(sorted, 0.50).toFixed(2)),
        p95: Number(percentile(sorted, 0.95).toFixed(2)),
        p99: Number(percentile(sorted, 0.99).toFixed(2)),
        maximum: Number((sorted.at(-1) ?? 0).toFixed(2)),
      },
      by_endpoint: byEndpoint,
      external_writes: 0,
    };
    const output = path.resolve(
      projectRoot,
      optionValue(argv, 'output', 'reports/workbench-http-stress-v1.json'),
    );
    if (!output.startsWith(`${path.resolve(projectRoot)}${path.sep}`)) {
      throw new Error('Workbench stress output must stay inside project');
    }
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      report: path.relative(projectRoot, output).replaceAll('\\', '/'),
      requests: requestCount,
      concurrency,
      requests_per_second: report.requests_per_second,
      p95_ms: report.latency_ms.p95,
      p99_ms: report.latency_ms.p99,
      failures: report.failures,
    })}\n`);
    if (!report.ok) process.exitCode = 1;
  } finally {
    await new Promise((resolve) => application.server.close(resolve));
    await closePool();
  }
}

await main();
