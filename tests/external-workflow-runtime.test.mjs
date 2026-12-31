import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertRequirementTablePath,
  runExternalWorkflow,
  verifyLegacyWorkflowRules,
  validateExternalWorkflowResult,
} from '../tool-factory/external-workflow-runtime.mjs';
import { main as toolWorkflowsMain } from '../scripts/tool-workflows.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'external-workflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'legacy-package');
  fs.mkdirSync(packageRoot, { recursive: true });
  const source = path.join(root, 'listing.xlsx');
  fs.writeFileSync(source, Buffer.from('fake-xlsx-table'));
  const bridge = path.join(root, 'bridge.mjs');
  fs.writeFileSync(
    bridge,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const requestPath = value('--request');
const outputPath = value('--output');
const request = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
if (request.options?.fail) process.exit(7);
const result = {
  schema_version: 'external-workflow-result.v1',
  command: request.command,
  workflow_code: request.workflow_code,
  stage: 'test_stage',
  ok: true,
  external_writes: 0,
  execution_authority: 'none',
  network_required: false,
  input_sha256: request.input_sha256,
  generated_at: '2026-12-30T08:00:00.000Z',
  summary: {
    store_scope_count: request.store_scope?.store_count ?? 0,
    options: request.options,
    staged_relative: request.source_file,
    proxy_disabled: process.env.HTTP_PROXY === 'http://127.0.0.1:9',
  },
};
if (request.options?.forbidden) result.summary.customer_secret = 'must-be-rejected';
fs.writeFileSync(outputPath, JSON.stringify(result));
`,
    'utf8',
  );
  return { root, packageRoot, source, bridge };
}

test('external workflow runner stages input, passes approved scope, and returns no authority', async (t) => {
  const fake = fixture(t);
  let nextId = 0;
  const result = await runExternalWorkflow('listing.plan', {
    sourceFile: fake.source,
    options: {
      sheet_name: 'Sheet1',
      merge_same_product: true,
      shop_code: 'CNSGCBCPLLCV',
    },
    runtimeRoot: path.join(fake.root, 'runs'),
    workflowPackageRoot: fake.packageRoot,
    executable: process.execPath,
    commandConfig: {
      bridgePath: fake.bridge,
      timeoutMs: 10_000,
    },
    ruleVerifier: async () => ({
      ok: true,
      ruleVersion: 'test-rule-v1',
      rulesSha256: 'a'.repeat(64),
    }),
    id: () => `run-0000000${++nextId}`,
    clock: () => new Date('2026-12-30T08:00:00.000Z'),
  });
  assert.equal(result.ok, true);
  assert.equal(result.externalWrites, 0);
  assert.equal(result.executionAuthority, 'none');
  assert.equal(result.summary.store_scope_count, 26);
  assert.equal(result.summary.options.shop_code, 'CNSGCBCPLLCV');
  assert.equal(result.summary.staged_relative, 'input/listing.xlsx');
  assert.equal(result.summary.proxy_disabled, true);
  assert.equal(result.ruleVersion, 'test-rule-v1');
  assert.match(result.inputSha256, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(result.resultPath), true);
});

test('external workflow runner rejects sensitive output fields', async (t) => {
  const fake = fixture(t);
  await assert.rejects(
    () => runExternalWorkflow('listing.plan', {
      sourceFile: fake.source,
      options: { forbidden: true },
      runtimeRoot: path.join(fake.root, 'runs'),
      workflowPackageRoot: fake.packageRoot,
      executable: process.execPath,
      commandConfig: {
        bridgePath: fake.bridge,
        timeoutMs: 10_000,
      },
      ruleVerifier: async () => ({
        ok: true,
        ruleVersion: 'test-rule-v1',
        rulesSha256: 'a'.repeat(64),
      }),
      id: () => 'run-forbidden-001',
      clock: () => new Date('2026-12-30T08:00:00.000Z'),
    }),
    /result contains forbidden field/u,
  );
});

test('external workflow runner fails closed on bridge failure and bad extensions', async (t) => {
  const fake = fixture(t);
  await assert.rejects(
    () => runExternalWorkflow('listing.plan', {
      sourceFile: fake.source,
      options: { fail: true },
      runtimeRoot: path.join(fake.root, 'runs'),
      workflowPackageRoot: fake.packageRoot,
      executable: process.execPath,
      commandConfig: {
        bridgePath: fake.bridge,
        timeoutMs: 10_000,
      },
      ruleVerifier: async () => ({
        ok: true,
        ruleVersion: 'test-rule-v1',
        rulesSha256: 'a'.repeat(64),
      }),
      id: () => 'run-failing-001',
      clock: () => new Date('2026-12-30T08:00:00.000Z'),
    }),
    /EXTERNAL_WORKFLOW_BRIDGE_FAILED/u,
  );
  const badInput = path.join(fake.root, 'payload.exe');
  fs.writeFileSync(badInput, 'not-allowed');
  await assert.rejects(
    () => runExternalWorkflow('listing.plan', {
      sourceFile: badInput,
      runtimeRoot: path.join(fake.root, 'runs'),
      workflowPackageRoot: fake.packageRoot,
    }),
    /input extension invalid/u,
  );
});

test('external result validation rejects authority expansion', () => {
  assert.throws(
    () => validateExternalWorkflowResult({
      schema_version: 'external-workflow-result.v1',
      command: 'listing.plan',
      workflow_code: 'auto_listing',
      stage: 'test',
      ok: true,
      external_writes: 1,
      execution_authority: 'none',
      input_sha256: 'a'.repeat(64),
      generated_at: '2026-12-30T08:00:00.000Z',
      summary: {},
    }, {
      command: 'listing.plan',
      workflowCode: 'auto_listing',
      inputSha256: 'a'.repeat(64),
    }),
    /result envelope invalid/u,
  );
});

test('bundled migration samples are rejected as business requirement inputs', () => {
  assert.throws(
    () => assertRequirementTablePath(
      'D:\\codex\\projects\\tiktok-shop-workflow-imports\\sample.xlsx',
      {
        legacyImportRoot:
          'D:\\codex\\projects\\tiktok-shop-workflow-imports',
      },
    ),
    (error) => error?.code === 'BUNDLED_SAMPLE_NOT_REQUIREMENT',
  );
  assert.equal(
    assertRequirementTablePath('D:\\codex\\uploads\\requirement.xlsx', {
      legacyImportRoot:
        'D:\\codex\\projects\\tiktok-shop-workflow-imports',
    }),
    path.resolve('D:\\codex\\uploads\\requirement.xlsx'),
  );
});

test('legacy rule lock accepts exact source and rejects silent change', async (t) => {
  const fake = fixture(t);
  const ruleFile = path.join(fake.packageRoot, 'rules.py');
  fs.writeFileSync(ruleFile, 'RULE = 1\n');
  const bytes = fs.statSync(ruleFile).size;
  const sha256 = (await import('node:crypto'))
    .createHash('sha256')
    .update(fs.readFileSync(ruleFile))
    .digest('hex');
  const manifestPath = path.join(fake.root, 'rules.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    schema_version: 'legacy-workflow-rule-lock.v1',
    workflows: {
      auto_listing: {
        rule_version: 'test-rule-v1',
        files: [{ path: 'rules.py', bytes, sha256 }],
      },
    },
  }));
  const verified = await verifyLegacyWorkflowRules('auto_listing', {
    packageRoot: fake.packageRoot,
    manifestPath,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.ruleVersion, 'test-rule-v1');
  fs.writeFileSync(ruleFile, 'RULE = 2\n');
  await assert.rejects(
    () => verifyLegacyWorkflowRules('auto_listing', {
      packageRoot: fake.packageRoot,
      manifestPath,
    }),
    (error) => error?.code === 'LEGACY_WORKFLOW_RULES_CHANGED',
  );
});

test('tool-workflows plan-listing maps CLI options without database access', async () => {
  let sink = '';
  const calls = [];
  const exitCode = await toolWorkflowsMain([
    'plan-listing',
    '--input=C:\\tables\\products.xlsx',
    '--sheet=Sheet1',
    '--shop-code=CNSGCBCPLLCV',
    '--no-merge',
  ], {
    output: {
      write(chunk) {
        sink += String(chunk);
      },
    },
    externalRuntime: async (command, options) => {
      calls.push({ command, options });
      return {
        ok: true,
        command,
        workflowCode: 'auto_listing',
        externalWrites: 0,
        executionAuthority: 'none',
      };
    },
    serviceFactory() {
      throw new Error('database service must not be created for planning');
    },
    close: async () => {},
  });
  assert.equal(exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'listing.plan');
  assert.deepEqual(calls[0].options.options, {
    sheet_name: 'Sheet1',
    merge_same_product: false,
    shop_code: 'CNSGCBCPLLCV',
  });
  assert.equal(JSON.parse(sink.trim()).externalWrites, 0);
});

test('tool-workflows plan-listing can load authorized runtime profiles from registry', async () => {
  let sink = '';
  const calls = [];
  let closed = 0;
  const exitCode = await toolWorkflowsMain([
    'plan-listing',
    '--input=C:\\tables\\products.xlsx',
    '--shop-code=CNSGCBJMLLT8',
    '--registry',
  ], {
    output: {
      write(chunk) {
        sink += String(chunk);
      },
    },
    shopProfileProvider: async () => ({
      CNSGCBJMLLT8: {
        currency: 'SGD',
        warehouse_id: '7306400449010501377',
      },
    }),
    externalRuntime: async (command, options) => {
      calls.push({ command, options });
      return {
        ok: true,
        command,
        workflowCode: 'auto_listing',
        externalWrites: 0,
        executionAuthority: 'none',
      };
    },
    close: async () => {
      closed += 1;
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(closed, 1);
  assert.deepEqual(calls[0].options.options.runtime_profiles, {
    CNSGCBJMLLT8: {
      currency: 'SGD',
      warehouse_id: '7306400449010501377',
    },
  });
  assert.equal(JSON.parse(sink.trim()).externalWrites, 0);
});
