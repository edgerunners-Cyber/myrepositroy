#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePwshExecutable } from '../lib/pwsh.mjs';

const defaultProjectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const USAGE = [
  'Usage: node scripts/run-pwsh-task.mjs <project-relative-or-absolute.ps1> [script args...]',
  '',
  'Resolves the current PowerShell executable dynamically, then runs the',
  'managed project script with -NoLogo -NoProfile -NonInteractive -File.',
  '',
].join('\n');

export function resolveProjectScriptPath(
  scriptPath,
  projectRoot = defaultProjectRoot,
) {
  if (typeof scriptPath !== 'string' || scriptPath.trim().length === 0) {
    throw new Error('PowerShell script path must be non-empty text');
  }
  const root = path.resolve(projectRoot);
  const candidate = path.isAbsolute(scriptPath)
    ? path.resolve(scriptPath)
    : path.resolve(root, scriptPath);
  const relative = path.relative(root, candidate);
  if (
    relative.length === 0
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error('PowerShell script must stay inside the project root');
  }
  if (path.extname(candidate).toLowerCase() !== '.ps1') {
    throw new Error('Managed task target must be a .ps1 script');
  }
  let metadata;
  try {
    metadata = fs.statSync(candidate);
  } catch {
    throw new Error(`PowerShell script missing: ${relative.replaceAll('\\', '/')}`);
  }
  if (!metadata.isFile()) {
    throw new Error(`PowerShell script is not a file: ${relative.replaceAll('\\', '/')}`);
  }
  return candidate;
}

function normalizeScriptArguments(scriptArgs) {
  if (!Array.isArray(scriptArgs)) {
    throw new Error('PowerShell script arguments must be an array');
  }
  if (scriptArgs.some((value) => typeof value !== 'string')) {
    throw new Error('PowerShell script arguments must be strings');
  }
  return [...scriptArgs];
}

export function runPwshTask({
  scriptPath,
  scriptArgs = [],
  projectRoot = defaultProjectRoot,
  cwd = null,
  resolvePowershell = resolvePwshExecutable,
  spawnSyncImpl = spawnSync,
  environment = process.env,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const target = resolveProjectScriptPath(scriptPath, resolvedRoot);
  const pwshExecutable = resolvePowershell();
  if (
    typeof pwshExecutable !== 'string'
    || pwshExecutable.trim().length === 0
  ) {
    throw new Error('PowerShell executable could not be resolved');
  }
  if (
    path.isAbsolute(pwshExecutable)
    && !fs.existsSync(pwshExecutable)
  ) {
    throw new Error('Resolved PowerShell executable is missing');
  }
  const workingDirectory = cwd === null
    ? resolvedRoot
    : path.resolve(resolvedRoot, String(cwd));
  const result = spawnSyncImpl(
    pwshExecutable,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      target,
      ...normalizeScriptArguments(scriptArgs),
    ],
    {
      cwd: workingDirectory,
      env: environment ?? process.env,
      stdio: 'inherit',
      windowsHide: true,
      shell: false,
    },
  );
  if (result.error) {
    const code = result.error.code;
    throw new Error(
      `PowerShell task could not start${code ? `: ${code}` : ''}`,
    );
  }
  if (!Number.isInteger(result.status)) {
    throw new Error('PowerShell task ended without an exit status');
  }
  return {
    ok: result.status === 0,
    exitCode: result.status,
    pwshExecutable,
    scriptPath: target,
  };
}

export function main(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    ...dependencies
  } = {},
) {
  if (
    argv.length === 0
    || argv[0] === '--help'
    || argv[0] === '-h'
  ) {
    stdout.write(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  const [scriptPath, ...scriptArgs] = argv;
  try {
    return runPwshTask({
      ...dependencies,
      scriptPath,
      scriptArgs,
    }).exitCode;
  } catch (error) {
    const message = error?.message ?? 'Unknown PowerShell task error';
    stderr.write(`PowerShell task runner failed: ${message}\n`);
    return 1;
  }
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  process.exitCode = main();
}
