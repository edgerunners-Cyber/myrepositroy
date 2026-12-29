import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const systemToolPathsFile =
  'D:\\codex\\app-data\\runtime\\system-tool-paths.json';
const reportSourceExceptions = new Set([
  'reports/ops-console/operator.html',
]);
const allowlist = [
  '.github',
  '.gitattributes',
  '.gitignore',
  'AGENTS.md',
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
  ...reportSourceExceptions,
  'scheduling-platform',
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
export const systemGitExecutable = gitRuntime.executable;

function runtimeDirectories(projectRoot) {
  const runtimeDirectory = path.join(projectRoot, '.runtime');
  return {
    runtimeDirectory,
    logFile: path.join(runtimeDirectory, 'system-autopublish.log'),
    lockFile: path.join(runtimeDirectory, 'system-autopublish.lock'),
  };
}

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

function git(
  args,
  { allowStatus = false, environment = gitEnvironment(), projectRoot = root } = {},
) {
  try {
    return execFileSync(gitRuntime.executable, ['-C', projectRoot, ...args], {
      encoding: 'utf8',
      env: environment,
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

function node(args, label, projectRoot = root) {
  try {
    execFileSync(process.execPath, args, {
      cwd: projectRoot,
      encoding: 'utf8',
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 'unknown';
    throw new Error(`${label} failed (${status})`);
  }
}

function log(record, projectRoot = root) {
  const { runtimeDirectory, logFile } = runtimeDirectories(projectRoot);
  mkdirSync(runtimeDirectory, { recursive: true });
  appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8');
}

function isAllowlistedPath(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  return allowlist.some(
    (entry) =>
      normalized === entry || normalized.startsWith(`${entry}/`),
  );
}

function discoverTests(projectRoot) {
  const testsDirectory = path.join(projectRoot, 'tests');
  if (!existsSync(testsDirectory)) {
    throw new Error('tests directory not found');
  }
  const testFiles = readdirSync(testsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => `tests/${entry.name}`)
    .sort();
  if (testFiles.length === 0) {
    throw new Error('no test files found');
  }
  return testFiles;
}

export function validateProject(projectRoot = root) {
  node(['--test', ...discoverTests(projectRoot)], 'system tests', projectRoot);
  node(['scripts/check-js-syntax.mjs'], 'syntax check', projectRoot);
  node(['scripts/context-audit.mjs'], 'context audit', projectRoot);
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function acquirePublishLock(projectRoot) {
  const { runtimeDirectory, lockFile } = runtimeDirectories(projectRoot);
  mkdirSync(runtimeDirectory, { recursive: true });
  const token = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token,
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockFile, `${payload}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      return {
        release() {
          let current;
          try {
            current = JSON.parse(readFileSync(lockFile, 'utf8'));
          } catch (error) {
            if (error?.code === 'ENOENT') {
              return;
            }
            throw error;
          }
          if (current?.token === token) {
            rmSync(lockFile, { force: true });
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
      let owner = null;
      try {
        owner = JSON.parse(readFileSync(lockFile, 'utf8'));
      } catch {
        owner = null;
      }
      if (processIsAlive(owner?.pid)) {
        throw new Error(
          `auto-publish lock is held by active process ${owner.pid}`,
        );
      }
      if (!owner) {
        const ageMs = Date.now() - statSync(lockFile).mtimeMs;
        if (ageMs < 15 * 60 * 1000) {
          throw new Error('auto-publish lock exists with invalid content');
        }
      }
      rmSync(lockFile, { force: true });
    }
  }
  throw new Error('failed to acquire auto-publish lock');
}

function runGit(args, options = {}) {
  return git(args, options);
}

export function runSystemPublish({
  projectRoot = root,
  validate = () => validateProject(projectRoot),
  capturedAt = new Date().toISOString(),
} = {}) {
  let lock = null;
  let stagedByPublish = false;
  let committed = false;
  let stagedScope = [];
  const result = { ok: false, capturedAt, status: 'started' };
  try {
    lock = acquirePublishLock(projectRoot);
    const branch = runGit(['branch', '--show-current'], { projectRoot });
    if (branch !== 'main') {
      throw new Error(
        `auto-publish requires main branch, got ${branch || 'detached'}`,
      );
    }
    const existingStaged = runGit(
      ['diff', '--cached', '--quiet'],
      { allowStatus: true, projectRoot },
    );
    const existingStagedStatus =
      typeof existingStaged === 'string'
        ? 0
        : existingStaged?.status ?? 'unknown';
    if (existingStagedStatus === 1) {
      throw new Error('existing staged changes require manual review');
    }
    if (existingStagedStatus !== 0) {
      throw new Error(
        `unable to inspect staged changes (status=${existingStagedStatus})`,
      );
    }

    const initialHead = runGit(['rev-parse', 'HEAD'], { projectRoot });
    const existingPaths = allowlist.filter((entry) =>
      existsSync(path.join(projectRoot, entry)),
    );
    stagedScope = existingPaths;
    runGit(['add', '--', ...existingPaths], { projectRoot });
    stagedByPublish = true;
    const stagedFiles = runGit(
      ['diff', '--cached', '--name-only'],
      { projectRoot },
    )
      .split(/\r?\n/u)
      .filter(Boolean);
    const disallowed = stagedFiles.filter(
      (file) => !isAllowlistedPath(file),
    );
    if (disallowed.length > 0) {
      throw new Error(`non-allowlisted path staged: ${disallowed[0]}`);
    }
    const forbidden = stagedFiles.filter(
      (file) =>
        !reportSourceExceptions.has(file)
        && forbiddenPaths.some((pattern) => pattern.test(file)),
    );
    if (forbidden.length > 0) {
      throw new Error(`forbidden path staged: ${forbidden[0]}`);
    }

    if (stagedFiles.length > 0) {
      const stagedDiff = runGit(
        [
          'diff',
          '--cached',
          '--no-color',
          '--unified=0',
          '--text',
        ],
        { projectRoot },
      );
      if (secretPatterns.some((pattern) => pattern.test(stagedDiff))) {
        throw new Error('credential-like content detected in staged diff');
      }
      runGit(['diff', '--cached', '--check'], { projectRoot });
      validate();
      const headBeforeCommit = runGit(['rev-parse', 'HEAD'], {
        projectRoot,
      });
      if (headBeforeCommit !== initialHead) {
        throw new Error('HEAD changed during auto-publish validation');
      }
      const concurrentStaged = runGit(
        ['diff', '--cached', '--name-only'],
        { projectRoot },
      )
        .split(/\r?\n/u)
        .filter(Boolean)
        .sort();
      const expectedStaged = [...stagedFiles].sort();
      if (
        concurrentStaged.length !== expectedStaged.length
        || concurrentStaged.some(
          (file, index) => file !== expectedStaged[index],
        )
      ) {
        throw new Error('staged paths changed during auto-publish validation');
      }
      const commitMessage = `chore: auto-publish system update ${capturedAt}`;
      runGit(['commit', '-m', commitMessage], { projectRoot });
      committed = true;
      result.commit = runGit(['rev-parse', '--short', 'HEAD'], {
        projectRoot,
      });
    } else {
      result.commit = null;
    }

    const ahead = Number(
      runGit(['rev-list', '--count', '@{u}..HEAD'], { projectRoot }),
    );
    if (ahead > 0) {
      if (stagedFiles.length === 0) {
        const aheadFiles = runGit(
          ['diff', '--name-only', '@{u}..HEAD'],
          { projectRoot },
        )
          .split(/\r?\n/u)
          .filter(Boolean);
        const forbiddenAhead = aheadFiles.filter(
          (file) =>
            !reportSourceExceptions.has(file)
            && forbiddenPaths.some((pattern) => pattern.test(file)),
        );
        if (forbiddenAhead.length > 0) {
          throw new Error(
            `forbidden path exists in unpushed commits: ${forbiddenAhead[0]}`,
          );
        }
        const aheadDiff = runGit(
          [
            'diff',
            '@{u}..HEAD',
            '--no-color',
            '--unified=0',
            '--text',
          ],
          { projectRoot },
        );
        if (secretPatterns.some((pattern) => pattern.test(aheadDiff))) {
          throw new Error(
            'credential-like content detected in unpushed commits',
          );
        }
        runGit(['diff', '--check', '@{u}..HEAD'], { projectRoot });
        validate();
      }
      runGit(['push', 'origin', 'main'], { projectRoot });
      result.pushed = true;
    } else {
      result.pushed = false;
    }
    result.ok = true;
    result.status =
      stagedFiles.length > 0 || result.pushed ? 'published' : 'noop';
    result.changedFiles = stagedFiles.length;
  } catch (error) {
    if (stagedByPublish && !committed && stagedScope.length > 0) {
      try {
        runGit(
          ['reset', '--mixed', 'HEAD', '--', ...stagedScope],
          { projectRoot },
        );
      } catch (cleanupError) {
        error.message =
          `${error.message}; failed to restore staged paths: `
          + String(cleanupError.message ?? cleanupError);
      }
    }
    result.status = 'failed';
    result.error = String(error.message ?? error).slice(0, 500);
  } finally {
    if (lock) {
      try {
        lock.release();
      } catch (releaseError) {
        result.ok = false;
        result.status = 'failed';
        result.error =
          `${result.error ? `${result.error}; ` : ''}`
          + `failed to release auto-publish lock: `
          + String(releaseError.message ?? releaseError);
      }
    }
    log(result, projectRoot);
  }
  return result;
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = runSystemPublish();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}
