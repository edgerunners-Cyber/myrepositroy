import { performance } from 'node:perf_hooks';

import { buildSyntheticScheduleCatalog } from '../lib/engineering-load-harness.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';

const nodeIndex = Number(process.env.SOAK_NODE_INDEX);
const nodeCount = Number(process.env.SOAK_NODE_COUNT);
const taskCount = Number(process.env.SOAK_TASK_COUNT);
const baseMs = Number(process.env.SOAK_BASE_MS);
const intervalMs = 15 * 60 * 1000;

if (
  !Number.isSafeInteger(nodeIndex)
  || nodeIndex < 1
  || !Number.isSafeInteger(nodeCount)
  || nodeCount < 2
  || !Number.isSafeInteger(taskCount)
  || taskCount < 10
  || !Number.isSafeInteger(baseMs)
  || baseMs < 1
) {
  throw new Error('multi-node soak worker environment invalid');
}

const pool = getPool();
const catalog = buildSyntheticScheduleCatalog({ taskCount });
const taskIds = catalog.tasks.map((task) => task.taskId);
const runtime = new SchedulingPlatformRuntimeService({ pool });
const ownerPrefix = `soak-node-${nodeIndex}-${process.pid}`;

async function runCycle({ cycleIndex }) {
  const claimAtMs = baseMs + cycleIndex * intervalMs;
  const claimed = [];
  const claimLatencies = [];
  for (;;) {
    const started = performance.now();
    const item = await runtime.claimNextDueTask({
      catalog,
      owner: `${ownerPrefix}-cycle-${cycleIndex}`,
      executorTaskIds: taskIds,
      at: new Date(claimAtMs),
    });
    if (!item) break;
    claimed.push(item);
    claimLatencies.push(performance.now() - started);
  }

  const finishLatencies = [];
  for (const [index, item] of claimed.entries()) {
    const started = performance.now();
    await runtime.finishLease({
      taskId: item.task.taskId,
      leaseToken: item.run.leaseToken,
      runId: item.run.runId,
      status: 'succeeded',
      at: new Date(claimAtMs + 60_000 + index),
      catalog,
    });
    finishLatencies.push(performance.now() - started);
  }
  return {
    type: 'cycle_result',
    cycleIndex,
    nodeIndex,
    claimedTaskIds: claimed.map((item) => item.task.taskId),
    claimLatencies,
    finishLatencies,
    rssBytes: process.memoryUsage().rss,
  };
}

process.on('message', async (message) => {
  if (message?.type === 'shutdown') {
    try {
      await closePool();
      process.send?.({ type: 'shutdown_complete', nodeIndex });
      process.disconnect?.();
    } finally {
      process.exit(0);
    }
    return;
  }
  if (message?.type !== 'cycle') return;
  try {
    process.send?.(await runCycle(message));
  } catch (error) {
    process.send?.({
      type: 'cycle_error',
      cycleIndex: message.cycleIndex,
      nodeIndex,
      code: String(error?.code || 'SOAK_CYCLE_FAILED').slice(0, 80),
      message: String(error?.message || error).slice(0, 240),
    });
  }
});

process.send?.({ type: 'ready', nodeIndex });
