import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CapabilityAgentExecutor,
} from '../agent-platform/capability-executor.mjs';
import {
  createDefaultCapabilityHandlers,
} from '../agent-platform/capability-handlers.mjs';
import { sha256Json } from '../lib/domain-crypto.mjs';

function serviceStub() {
  const started = [];
  const heartbeats = [];
  const completed = [];
  return {
    started,
    heartbeats,
    completed,
    async startCapabilityRun(input) {
      started.push(input);
      return {
        runId: '00000000-0000-4000-8000-000000000900',
        leaseToken: '00000000-0000-4000-8000-000000000901',
        ...input,
        status: 'running',
        attemptCount: 1,
        externalWrites: 0,
      };
    },
    async heartbeatCapabilityRun(input) {
      heartbeats.push(input);
      return {
        runId: input.runId,
        heartbeatAt: '2026-12-28T00:00:01.000Z',
        leaseExpiresAt: '2026-12-28T00:02:01.000Z',
      };
    },
    async completeCapabilityRun(input) {
      completed.push(input);
      return {
        runId: input.runId,
        ...input,
        externalWrites: 0,
      };
    },
  };
}

test('capability agent executes one registered deterministic handler and records output hash', async () => {
  const service = serviceStub();
  const executor = new CapabilityAgentExecutor({
    service,
    handlers: {
      'data.source_catalog.snapshot': async (input) => ({
        inspected: 1,
        input,
        externalWrites: 0,
      }),
    },
  });
  const result = await executor.execute({
    agentId: 'sg-capability-data-agent',
    capability: 'data.source_catalog.snapshot',
    input: { marker: true },
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.attemptCount, 1);
  assert.equal(result.externalWrites, 0);
  assert.equal(
    result.outputSha256,
    sha256Json({
      inspected: 1,
      input: { marker: true },
      externalWrites: 0,
    }),
  );
  assert.equal(service.started.length, 1);
  assert.equal(service.started[0].inputSha256, sha256Json({ marker: true }));
  assert.equal(service.completed[0].status, 'succeeded');
});

test('capability agent isolates failure and never retries', async () => {
  const service = serviceStub();
  let calls = 0;
  const executor = new CapabilityAgentExecutor({
    service,
    handlers: {
      'workflow.tap.plan': async () => {
        calls += 1;
        const error = new Error('bridge failed');
        error.code = 'CAPABILITY_BRIDGE_FAILED';
        throw error;
      },
    },
  });
  const result = await executor.execute({
    agentId: 'sg-capability-workflow-agent',
    capability: 'workflow.tap.plan',
    input: { sourceFile: 'D:\\tmp\\requirements.json' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'CAPABILITY_BRIDGE_FAILED');
  assert.equal(result.attemptCount, 1);
  assert.equal(calls, 1);
  assert.equal(service.completed[0].status, 'failed');
});

test('capability agent heartbeats while a long handler is still running', async () => {
  const service = serviceStub();
  const executor = new CapabilityAgentExecutor({
    service,
    heartbeatIntervalMs: 1_000,
    handlers: {
      'data.control_plane.health.snapshot': async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_050));
        return { healthy: true, externalWrites: 0 };
      },
    },
  });
  const result = await executor.execute({
    agentId: 'sg-capability-data-agent',
    capability: 'data.control_plane.health.snapshot',
    input: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.attemptCount, 1);
  assert.equal(service.heartbeats.length >= 1, true);
  assert.equal(
    service.heartbeats[0].leaseToken,
    '00000000-0000-4000-8000-000000000901',
  );
});

test('capability agent aborts handler at maximum runtime', async () => {
  const service = serviceStub();
  const executor = new CapabilityAgentExecutor({
    service,
    maximumRuntimeMs: 25,
    handlers: {
      'data.control_plane.health.snapshot': async (_input, { signal }) => (
        new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 1_000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        })
      ),
    },
  });
  const result = await executor.execute({
    agentId: 'sg-capability-data-agent',
    capability: 'data.control_plane.health.snapshot',
    input: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'CAPABILITY_RUN_TIMEOUT');
  assert.equal(result.attemptCount, 1);
  assert.equal(service.completed[0].status, 'failed');
  assert.equal(service.completed[0].errorCode, 'CAPABILITY_RUN_TIMEOUT');
});

test('capability agent rejects external-write output and arbitrary capability use', async () => {
  const service = serviceStub();
  const executor = new CapabilityAgentExecutor({
    service,
    handlers: {
      'data.source_catalog.snapshot': async () => ({
        inspected: 1,
        externalWrites: 0,
      }),
      'optimization.reviews.reconcile': async () => ({
        inspected: 1,
        externalWrites: 1,
      }),
    },
  });
  const unsafe = await executor.execute({
    agentId: 'sg-capability-optimization-agent',
    capability: 'optimization.reviews.reconcile',
    input: {},
  });
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.errorCode, 'CAPABILITY_OUTPUT_INVALID');
  await assert.rejects(
    () => executor.execute({
      agentId: 'sg-capability-data-agent',
      capability: 'workflow.tap.plan',
      input: {},
    }),
    /Capability unavailable/u,
  );
  await assert.rejects(
    () => executor.execute({
      agentId: 'sg-capability-data-agent',
      capability: 'data.source_catalog.snapshot',
      input: { access_token: 'forbidden' },
    }),
    /credential field forbidden/iu,
  );
});

test('default capability handlers bind fixed read-only and external planning commands', async () => {
  const calls = [];
  const handlers = createDefaultCapabilityHandlers({
    health: {
      async snapshot() {
        return { ok: true, externalWrites: 0 };
      },
    },
    source: {
      async snapshot() {
        return { connectors: 4, externalWrites: 0 };
      },
    },
    scheduling: {
      async snapshot() {
        return { tasks: 40, externalWrites: 0 };
      },
    },
    externalRuntime: async (command, options) => {
      calls.push({ command, options });
      return {
        ok: true,
        command,
        externalWrites: 0,
        executionAuthority: 'none',
      };
    },
  });
  assert.deepEqual(
    await handlers['data.source_catalog.snapshot']({}),
    { connectors: 4, externalWrites: 0 },
  );
  assert.deepEqual(
    await handlers['workflow.tap.plan']({
      sourceFile: 'D:\\tmp\\tap-rows.json',
      options: { creator_commission_rate: 800 },
      workflowPackageRoot: 'must-not-be-forwarded',
    }),
    {
      ok: true,
      command: 'tap.plan',
      externalWrites: 0,
      executionAuthority: 'none',
    },
  );
  assert.deepEqual(calls, [{
    command: 'tap.plan',
    options: {
      sourceFile: 'D:\\tmp\\tap-rows.json',
      options: { creator_commission_rate: 800 },
    },
  }]);
});
