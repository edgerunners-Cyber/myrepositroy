import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCHEDULE_TASK_CATALOG,
  SCHEDULE_TASK_CATALOG_SHA256,
} from '../scheduling-platform/catalog.mjs';
import {
  MAX_SCHEDULER_CONCURRENCY,
  SchedulingPlatformWorker,
} from '../scheduling-platform/worker.mjs';

const ORDER_TASK = 'tiktok-shop-sg.shop.orders.read';
const STARTED_AT = '2026-12-28T00:00:00.000Z';
const LEASE_EXPIRES_AT = '2026-12-28T01:00:00.000Z';

function service() {
  return {
    async publishScheduleCatalog() {
      return {
        releaseId: '00000000-0000-4000-8000-000000002001',
        catalogVersion: SCHEDULE_TASK_CATALOG.catalogVersion,
        catalogSha256: SCHEDULE_TASK_CATALOG_SHA256,
        created: false,
        active: true,
      };
    },
    async snapshot() {
      return {};
    },
  };
}

function claim(index = 1, taskId = ORDER_TASK) {
  return {
    task: SCHEDULE_TASK_CATALOG.tasks.find(
      (candidate) => candidate.taskId === taskId,
    ),
    run: {
      taskId,
      runId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      leaseToken:
        `00000000-0000-4000-8000-${String(index + 1000).padStart(12, '0')}`,
      attempt: 1,
      startedAt: STARTED_AT,
      leaseExpiresAt: LEASE_EXPIRES_AT,
      status: 'running',
    },
  };
}

function runtime({
  claims = [],
  renew = async () => ({ renewed: true }),
  finish = async () => ({ ok: true }),
} = {}) {
  const calls = [];
  const renewals = [];
  const finishes = [];
  const pending = [...claims];
  const methods = {
    async syncTaskSchedules(request) {
      calls.push(['sync', request]);
      return { inserted: 1, updated: 2, unchanged: 3 };
    },
    async recoverExpiredLeases() {
      calls.push(['recover']);
      return { recovered: 0 };
    },
    async recordOverlaps() {
      calls.push(['overlap']);
      return { skippedOverlap: 0 };
    },
    async markExecutorUnavailable(request) {
      calls.push(['unavailable', request]);
      return { marked: 1 };
    },
    async claimNextDueTask(request) {
      calls.push(['claim', request]);
      return pending.shift() ?? null;
    },
    async renewLease(request) {
      renewals.push(request);
      return renew(request);
    },
    async finishLease(request) {
      finishes.push(request);
      return finish(request);
    },
  };
  return { methods, calls, renewals, finishes };
}

function worker(fake, executors, options = {}) {
  return new SchedulingPlatformWorker({
    service: service(),
    runtimeService: fake.methods,
    executors,
    owner: 'test-worker',
    ...options,
  });
}

test('worker runtime mode keeps catalog-only mode safe and bounded', async () => {
  assert.equal(MAX_SCHEDULER_CONCURRENCY, 4);
  assert.throws(
    () => worker(runtime(), {}, { concurrency: 5 }),
    /concurrency invalid/,
  );
  assert.throws(
    () => worker(runtime(), {
      'tiktok-ads-sg.ads.marketing_api.read': async () => ({
        status: 'succeeded',
      }),
    }),
    /task not allowed/,
  );

  const result = await new SchedulingPlatformWorker({
    service: service(),
  }).runOnce();
  assert.equal(result.externalWrites, 0);
  assert.equal('runtime' in result, false);
});

test('runtime worker prepares state, executes allowlisted task and closes lease', async () => {
  const fake = runtime({ claims: [claim()] });
  const executed = [];
  const instance = worker(fake, {
    [ORDER_TASK]: async (context) => {
      executed.push(context);
      return { status: 'succeeded', errorCode: null };
    },
  });

  const result = await instance.runOnce();

  assert.equal(result.mode, 'runtime');
  assert.equal(result.externalWrites, 0);
  assert.equal(result.runtime.claimed, 1);
  assert.equal(result.runtime.executions[0].status, 'succeeded');
  assert.equal(executed.length, 1);
  assert.equal(executed[0].taskId, ORDER_TASK);
  assert.equal(executed[0].signal instanceof AbortSignal, true);
  assert.deepEqual(
    fake.calls.map(([name]) => name),
    ['sync', 'recover', 'overlap', 'unavailable', 'claim', 'claim'],
  );
  assert.deepEqual(
    fake.calls[3][1].taskIds,
    [ORDER_TASK],
  );
  assert.equal(fake.finishes.length, 1);
  assert.equal(fake.finishes[0].status, 'succeeded');
  assert.equal(fake.finishes[0].errorCode, null);
  assert.equal(fake.renewals.length, 0);
});

test('runtime worker marks tasks without executors and claims nothing', async () => {
  const fake = runtime({ claims: [claim()] });
  const result = await worker(fake, {}).runOnce();

  assert.equal(result.runtime.executorUnavailable, 1);
  assert.equal(result.runtime.claimed, 0);
  assert.equal(fake.calls.some(([name]) => name === 'claim'), false);
  assert.equal(fake.finishes.length, 0);
});

test('runtime worker enforces its concurrency ceiling', async () => {
  const fake = runtime({
    claims: Array.from({ length: 6 }, (_, index) => claim(index + 1)),
  });
  let active = 0;
  let maximum = 0;
  const instance = worker(fake, {
    [ORDER_TASK]: async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { status: 'succeeded', errorCode: null };
    },
  }, { concurrency: 2 });

  const result = await instance.runOnce();

  assert.equal(result.runtime.claimed, 2);
  assert.equal(maximum, 2);
  assert.equal(
    fake.calls.filter(([name]) => name === 'claim').length,
    2,
  );
  assert.equal(fake.finishes.length, 2);
});

