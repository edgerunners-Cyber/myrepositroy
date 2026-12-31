import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const pythonScript = path.join(
  projectRoot,
  'scripts',
  'export-multistore-daily-docx.py',
);
const wordScript = 'scripts/export-docx-to-pdf.ps1';
const pwshRunner = path.join(projectRoot, 'scripts', 'run-pwsh-task.mjs');

export function resolveReadableDailyBriefPaths(markdownPath) {
  const resolved = path.resolve(String(markdownPath ?? ''));
  if (!resolved.toLowerCase().endsWith('.md')) {
    throw new Error('multistore daily brief source must end with .md');
  }
  return {
    markdownPath: resolved,
    docxPath: resolved.replace(/\.md$/iu, '.docx'),
    pdfPath: resolved.replace(/\.md$/iu, '.pdf'),
  };
}

export function resolveBundledPython({
  environment = process.env,
  fileSystem = fs,
} = {}) {
  const explicit = [
    environment.CODEX_PRIMARY_RUNTIME_PYTHON,
    environment.CODEX_WORKSPACE_PYTHON,
  ].find((candidate) => candidate && fileSystem.existsSync(candidate));
  if (explicit) return path.resolve(explicit);

  const runtimeHintPaths = [
    environment.CODEX_POWERSHELL_PATH,
  ];
  try {
    const runtimeHintFile = path.join(
      projectRoot,
      '.runtime',
      'pwsh-path.txt',
    );
    if (fileSystem.existsSync(runtimeHintFile)) {
      runtimeHintPaths.push(
        fileSystem.readFileSync(runtimeHintFile, 'utf8').trim(),
      );
    }
  } catch {
    // Continue with environment hints and the generic fallback.
  }
  for (const runtimeHint of runtimeHintPaths.filter(Boolean)) {
    const normalized = path.normalize(String(runtimeHint));
    const marker = `${path.sep}dependencies${path.sep}`;
    const markerIndex = normalized.toLowerCase().lastIndexOf(
      marker.toLowerCase(),
    );
    if (markerIndex < 0) continue;
    const candidate = path.join(
      normalized.slice(0, markerIndex),
      'dependencies',
      'python',
      'python.exe',
    );
    if (fileSystem.existsSync(candidate)) return candidate;
  }

  const windowsApps = 'C:\\Program Files\\WindowsApps';
  try {
    const runtimeDirectories = fileSystem
      .readdirSync(windowsApps, { withFileTypes: true })
      .filter((entry) =>
        entry.isDirectory()
        && entry.name.startsWith('OpenAI.CodexPrimaryRuntime.'))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, {
        numeric: true,
      }));
    for (const directory of runtimeDirectories) {
      const candidate = path.join(
        windowsApps,
        directory,
        'dependencies',
        'python',
        'python.exe',
      );
      if (fileSystem.existsSync(candidate)) return candidate;
    }
  } catch {
    // Fall through to the generic command name below.
  }
  return 'python';
}

function processFailure(label, result) {
  const detail = String(
    result?.stderr
    || result?.stdout
    || result?.error?.message
    || '',
  ).trim().split(/\r?\n/u).filter(Boolean).at(-1);
  return new Error(
    result?.error?.code === 'ETIMEDOUT'
      ? `${label} timed out`
      : `${label} failed${Number.isInteger(result?.status) ? ` with exit ${result.status}` : ''}${detail ? `: ${detail}` : ''}`,
  );
}

function requireOutput(filePath, label, fileSystem) {
  let stat;
  try {
    stat = fileSystem.statSync(filePath);
  } catch {
    throw new Error(`${label} output missing: ${filePath}`);
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`${label} output is empty: ${filePath}`);
  }
  return stat.size;
}

export function exportMultistoreDailyFiles(
  markdownPath,
  {
    pythonExecutable = resolveBundledPython(),
    nodeExecutable = process.execPath,
    spawnSyncImpl = spawnSync,
    fileSystem = fs,
    environment = process.env,
  } = {},
) {
  const paths = resolveReadableDailyBriefPaths(markdownPath);
  if (!fileSystem.existsSync(paths.markdownPath)) {
    throw new Error(`multistore daily brief source missing: ${paths.markdownPath}`);
  }

  const documentResult = spawnSyncImpl(
    pythonExecutable,
    [
      pythonScript,
      '--input',
      paths.markdownPath,
      '--output',
      paths.docxPath,
    ],
    {
      cwd: projectRoot,
      env: environment,
      encoding: 'utf8',
      timeout: 90_000,
      windowsHide: true,
      shell: false,
    },
  );
  if (documentResult.error || documentResult.status !== 0) {
    throw processFailure('Word document export', documentResult);
  }
  const docxBytes = requireOutput(paths.docxPath, 'Word document', fileSystem);

  const pdfResult = spawnSyncImpl(
    nodeExecutable,
    [
      pwshRunner,
      wordScript,
      '-InputPath',
      paths.docxPath,
      '-OutputPath',
      paths.pdfPath,
    ],
    {
      cwd: projectRoot,
      env: environment,
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true,
      shell: false,
    },
  );
  if (pdfResult.error || pdfResult.status !== 0) {
    throw processFailure('PDF export', pdfResult);
  }
  const pdfBytes = requireOutput(paths.pdfPath, 'PDF', fileSystem);

  return {
    ...paths,
    docxBytes,
    pdfBytes,
  };
}
