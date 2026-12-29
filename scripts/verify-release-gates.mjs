#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkJavaScriptSyntax } from './check-js-syntax.mjs';

const execFileAsync = promisify(execFile);
const defaultRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

export const REQUIRED_RELEASE_PATHS = Object.freeze([
  { path: 'AGENTS.md', type: 'file' },
  { path: 'README.md', type: 'file' },
  { path: 'package.json', type: 'file' },
  { path: 'package-lock.json', type: 'file' },
  { path: 'context/current-state.md', type: 'file' },
  { path: 'context/recovery/current.json', type: 'file' },
  { path: 'scripts/context-audit.mjs', type: 'file' },
  { path: 'lib', type: 'directory' },
  { path: 'scripts', type: 'directory' },
  { path: 'tests', type: 'directory' },
]);

export const RELEASE_GATE_STAGES = Object.freeze([
  'required-artifacts',
  'syntax',
  'tests',
  'context-audit',
]);

function tail(text, limit = 3000) {
  const value = String(text ?? '');
  return value.length <= limit ? value : value.slice(-limit);
}

function parseTestSummary(stdout) {
  const text = String(stdout ?? '');
  const read = (name) => {
    const match = text.match(
      new RegExp(`(?:ℹ|#)\\s*${name}\\s+(\\d+)`, 'u'),
    );
    return match ? Number(match[1]) : null;
  };
  return {
    tests: read('tests'),
    pass: read('pass'),
    fail: read('fail'),
    skipped: read('skipped'),
  };
}

export async function runCommand(command, args, { cwd }) {
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      ok: true,
      exit_code: 0,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (error) {
    return {
      ok: false,
      exit_code: Number.isInteger(error?.code) ? error.code : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    };
  }
}

export async function checkRequiredArtifacts(projectRoot = defaultRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  const missing = [];
  const wrongType = [];
  for (const item of REQUIRED_RELEASE_PATHS) {
    const absolutePath = path.join(resolvedRoot, item.path);
    try {
      const metadata = await stat(absolutePath);
      if (item.type === 'file' && !metadata.isFile()) {
        wrongType.push({ path: item.path, expected: 'file' });
      }
      if (item.type === 'directory' && !metadata.isDirectory()) {
        wrongType.push({ path: item.path, expected: 'directory' });
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        missing.push(item.path);
      } else {
        throw error;
      }
    }
  }
  return {
    ok: missing.length === 0 && wrongType.length === 0,
    checked: REQUIRED_RELEASE_PATHS.length,
    missing,
    wrong_type: wrongType,
  };
}

export async function discoverReleaseTests(projectRoot = defaultRoot) {
  const testsDirectory = path.join(path.resolve(projectRoot), 'tests');
  const entries = await readdir(testsDirectory, { withFileTypes: true });
  const tests = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => `tests/${entry.name}`)
    .sort();
  if (tests.length === 0) {
    throw new Error('No test files found');
  }
  return tests;
}

export async function runReleaseGates({
  projectRoot = defaultRoot,
  commandRunner = runCommand,
  syntaxChecker = checkJavaScriptSyntax,
  overrides = {},
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const checkedAt = new Date().toISOString();
  const stages = [];
  let failedStage = null;
  let errorSummary = null;

  const execute = async (name, implementation) => {
    const startedAt = performance.now();
    try {
      const details = await implementation();
      stages.push({
        name,
        ok: true,
        duration_ms: Math.round((performance.now() - startedAt) * 10) / 10,
        details,
      });
      return true;
    } catch (error) {
      failedStage = name;
      errorSummary = String(error?.message ?? error).slice(0, 3000);
      stages.push({
        name,
        ok: false,
        duration_ms: Math.round((performance.now() - startedAt) * 10) / 10,
        error: errorSummary,
      });
      return false;
    }
  };

  const builtins = {
    'required-artifacts': async () => {
      const result = await checkRequiredArtifacts(resolvedRoot);
      if (!result.ok) {
        throw new Error(
          `Required artifacts missing or wrong type: missing=${result.missing.join(',') || 'none'}; wrong_type=${result.wrong_type.map((item) => item.path).join(',') || 'none'}`,
        );
      }
      return result;
    },
    syntax: async () => {
      const result = await syntaxChecker({ projectRoot: resolvedRoot });
      if (!result.ok) {
        throw new Error(
          `JavaScript syntax check failed: ${result.failures.map((item) => item.file).join(', ')}`,
        );
      }
      return {
        files_checked: result.files_checked,
        concurrency: result.concurrency,
        duration_ms: result.duration_ms,
      };
    },
    tests: async () => {
      const tests = await discoverReleaseTests(resolvedRoot);
      const startedAt = performance.now();
      const result = await commandRunner(
        process.execPath,
        ['--test', ...tests],
        { cwd: resolvedRoot },
      );
      if (!result.ok) {
        throw new Error(
          `System tests failed (${result.exit_code ?? 'unknown'}): ${tail(result.stderr || result.stdout)}`,
        );
      }
      return {
        test_files: tests.length,
        counts: parseTestSummary(result.stdout),
        duration_ms: Math.round((performance.now() - startedAt) * 10) / 10,
      };
    },
    'context-audit': async () => {
      const result = await commandRunner(
        process.execPath,
        ['scripts/context-audit.mjs'],
        { cwd: resolvedRoot },
      );
      if (!result.ok) {
        throw new Error(
          `Context audit failed (${result.exit_code ?? 'unknown'}): ${tail(result.stderr || result.stdout)}`,
        );
      }
      let audit;
      try {
        audit = JSON.parse(result.stdout);
      } catch {
        throw new Error('Context audit did not return valid JSON');
      }
      if (audit?.ok !== true) {
        throw new Error('Context audit returned ok=false');
      }
      return {
        files_checked: audit.files_checked ?? null,
        startup_bytes: audit.startup_bytes ?? null,
        errors: Array.isArray(audit.errors) ? audit.errors.length : null,
        warnings: Array.isArray(audit.warnings) ? audit.warnings.length : null,
        checkpoint_valid: audit.checkpoint?.valid ?? null,
        pack_bytes: audit.tasks?.[0]?.packBytes ?? null,
      };
    },
  };

  for (const stageName of RELEASE_GATE_STAGES) {
    const implementation = overrides[stageName] ?? builtins[stageName];
    const succeeded = await execute(stageName, implementation);
    if (!succeeded) break;
  }

  return {
    ok: failedStage === null,
    status: failedStage === null ? 'passed' : 'failed',
    checked_at: checkedAt,
    project_root: resolvedRoot,
    failed_stage: failedStage,
    error: errorSummary,
    stages,
  };
}

const USAGE = [
  'Usage: npm run verify:release',
  '',
  'Runs required-artifact checks, JavaScript syntax checks, the full offline',
  'test suite and the context audit. It does not publish or call external APIs.',
  '',
].join('\n');

export async function main(
  argv = process.argv.slice(2),
  output = process.stdout,
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  const unknown = argv.filter((value) => !value.startsWith('--'));
  if (unknown.length > 0 || argv.some((value) => !['--json'].includes(value))) {
    throw new Error('Unknown arguments; use --help');
  }
  const result = await runReleaseGates();
  output.write(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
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
        `Release gate verification failed: ${error?.message ?? String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
