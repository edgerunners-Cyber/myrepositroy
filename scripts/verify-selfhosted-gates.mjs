#!/usr/bin/env node

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const defaultRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

export const DEFAULT_SELFHOSTED_REPORT =
  'reports/selfhosted-gates-v1.json';

export const SELF_HOSTED_GATES = Object.freeze([
  Object.freeze({
    id: 'control-plane-postgres-integration',
    script: 'scripts/run-control-plane-integration-test-postgres.mjs',
    timeoutMs: 180_000,
  }),
  Object.freeze({
    id: 'scheduling-runtime-postgres-integration',
    script: 'scripts/run-scheduling-runtime-integration-postgres.mjs',
    timeoutMs: 180_000,
  }),
  Object.freeze({
    id: 'control-plane-worker-postgres-smoke',
    script: 'scripts/smoke-control-plane-worker-postgres.mjs',
    timeoutMs: 180_000,
  }),
  Object.freeze({
    id: 'wms-postgres-smoke',
    script: 'scripts/smoke-wms-postgres.mjs',
    timeoutMs: 120_000,
  }),
  Object.freeze({
    id: 'ads-workflow-postgres-smoke',
    script: 'scripts/smoke-tiktok-ads-workflow-postgres.mjs',
    timeoutMs: 180_000,
  }),
  Object.freeze({
    id: 'published-parquet-verify',
    script: 'scripts/verify-parquet.mjs',
    timeoutMs: 180_000,
  }),
  Object.freeze({
    id: 'backup-health',
    script: 'scripts/check-backup-health.mjs',
    timeoutMs: 180_000,
  }),
]);

const SAFE_RESULT_KEYS = new Set([
  'ok',
  'status',
  'migrations',
  'temporaryDatabaseRemoved',
  'temporary_database_removed',
  'rolled_back',
  'transaction',
  'views_verified',
  'append_only_triggers_verified',
  'persisted_rows_after_rollback',
  'external_side_effect',
  'external_writes_performed',
  'mode',
  'export_id',
  'read_only',
]);

function rounded(value) {
  return Math.round(value * 10) / 10;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeRelativeScript(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Gate script path must be non-empty text');
  }
  const normalized = value.replaceAll('\\', '/');
  if (
    path.isAbsolute(value)
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.includes('/../')
  ) {
    throw new Error(`Gate script must stay inside project: ${value}`);
  }
  return normalized;
}

function lastJsonObject(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue;
      }
      return parsed;
    } catch {
      // Keep looking for the final JSON summary line.
    }
  }
  return null;
}

function sanitizeResultObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const filtered = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!SAFE_RESULT_KEYS.has(key)) continue;
    if (
      typeof value === 'boolean'
      || typeof value === 'number'
      || (
        typeof value === 'string'
        && value.length <= 120
        && !/[\r\n\0]/u.test(value)
      )
    ) {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

function safeResult(stdout) {
  return sanitizeResultObject(lastJsonObject(stdout));
}

function safeFailureCode(error) {
  if (error?.killed === true || error?.code === 'ETIMEDOUT') {
    return 'GATE_TIMEOUT';
  }
  if (error?.code === 'ENOENT') return 'GATE_EXECUTABLE_MISSING';
  const parsed = lastJsonObject(error?.stdout);
  if (typeof parsed?.code === 'string' && /^[A-Z0-9_.:-]{1,120}$/u.test(parsed.code)) {
    return parsed.code;
  }
  if (typeof error?.code === 'number') return 'GATE_NONZERO_EXIT';
  return 'GATE_EXECUTION_FAILED';
}

function childEnvironment() {
  const environment = { ...process.env };
  delete environment.TIKTOK_SHOP_PG_DATABASE;
  delete environment.TIKTOK_SHOP_PG_POOL_MAX;
  return environment;
}

function normalizeStepOutcome(gate, outcome) {
  const value = outcome && typeof outcome === 'object' ? outcome : {};
  return {
    id: gate.id,
    status: value.ok === true ? 'passed' : 'failed',
    ok: value.ok === true,
    exit_code: Number.isInteger(value.exit_code) ? value.exit_code : null,
    duration_ms: Number.isFinite(value.duration_ms) ? value.duration_ms : null,
    error_code: typeof value.error_code === 'string'
      && /^[A-Z0-9_.:-]{1,120}$/u.test(value.error_code)
      ? value.error_code
      : null,
    output_bytes: Number.isInteger(value.output_bytes) && value.output_bytes >= 0
      ? value.output_bytes
      : 0,
    output_sha256: typeof value.output_sha256 === 'string'
      ? value.output_sha256
      : null,
    stderr_bytes: Number.isInteger(value.stderr_bytes) && value.stderr_bytes >= 0
      ? value.stderr_bytes
      : 0,
    stderr_sha256: typeof value.stderr_sha256 === 'string'
      ? value.stderr_sha256
      : null,
    result: sanitizeResultObject(value.result),
  };
}

export async function runGateProcess(
  gate,
  {
    projectRoot = defaultRoot,
    nodeExecutable = process.execPath,
    environment = childEnvironment(),
  } = {},
) {
  const resolvedRoot = path.resolve(projectRoot);
  const script = normalizeRelativeScript(gate.script);
  const startedAt = performance.now();
  try {
    const result = await execFileAsync(
      nodeExecutable,
      [path.join(resolvedRoot, script)],
      {
        cwd: resolvedRoot,
        env: environment,
        encoding: 'utf8',
        windowsHide: true,
        timeout: gate.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const stdout = String(result.stdout ?? '');
    const stderr = String(result.stderr ?? '');
    return {
      id: gate.id,
      status: 'passed',
      ok: true,
      exit_code: 0,
      duration_ms: rounded(performance.now() - startedAt),
      output_bytes: Buffer.byteLength(stdout, 'utf8'),
      output_sha256: sha256(stdout),
      stderr_bytes: Buffer.byteLength(stderr, 'utf8'),
      stderr_sha256: sha256(stderr),
      result: safeResult(stdout),
    };
  } catch (error) {
    const stdout = String(error?.stdout ?? '');
    const stderr = String(error?.stderr ?? '');
    return {
      id: gate.id,
      status: 'failed',
      ok: false,
      exit_code: Number.isInteger(error?.code) ? error.code : null,
      duration_ms: rounded(performance.now() - startedAt),
      error_code: safeFailureCode(error),
      output_bytes: Buffer.byteLength(stdout, 'utf8'),
      output_sha256: sha256(stdout),
      stderr_bytes: Buffer.byteLength(stderr, 'utf8'),
      stderr_sha256: sha256(stderr),
      result: safeResult(stdout),
    };
  }
}

export async function runSelfHostedGates({
  projectRoot = defaultRoot,
  gates = SELF_HOSTED_GATES,
  executeGate = runGateProcess,
  now = () => new Date(),
} = {}) {
  const startedAt = now().toISOString();
  const steps = [];
  let failed = false;
  for (const gate of gates) {
    if (failed) {
      steps.push({
        id: gate.id,
        status: 'skipped',
        ok: false,
        reason: 'PREVIOUS_GATE_FAILED',
      });
      continue;
    }
    let outcome;
    try {
      outcome = await executeGate(gate, { projectRoot });
    } catch (error) {
      outcome = {
        id: gate.id,
        status: 'failed',
        ok: false,
        exit_code: null,
        duration_ms: 0,
        error_code: safeFailureCode(error),
        output_bytes: 0,
        output_sha256: null,
        stderr_bytes: 0,
        stderr_sha256: null,
        result: null,
      };
    }
    const step = normalizeStepOutcome(gate, outcome);
    steps.push(step);
    if (!step.ok) failed = true;
  }
  const completedAt = now().toISOString();
  return {
    schema_version: 1,
    ok: !failed,
    status: failed ? 'failed' : 'passed',
    scope: 'local_self_hosted_postgresql_smokes_and_published_parquet',
    external_api_writes: 0,
    started_at: startedAt,
    completed_at: completedAt,
    steps,
  };
}

export async function writeSelfHostedReport(
  report,
  output = DEFAULT_SELFHOSTED_REPORT,
  projectRoot = defaultRoot,
) {
  const resolvedRoot = path.resolve(projectRoot);
  const normalized = String(output ?? '').replaceAll('\\', '/');
  if (
    path.isAbsolute(output)
    || !normalized.startsWith('reports/')
    || !normalized.endsWith('.json')
    || normalized.includes('/../')
  ) {
    throw new Error('Self-hosted report must be a reports/*.json relative path');
  }
  const target = path.resolve(resolvedRoot, normalized);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Self-hosted report escaped project root');
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      temporary,
      `${JSON.stringify(report, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

const USAGE = [
  'Usage: npm run verify:selfhosted -- [--output=<reports/file.json>]',
  '',
  'Runs PostgreSQL integration/smoke gates and published Parquet verification.',
  'It does not publish, call external write APIs or retain raw command output.',
  '',
].join('\n');

export async function main(
  argv = process.argv.slice(2),
  {
    output = process.stdout,
    projectRoot = defaultRoot,
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  const unknown = argv.filter((value) => !value.startsWith('--output='));
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const report = await runSelfHostedGates({ projectRoot });
  const reportPath = await writeSelfHostedReport(
    report,
    optionValue(argv, 'output', DEFAULT_SELFHOSTED_REPORT),
    projectRoot,
  );
  output.write(`${JSON.stringify({
    ok: report.ok,
    status: report.status,
    report_path: reportPath,
    steps: report.steps.map((step) => ({
      id: step.id,
      status: step.status,
      duration_ms: step.duration_ms ?? null,
      error_code: step.error_code ?? null,
    })),
  })}\n`);
  return report.ok ? 0 : 1;
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(
        `Self-hosted gates failed: ${error?.message ?? String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