test('runtime worker heartbeats then records timeout as outcome_unknown', async () => {
  const fake = runtime({ claims: [claim()] });
  let executorCalls = 0;
  const instance = worker(fake, {
    [ORDER_TASK]: async ({ signal }) => {
      executorCalls += 1;
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
      });
      return { status: 'succeeded', errorCode: null };
    },
  }, {
    concurrency: 1,
    heartbeatIntervalMs: 5,
    runTimeoutMs: 25,
  });

  const result = await instance.runOnce();

  assert.equal(fake.renewals.length >= 1, true);
  assert.equal(result.runtime.claimed, 1);
  assert.equal(result.runtime.executions[0].status, 'outcome_unknown');
  assert.equal(result.runtime.executions[0].errorCode, 'EXECUTOR_TIMEOUT');
  assert.equal(executorCalls, 1);
  assert.equal(fake.finishes.length, 1);
  assert.equal(fake.finishes[0].status, 'outcome_unknown');
  assert.equal(fake.finishes[0].errorCode, 'EXECUTOR_TIMEOUT');
});

test('runtime worker does not infer a short-lease timeout while heartbeats renew', async () => {
  const shortLease = claim();
  const startedAt = Date.now();
  shortLease.run.startedAt = new Date(startedAt).toISOString();
  shortLease.run.leaseExpiresAt = new Date(startedAt + 300).toISOString();
  const fake = runtime({ claims: [shortLease] });
  let receivedTimeoutMs = 'not-called';
  const instance = worker(fake, {
    [ORDER_TASK]: async ({ timeoutMs }) => {
      receivedTimeoutMs = timeoutMs;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { status: 'succeeded', errorCode: null };
    },
  }, {
    concurrency: 1,
    heartbeatIntervalMs: 20,
  });

  const result = await instance.runOnce();

  assert.equal(receivedTimeoutMs, null);
  assert.equal(fake.renewals.length >= 1, true);
  assert.equal(result.runtime.executions[0].status, 'succeeded');
  assert.equal(result.runtime.executions[0].errorCode, null);
  assert.equal(fake.finishes[0].status, 'succeeded');
  assert.equal(fake.finishes[0].errorCode, null);
});

test('runtime worker aborts execution when lease heartbeat is lost', async () => {
  const fake = runtime({
    claims: [claim()],
    renew: async () => ({ renewed: false }),
  });
  let aborted = false;
  const instance = worker(fake, {
    [ORDER_TASK]: async ({ signal }) => {
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
      return { status: 'succeeded', errorCode: null };
    },
  }, {
    concurrency: 1,
    heartbeatIntervalMs: 5,
    runTimeoutMs: 500,
  });

  const result = await instance.runOnce();

  assert.equal(aborted, true);
  assert.equal(fake.renewals.length, 1);
  assert.equal(result.runtime.executions[0].status, 'outcome_unknown');
  assert.equal(
    result.runtime.executions[0].errorCode,
    'SCHEDULER_LEASE_LOST',
  );
  assert.equal(fake.finishes[0].status, 'outcome_unknown');
  assert.equal(fake.finishes[0].errorCode, 'SCHEDULER_LEASE_LOST');
});

test('runtime worker treats executor exceptions as uncertain, not retryable', async () => {
  const fake = runtime({ claims: [claim()] });
  const instance = worker(fake, {
    [ORDER_TASK]: async () => {
      throw new Error('socket closed after send');
    },
  });

  const result = await instance.runOnce();

  assert.equal(result.runtime.claimed, 1);
  assert.equal(result.runtime.executions[0].status, 'outcome_unknown');
  assert.equal(
    result.runtime.executions[0].errorCode,
    'EXECUTOR_OUTCOME_UNCERTAIN',
  );
  assert.equal(fake.finishes.length, 1);
  assert.equal(fake.finishes[0].status, 'outcome_unknown');
});

test('runtime worker does not start a claimed task after shutdown', async () => {
  const fake = runtime({ claims: [claim()] });
  const stopping = new AbortController();
  stopping.abort();
  let executed = false;
  const instance = worker(fake, {
    [ORDER_TASK]: async () => {
      executed = true;
      return { status: 'succeeded', errorCode: null };
    },
  }, {
    concurrency: 1,
    signal: stopping.signal,
  });

  const result = await instance.runOnce();

  assert.equal(executed, false);
  assert.equal(result.runtime.executions[0].status, 'outcome_unknown');
  assert.equal(result.runtime.executions[0].errorCode, 'WORKER_ABORTED');
  assert.equal(fake.finishes[0].errorCode, 'WORKER_ABORTED');
});

test('runtime worker surfaces lease completion persistence failure', async () => {
  const fake = runtime({
    claims: [claim()],
    finish: async () => {
      const error = new Error('database unavailable');
      error.code = 'SCHEDULER_FINISH_UNAVAILABLE';
      throw error;
    },
  });
  const instance = worker(fake, {
    [ORDER_TASK]: async () => ({
      status: 'succeeded',
      errorCode: null,
    }),
  });

  await assert.rejects(
    () => instance.runOnce(),
    (error) => error.code === 'SCHEDULER_LEASE_FINISH_FAILED'
      && /SCHEDULER_FINISH_UNAVAILABLE/.test(error.message),
  );
});
