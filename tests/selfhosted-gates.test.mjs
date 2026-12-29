import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  runGateProcess,
  runSelfHostedGates,
  SELF_HOSTED_GATES,
  writeSelfHostedReport,
} from '../scripts/verify-selfhosted-gates.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selfhosted-gates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  return root;
}

test('self-hosted gates run in fixed order and keep only safe summaries', async (t) => {
  const root = fixture(t);
  const calls = [];
  const report = await runSelfHostedGates({
    projectRoot: root,
    executeGate: async (gate) => {
      calls.push(gate.id);
      return {
        id: gate.id,
        ok: true,
        exit_code: 0,
        duration_ms: 12.3,
        output_bytes: 100,
        output_sha256: 'a'.repeat(64),
        stderr_bytes: 0,
        stderr_sha256: 'b'.repeat(64),
        result: { ok: true, status: 'passed' },
        raw_output: 'token=must-not-be-written',
      };
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.status, 'passed');
  assert.deepEqual(calls, SELF_HOSTED_GATES.map((gate) => gate.id));
  assert.equal(report.steps.length, SELF_HOSTED_GATES.length);
  assert.equal(
    JSON.stringify(report).includes('must-not-be-written'),
    false,
  );

  const target = await writeSelfHostedReport(report, undefined, root);
  assert.equal(target, path.join(root, 'reports', 'selfhosted-gates-v1.json'));
  const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(stored.steps.length, SELF_HOSTED_GATES.length);
  assert.equal(JSON.stringify(stored).includes('raw_output'), false);
});

test('first failing gate stops execution and marks remaining gates skipped', async (t) => {
  const root = fixture(t);
  const calls = [];
  const report = await runSelfHostedGates({
    projectRoot: root,
    executeGate: async (gate) => {
      calls.push(gate.id);
      if (calls.length === 2) {
        return {
          id: gate.id,
          ok: false,
          exit_code: 1,
          duration_ms: 5,
          error_code: 'SAFE_FAILURE',
          output_bytes: 10,
          output_sha256: 'c'.repeat(64),
          stderr_bytes: 0,
          stderr_sha256: 'd'.repeat(64),
          result: null,
        };
      }
      return {
        id: gate.id,
        ok: true,
        exit_code: 0,
        duration_ms: 2,
        output_bytes: 0,
        output_sha256: null,
        stderr_bytes: 0,
        stderr_sha256: null,
        result: { ok: true },
      };
    },
  });

  assert.equal(report.ok, false);
  assert.equal(report.status, 'failed');
  assert.equal(calls.length, 2);
  assert.equal(report.steps[1].status, 'failed');
  assert.equal(report.steps[1].error_code, 'SAFE_FAILURE');
  assert.equal(
    report.steps.slice(2).every(
      (step) => step.status === 'skipped'
        && step.reason === 'PREVIOUS_GATE_FAILED',
    ),
    true,
  );
  await assert.rejects(
    () => writeSelfHostedReport(report, '../escape.json', root),
    /reports\/\*\.json/,
  );
});

test('gate process returns safe JSON result without raw output', async (t) => {
  const root = fixture(t);
  fs.writeFileSync(
    path.join(root, 'scripts', 'pass.mjs'),
    [
      'process.stdout.write(JSON.stringify({ ok: true, status: "passed", secret: "hidden" }) + "\\n");',
      '',
    ].join('\n'),
  );
  const result = await runGateProcess(
    {
      id: 'fixture-pass',
      script: 'scripts/pass.mjs',
      timeoutMs: 10_000,
    },
    { projectRoot: root },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { ok: true, status: 'passed' });
  assert.equal(JSON.stringify(result).includes('hidden'), false);
});

test('nonzero and timed-out gate processes return safe failure codes', async (t) => {
  const root = fixture(t);
  fs.writeFileSync(
    path.join(root, 'scripts', 'fail.mjs'),
    [
      'process.stdout.write(JSON.stringify({ ok: false, code: "SAFE_CODE", message: "token=secret" }) + "\\n");',
      'process.exit(1);',
      '',
    ].join('\n'),
  );
  const failed = await runGateProcess(
    {
      id: 'fixture-fail',
      script: 'scripts/fail.mjs',
      timeoutMs: 10_000,
    },
    { projectRoot: root },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error_code, 'SAFE_CODE');
  assert.equal(JSON.stringify(failed).includes('token=secret'), false);

  fs.writeFileSync(
    path.join(root, 'scripts', 'slow.mjs'),
    'setTimeout(() => process.exit(0), 5000);\n',
  );
  const timedOut = await runGateProcess(
    {
      id: 'fixture-timeout',
      script: 'scripts/slow.mjs',
      timeoutMs: 50,
    },
    { projectRoot: root },
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error_code, 'GATE_TIMEOUT');
});
