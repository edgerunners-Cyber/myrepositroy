import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  main,
  resolveProjectScriptPath,
  runPwshTask,
} from '../scripts/run-pwsh-task.mjs';
import { resolvePwshExecutable } from '../lib/pwsh.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-task-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'scripts', 'fixture.ps1'),
    'param([string]$Name = "none")\nexit 0\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'scripts', 'not-ps1.txt'),
    'not a PowerShell script\n',
    'utf8',
  );
  return root;
}

test('managed PowerShell task path stays inside project and must be ps1', (t) => {
  const root = fixture(t);
  assert.equal(
    resolveProjectScriptPath('scripts/fixture.ps1', root),
    path.join(root, 'scripts', 'fixture.ps1'),
  );
  assert.throws(
    () => resolveProjectScriptPath('../outside.ps1', root),
    /inside the project root/,
  );
  assert.throws(
    () => resolveProjectScriptPath('scripts/not-ps1.txt', root),
    /\.ps1/,
  );
  assert.throws(
    () => resolveProjectScriptPath('scripts/missing.ps1', root),
    /missing/,
  );
});

test('runner resolves pwsh dynamically, preserves arguments and disables shell', (t) => {
  const root = fixture(t);
  const pwshExecutable = resolvePwshExecutable();
  const calls = [];
  const result = runPwshTask({
    scriptPath: 'scripts/fixture.ps1',
    scriptArgs: ['-Name', 'two words', '--literal'],
    projectRoot: root,
    resolvePowershell: () => pwshExecutable,
    spawnSyncImpl: (executable, args, options) => {
      calls.push({ executable, args, options });
      return { status: 0, error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.pwshExecutable, pwshExecutable);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, pwshExecutable);
  assert.deepEqual(calls[0].args, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-File',
    path.join(root, 'scripts', 'fixture.ps1'),
    '-Name',
    'two words',
    '--literal',
  ]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.stdio, 'inherit');
  assert.equal(calls[0].options.cwd, root);
});

test('runner propagates nonzero exit code and fails safely for missing pwsh', (t) => {
  const root = fixture(t);
  const nonzero = runPwshTask({
    scriptPath: 'scripts/fixture.ps1',
    projectRoot: root,
    resolvePowershell: () => resolvePwshExecutable(),
    spawnSyncImpl: () => ({ status: 7, error: null }),
  });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.exitCode, 7);

  assert.throws(
    () => runPwshTask({
      scriptPath: 'scripts/fixture.ps1',
      projectRoot: root,
      resolvePowershell: () => {
        throw new Error('Configured PowerShell executable missing');
      },
    }),
    /PowerShell executable missing/,
  );
});

test('CLI help is side-effect free and execution errors stay bounded', (t) => {
  const root = fixture(t);
  let stdout = '';
  const helpCode = main(['--help'], {
    stdout: { write: (value) => { stdout += value; } },
    stderr: { write: () => {} },
  });
  assert.equal(helpCode, 0);
  assert.match(stdout, /Usage:/);

  let stderr = '';
  const failureCode = main(['scripts/missing.ps1'], {
    projectRoot: root,
    stdout: { write: () => {} },
    stderr: { write: (value) => { stderr += value; } },
  });
  assert.equal(failureCode, 1);
  assert.match(stderr, /PowerShell task runner failed:/);
});
