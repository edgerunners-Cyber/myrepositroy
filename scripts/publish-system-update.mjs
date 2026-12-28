import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeDirectory = path.join(root, '.runtime');
const logFile = path.join(runtimeDirectory, 'system-autopublish.log');
const systemToolPathsFile =
  'D:\\codex\\app-data\\runtime\\system-tool-paths.json';
const allowlist = [
  '.gitattributes',
  '.gitignore',
  'README.md',
  'package.json',
  'package-lock.json',
  'business-platform',
  'config',
  'connectors',
  'context',
  'database',
  'docs',
  'knowledge',
  'lib',
  'operations-platform',
  'pilot',
  'schemas',
  'scripts',
  'tests',
  'tool-factory',
];
const forbiddenPaths = [
  /(^|\/)\.env(?:\.|$)/i,
  /(^|\/)\.secrets(?:\/|$)/i,
  /(^|\/)\.runtime(?:\/|$)/i,
  /(^|\/)data(?:\/|$)/i,
  /(^|\/)reports(?:\/|$)/i,
  /(^|\/)node_modules(?:\/|$)/i,
  /\.(?:dpapi|key|pem|pfx|p12|log|parquet)$/i,
];
const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /(?:app_secret|client_secret|api_key|apikey|access_token|refresh_token|password)\s*[:=]\s*["'][A-Za-z0-9_./+=-]{16,}["']/i,
];

function resolveGit() {
  const candidates = [];
  if (process.env.TIKTOK_SYSTEM_GIT) {
    candidates.push(process.env.TIKTOK_SYSTEM_GIT);
  }
  if (existsSync(systemToolPathsFile)) {
    try {
      const configured = JSON.parse(
        readFileSync(systemToolPathsFile, 'utf8'),
      );
      if (typeof configured?.gitExecutable === 'string') {
        candidates.push(configured.gitExecutable);
      }
    } catch {
      // Fall through to installed-runtime discovery.
    }
  }
  for (const base of [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]) {
    if (base) {
      candidates.push(path.join(base, 'Git', 'cmd', 'git.exe'));
      candidates.push(path.join(base, 'Git', 'bin', 'git.exe'));
    }
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
    );
  }
  const windowsAppsCandidates = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    'C:\\Program Files',
  ]
    .filter(Boolean)
    .map((base) => path.join(base, 'WindowsApps'));
  for (const windowsApps of new Set(windowsAppsCandidates)) {
    if (!existsSync(windowsApps)) {
      continue;
    }
    let packages = [];
    try {
      packages = readdirSync(windowsApps, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory()
            && entry.name.startsWith('OpenAI.CodexPrimaryRuntime.'),
        )
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      packages = [];
    }
    for (const name of packages) {
      candidates.push(
        path.join(
          windowsApps,
          name,
          'dependencies',
          'native',
          'git',
          'cmd',
          'git.exe',
        ),
      );
    }
  }
  const executable = candidates.find((candidate) => existsSync(candidate)) ?? 'git';
  const directory = executable === 'git'
    ? null
    : path.dirname(path.dirname(executable));
  const pathEntries = directory
    ? [
        path.join(directory, 'cmd'),
        path.join(directory, 'ucrt64', 'bin'),
        path.join(directory, 'bin'),
      ]
    : [];
  return {
    executable,
    pathPrefix: pathEntries.filter((entry) => existsSync(entry)),
  };
}

const gitRuntime = resolveGit();

function gitEnvironment() {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/u.test(name)
        && !['GIT_ASKPASS', 'SSH_ASKPASS'].includes(name),
    ),
  );
  environment.PATH = [...gitRuntime.pathPrefix, environment.PATH ?? environment.Path]
    .filter(Boolean)
    .join(path.delimiter);
  environment.GIT_TERMINAL_PROMPT = '0';
  environment.GCM_INTERACTIVE = 'Never';
  return environment;
}

function git(args, { allowStatus = false } = {}) {
  try {
    return execFileSync(gitRuntime.executable, ['-C', root, ...args], {
      encoding: 'utf8',
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (allowStatus && typeof error.status === 'number') {
      return { status: error.status, stdout: String(error.stdout ?? '').trim() };
    }
    const status = Number.isInteger(error.status) ? error.status : 'unknown';
    const diagnostic = String(error.stderr ?? error.stdout ?? error.message)
      .split(/\r?\n/u)
      .find(Boolean)
      ?? 'git command failed';
    throw new Error(`git ${args[0]} failed (${status}): ${diagnostic.slice(0, 300)}`);
  }
}

function node(args, label) {
  try {
    execFileSync(process.execPath, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 'unknown';
    throw new Error(`${label} failed (${status})`);
  }
}

function log(record) {
  mkdirSync(runtimeDirectory, { recursive: true });
  appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8');
}

function validate() {
  node(
    [
      '--test',
      'tests/context-system.test.mjs',
      'tests/control-plane-contracts.test.mjs',
      'tests/official-tool-adapters.test.mjs',
      'tests/control-plane-worker.test.mjs',
      'tests/business-platform-worker.test.mjs',
      'tests/dpapi-credential-vault.test.mjs',
      'tests/operator-api.test.mjs',
    ],
    'control-plane tests',
  );
  node(['--test', 'tests/tiktok-ads-workflow.test.mjs'], 'ads workflow tests');
  node(['scripts/context-audit.mjs'], 'context audit');
}

const capturedAt = new Date().toISOString();
let result = { ok: false, capturedAt, status: 'started' };
try {
  const branch = git(['branch', '--show-current']);
  if (branch !== 'main') {
    throw new Error(`auto-publish requires main branch, got ${branch || 'detached'}`);
  }
  const existingStaged = git(['diff', '--cached', '--quiet'], { allowStatus: true });
  if (existingStaged?.status === 1) {
    throw new Error('existing staged changes require manual review');
  }

  const existingPaths = allowlist.filter((entry) => existsSync(path.join(root, entry)));
  git(['add', '--', ...existingPaths]);
  const stagedFiles = git(['diff', '--cached', '--name-only'])
    .split(/\r?\n/u)
    .filter(Boolean);
  const forbidden = stagedFiles.filter(
    (file) => forbiddenPaths.some((pattern) => pattern.test(file)),
  );
  if (forbidden.length > 0) {
    throw new Error(`forbidden path staged: ${forbidden[0]}`);
  }

  if (stagedFiles.length > 0) {
    const stagedDiff = git([
      'diff',
      '--cached',
      '--no-color',
      '--unified=0',
      '--text',
    ]);
    if (secretPatterns.some((pattern) => pattern.test(stagedDiff))) {
      throw new Error('credential-like content detected in staged diff');
    }
    validate();
    const commitMessage = `chore: auto-publish system update ${capturedAt}`;
    git(['commit', '-m', commitMessage]);
    result.commit = git(['rev-parse', '--short', 'HEAD']);
  } else {
    result.commit = null;
  }

  const ahead = Number(git(['rev-list', '--count', '@{u}..HEAD']));
  if (ahead > 0) {
    git(['push', 'origin', 'main']);
    result.pushed = true;
  } else {
    result.pushed = false;
  }
  result.ok = true;
  result.status = stagedFiles.length > 0 || result.pushed ? 'published' : 'noop';
  result.changedFiles = stagedFiles.length;
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  result.status = 'failed';
  result.error = String(error.message ?? error).slice(0, 500);
  log(result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = 1;
} finally {
  if (result.ok) log(result);
}
