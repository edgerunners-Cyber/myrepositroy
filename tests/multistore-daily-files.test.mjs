import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  exportMultistoreDailyFiles,
  resolveBundledPython,
  resolveReadableDailyBriefPaths,
} from '../scripts/export-multistore-daily-files.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('readable daily brief paths keep stable DOCX and PDF siblings', () => {
  const markdownPath = path.join(
    projectRoot,
    'reports',
    'multistore-daily-brief-2026-12-31.md',
  );
  assert.deepEqual(resolveReadableDailyBriefPaths(markdownPath), {
    markdownPath,
    docxPath: markdownPath.replace(/\.md$/u, '.docx'),
    pdfPath: markdownPath.replace(/\.md$/u, '.pdf'),
  });
  assert.throws(
    () => resolveReadableDailyBriefPaths(
      path.join(projectRoot, 'reports', 'brief.txt'),
    ),
    /must end with \.md/u,
  );
});

test('bundled Python resolves from the active runtime PowerShell path', () => {
  const runtimeRoot = path.join(
    'C:\\Program Files\\WindowsApps',
    'OpenAI.CodexPrimaryRuntime.test',
    'dependencies',
  );
  const powershellPath = path.join(
    runtimeRoot,
    'native',
    'powershell',
    'pwsh.exe',
  );
  const pythonPath = path.join(runtimeRoot, 'python', 'python.exe');
  const fileSystem = {
    existsSync(candidate) {
      return path.resolve(candidate) === path.resolve(pythonPath);
    },
  };
  assert.equal(
    resolveBundledPython({
      environment: { CODEX_POWERSHELL_PATH: powershellPath },
      fileSystem,
    }),
    pythonPath,
  );
});

test('daily brief export writes DOCX first and then converts it to PDF', () => {
  const markdownPath = path.join(
    projectRoot,
    'reports',
    'multistore-daily-brief-2026-12-31.md',
  );
  const paths = resolveReadableDailyBriefPaths(markdownPath);
  const sizes = new Map([
    [paths.markdownPath, 100],
    [paths.docxPath, 200],
    [paths.pdfPath, 300],
  ]);
  const fileSystem = {
    existsSync(candidate) {
      return sizes.has(path.resolve(candidate));
    },
    statSync(candidate) {
      const size = sizes.get(path.resolve(candidate));
      return {
        isFile: () => size !== undefined,
        size: size ?? 0,
      };
    },
  };
  const calls = [];
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return {
      status: 0,
      stdout: '{"ok":true}\n',
      stderr: '',
    };
  };

  const result = exportMultistoreDailyFiles(markdownPath, {
    pythonExecutable: 'bundled-python',
    nodeExecutable: 'scheduled-node',
    spawnSyncImpl,
    fileSystem,
    environment: {},
  });

  assert.equal(result.docxPath, paths.docxPath);
  assert.equal(result.pdfPath, paths.pdfPath);
  assert.equal(result.docxBytes, 200);
  assert.equal(result.pdfBytes, 300);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'bundled-python');
  assert.match(calls[0].args[0], /export-multistore-daily-docx\.py$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--input',
    paths.markdownPath,
    '--output',
    paths.docxPath,
  ]);
  assert.equal(calls[1].command, 'scheduled-node');
  assert.match(calls[1].args[0], /run-pwsh-task\.mjs$/u);
  assert.equal(calls[1].args[1], 'scripts/export-docx-to-pdf.ps1');
  assert.deepEqual(calls[1].args.slice(2), [
    '-InputPath',
    paths.docxPath,
    '-OutputPath',
    paths.pdfPath,
  ]);
});

test('daily brief export reports a readable-stage failure', () => {
  const markdownPath = path.join(
    projectRoot,
    'reports',
    'multistore-daily-brief-2026-12-31.md',
  );
  assert.throws(
    () => exportMultistoreDailyFiles(markdownPath, {
      pythonExecutable: 'bundled-python',
      nodeExecutable: 'scheduled-node',
      fileSystem: {
        existsSync: () => true,
      },
      spawnSyncImpl: () => ({
        status: 1,
        stdout: '',
        stderr: 'Traceback\nModuleNotFoundError: No module named docx\n',
      }),
      environment: {},
    }),
    /Word document export failed with exit 1: ModuleNotFoundError/u,
  );
});
