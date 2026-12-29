#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SOURCE_DIRECTORIES = Object.freeze([
  'agent-platform',
  'business-platform',
  'collaboration-platform',
  'intelligence-platform',
  'lib',
  'observability-platform',
  'operations-platform',
  'scripts',
  'scheduling-platform',
  'source-platform',
  'tests',
  'tool-factory',
]);

const JAVASCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.runtime',
  '.secrets',
  'data',
  'node_modules',
  'reports',
]);

function firstDiagnostic(error) {
  const text = [error?.stderr, error?.stdout, error?.message]
    .filter(Boolean)
    .join('\n');
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 300) ?? 'syntax check failed';
}

function validateRelativeDirectory(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Source directory must be non-empty text');
  }
  const normalized = value.replaceAll('\\', '/');
  if (
    path.isAbsolute(value)
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.includes('/../')
  ) {
    throw new Error(`Source directory must stay inside project: ${value}`);
  }
  return normalized;
}

async function walkDirectory(projectRoot, relativeDirectory, files) {
  const absoluteDirectory = path.join(projectRoot, relativeDirectory);
  let entries;
  try {
    entries = await readdir(absoluteDirectory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        await walkDirectory(projectRoot, relativePath, files);
      }
      continue;
    }
    if (
      entry.isFile()
      && JAVASCRIPT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      files.push(relativePath);
    }
  }
}

export async function discoverJavaScriptFiles(
  projectRoot,
  { directories = DEFAULT_SOURCE_DIRECTORIES } = {},
) {
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await stat(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Project root is not a directory: ${resolvedRoot}`);
  }
  const files = [];
  for (const directory of directories) {
    await walkDirectory(
      resolvedRoot,
      validateRelativeDirectory(directory),
      files,
    );
  }
  return [...new Set(files)].sort();
}

export async function checkJavaScriptSyntax({
  projectRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  ),
  directories = DEFAULT_SOURCE_DIRECTORIES,
  concurrency = 8,
  nodeExecutable = process.execPath,
} = {}) {
  if (
    !Number.isSafeInteger(concurrency)
    || concurrency < 1
    || concurrency > 32
  ) {
    throw new Error('concurrency must be an integer from 1 to 32');
  }
  const startedAt = performance.now();
  const resolvedRoot = path.resolve(projectRoot);
  const files = await discoverJavaScriptFiles(resolvedRoot, { directories });
  const failures = [];
  let cursor = 0;

  async function worker() {
    while (cursor < files.length) {
      const relativePath = files[cursor];
      cursor += 1;
      try {
        await execFileAsync(
          nodeExecutable,
          ['--check', path.join(resolvedRoot, relativePath)],
          {
            cwd: resolvedRoot,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30_000,
            maxBuffer: 1024 * 1024,
          },
        );
      } catch (error) {
        failures.push({
          file: relativePath,
          exit_code: Number.isInteger(error?.code) ? error.code : null,
          diagnostic: firstDiagnostic(error),
        });
      }
    }
  }

  const workers = Math.min(concurrency, Math.max(files.length, 1));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  failures.sort((left, right) => left.file.localeCompare(right.file));
  return {
    ok: failures.length === 0,
    checked_at: new Date().toISOString(),
    project_root: resolvedRoot,
    files_checked: files.length,
    concurrency: workers,
    duration_ms: Math.round((performance.now() - startedAt) * 10) / 10,
    failures,
  };
}

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

const USAGE = [
  'Usage: npm run check:syntax -- [--concurrency=<1-32>]',
  '',
  'Runs `node --check` over project JavaScript sources.',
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
  const unknown = argv.filter(
    (value) => !value.startsWith('--concurrency='),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const concurrency = Number(optionValue(argv, 'concurrency', '8'));
  const result = await checkJavaScriptSyntax({ concurrency });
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
        `JavaScript syntax check failed: ${error?.message ?? String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
