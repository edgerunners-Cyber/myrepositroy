import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  runSystemPublish,
  systemGitExecutable,
  validateProject,
} from '../scripts/publish-system-update.mjs';

function git(projectRoot, args) {
  return execFileSync(systemGitExecutable, ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
    },
  }).trim();
}

function writeFile(projectRoot, relativePath, content) {
  const absolutePath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content, 'utf8');
}

function createFixture(t, { withRemote = false } = {}) {
  const fixtureRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.autopublish-test-'),
  );
  const projectRoot = path.join(fixtureRoot, 'repo');
  fs.mkdirSync(projectRoot);
  t.after(() =>
    fs.rmSync(fixtureRoot, { recursive: true, force: true }),
  );
  git(projectRoot, ['init', '-b', 'main']);
  git(projectRoot, ['config', 'user.name', 'Auto Publish Test']);
  git(projectRoot, ['config', 'user.email', 'autopublish@example.invalid']);
  git(projectRoot, ['config', 'core.autocrlf', 'false']);
  writeFile(projectRoot, 'lib/state.txt', 'baseline\n');
  writeFile(
    projectRoot,
    'reports/ops-console/operator.html',
    '<!doctype html><title>baseline</title>\n',
  );
  git(projectRoot, [
    'add',
    '--',
    'lib/state.txt',
    'reports/ops-console/operator.html',
  ]);
  git(projectRoot, ['commit', '-m', 'baseline']);
  if (withRemote) {
    const remoteRoot = path.join(fixtureRoot, 'origin.git');
    fs.mkdirSync(remoteRoot);
    git(remoteRoot, ['init', '--bare', '-b', 'main']);
    git(projectRoot, ['remote', 'add', 'origin', remoteRoot]);
    git(projectRoot, ['push', '-u', 'origin', 'main']);
  }
  return { fixtureRoot, projectRoot };
}

test('failed validation restores the auto-publish staging area', (t) => {
  const { projectRoot } = createFixture(t);
  writeFile(projectRoot, 'lib/state.txt', 'changed\n');

  const result = runSystemPublish({
    projectRoot,
    validate() {
      throw new Error('forced validation failure');
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /forced validation failure/);
  assert.equal(git(projectRoot, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(projectRoot, ['diff', '--name-only']), 'lib/state.txt');
  assert.equal(
    fs.existsSync(path.join(projectRoot, '.runtime', 'system-autopublish.lock')),
    false,
  );
});

test('successful validation commits, pushes, and leaves a clean index', (t) => {
  const { projectRoot } = createFixture(t, { withRemote: true });
  writeFile(projectRoot, 'lib/state.txt', 'published\n');
  writeFile(
    projectRoot,
    'reports/ops-console/operator.html',
    '<!doctype html><title>published</title>\n',
  );
  const beforeHead = git(projectRoot, ['rev-parse', 'HEAD']);

  const result = runSystemPublish({
    projectRoot,
    validate() {},
    capturedAt: '2026-12-28T10:00:00.000Z',
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'published');
  assert.equal(result.pushed, true);
  assert.notEqual(git(projectRoot, ['rev-parse', 'HEAD']), beforeHead);
  assert.equal(git(projectRoot, ['diff', '--cached', '--name-only']), '');
  assert.deepEqual(
    git(projectRoot, ['show', '--format=', '--name-only', 'HEAD'])
      .split(/\r?\n/u)
      .filter(Boolean)
      .sort(),
    ['lib/state.txt', 'reports/ops-console/operator.html'],
  );
  assert.equal(
    git(projectRoot, ['rev-parse', 'origin/main']),
    git(projectRoot, ['rev-parse', 'HEAD']),
  );
});

test('scheduling platform source is auto-published', (t) => {
  const { projectRoot } = createFixture(t, { withRemote: true });
  writeFile(
    projectRoot,
    'scheduling-platform/runtime.mjs',
    'export const runtime = true;\n',
  );

  const result = runSystemPublish({
    projectRoot,
    validate() {},
    capturedAt: '2026-12-28T10:05:00.000Z',
  });

  assert.equal(result.ok, true);
  assert.equal(result.pushed, true);
  assert.deepEqual(
    git(projectRoot, ['show', '--format=', '--name-only', 'HEAD'])
      .split(/\r?\n/u)
      .filter(Boolean),
    ['scheduling-platform/runtime.mjs'],
  );
});

test('active publish lock blocks a second auto-publisher', (t) => {
  const { projectRoot } = createFixture(t);
  writeFile(
    projectRoot,
    '.runtime/system-autopublish.lock',
    `${JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: 'active-lock',
    })}\n`,
  );

  const result = runSystemPublish({
    projectRoot,
    validate() {},
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /lock is held by active process/);
  assert.equal(
    fs.existsSync(path.join(projectRoot, '.runtime', 'system-autopublish.lock')),
    true,
  );
});

test('existing valid unpushed commits are validated before push', (t) => {
  const { projectRoot } = createFixture(t, { withRemote: true });
  writeFile(projectRoot, 'lib/state.txt', 'manual commit\n');
  git(projectRoot, ['add', '--', 'lib/state.txt']);
  git(projectRoot, ['commit', '-m', 'manual change']);
  let validationCalls = 0;

  const result = runSystemPublish({
    projectRoot,
    validate() {
      validationCalls += 1;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.pushed, true);
  assert.equal(validationCalls, 1);
  assert.equal(
    git(projectRoot, ['rev-parse', 'origin/main']),
    git(projectRoot, ['rev-parse', 'HEAD']),
  );
});

test('validation child tests inherit the resolved Git PATH', (t) => {
  const fixtureRoot = fs.mkdtempSync(
    path.join(process.cwd(), '.autopublish-test-'),
  );
  const projectRoot = path.join(fixtureRoot, 'repo');
  fs.mkdirSync(projectRoot);
  t.after(() =>
    fs.rmSync(fixtureRoot, { recursive: true, force: true }),
  );
  writeFile(
    projectRoot,
    'tests/git-path.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import { execFileSync } from 'node:child_process';",
      "import test from 'node:test';",
      '',
      "test('git resolves in validation child process', () => {",
      "  const version = execFileSync('git', ['--version'], { encoding: 'utf8' });",
      '  assert.match(version, /^git version /);',
      '});',
      '',
    ].join('\n'),
  );
  writeFile(projectRoot, 'scripts/context-audit.mjs', "process.exit(0);\n");
  writeFile(projectRoot, 'scripts/check-js-syntax.mjs', "process.exit(0);\n");

  const originalPath = process.env.PATH;
  process.env.PATH = 'C:\\Windows\\System32;C:\\Windows';
  try {
    validateProject(projectRoot);
  } finally {
    process.env.PATH = originalPath;
  }
});
