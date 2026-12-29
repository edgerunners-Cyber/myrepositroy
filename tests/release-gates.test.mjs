import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkJavaScriptSyntax,
  discoverJavaScriptFiles,
} from '../scripts/check-js-syntax.mjs';
import {
  REQUIRED_RELEASE_PATHS,
  RELEASE_GATE_STAGES,
  checkRequiredArtifacts,
  runReleaseGates,
} from '../scripts/verify-release-gates.mjs';

function writeFile(projectRoot, relativePath, content) {
  const absolutePath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content, 'utf8');
}

function createFixture(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'release-gates-test-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const item of REQUIRED_RELEASE_PATHS) {
    const absolutePath = path.join(root, item.path);
    if (item.type === 'directory') {
      fs.mkdirSync(absolutePath, { recursive: true });
    } else {
      writeFile(root, item.path, '{}\n');
    }
  }
  return root;
}

test('JavaScript discovery includes source files and skips ignored trees', async (t) => {
  const root = createFixture(t);
  fs.rmSync(path.join(root, 'scripts/context-audit.mjs'));
  writeFile(root, 'lib/good.mjs', 'export const good = true;\n');
  writeFile(root, 'scripts/tool.js', 'export const tool = true;\n');
  writeFile(root, 'tests/case.test.mjs', 'export const testFile = true;\n');
  writeFile(root, 'lib/readme.txt', 'not javascript\n');
  writeFile(root, 'lib/node_modules/bad.js', 'not javascript\n');
  writeFile(root, 'lib/.hidden/bad.js', 'not javascript\n');
  const files = await discoverJavaScriptFiles(root, {
    directories: ['lib', 'scripts', 'tests'],
  });
  assert.deepEqual(files, [
    'lib/good.mjs',
    'scripts/tool.js',
    'tests/case.test.mjs',
  ]);
});

test('JavaScript syntax check reports invalid files without throwing', async (t) => {
  const root = createFixture(t);
  fs.rmSync(path.join(root, 'scripts/context-audit.mjs'));
  writeFile(root, 'lib/good.mjs', 'export const good = true;\n');
  writeFile(root, 'scripts/bad.mjs', 'export const = ;\n');
  const result = await checkJavaScriptSyntax({
    projectRoot: root,
    directories: ['lib', 'scripts'],
    concurrency: 2,
  });
  assert.equal(result.ok, false);
  assert.equal(result.files_checked, 2);
  assert.equal(result.concurrency, 2);
  assert.deepEqual(result.failures.map((item) => item.file), ['scripts/bad.mjs']);
});

test('required release artifacts detect missing and wrong-type paths', async (t) => {
  const root = createFixture(t);
  const valid = await checkRequiredArtifacts(root);
  assert.equal(valid.ok, true);
  fs.rmSync(path.join(root, 'README.md'));
  fs.rmSync(path.join(root, 'tests'), { recursive: true, force: true });
  writeFile(root, 'tests', 'wrong type\n');
  const invalid = await checkRequiredArtifacts(root);
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.missing, ['README.md']);
  assert.deepEqual(invalid.wrong_type, [
    { path: 'tests', expected: 'directory' },
  ]);
});

test('release gates run in order and fail closed at the first failing stage', async (t) => {
  const root = createFixture(t);
  const calls = [];
  const overrides = Object.fromEntries(
    RELEASE_GATE_STAGES.map((stage) => [
      stage,
      async () => {
        calls.push(stage);
        return { injected: true };
      },
    ]),
  );
  const passed = await runReleaseGates({
    projectRoot: root,
    overrides,
  });
  assert.equal(passed.ok, true);
  assert.deepEqual(calls, [...RELEASE_GATE_STAGES]);

  const failedCalls = [];
  const failed = await runReleaseGates({
    projectRoot: root,
    overrides: {
      'required-artifacts': async () => {
        failedCalls.push('required-artifacts');
      },
      syntax: async () => {
        failedCalls.push('syntax');
        throw new Error('synthetic syntax gate failure');
      },
      tests: async () => {
        failedCalls.push('tests');
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.failed_stage, 'syntax');
  assert.match(failed.error, /synthetic syntax gate failure/);
  assert.deepEqual(failedCalls, ['required-artifacts', 'syntax']);
});
