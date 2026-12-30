import { buildSyntheticScheduleCatalog } from '../lib/engineering-load-harness.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';

function optionValue(argv, name) {
  const prefix = `--${name}=`;
  const value = argv.find((argument) => argument.startsWith(prefix));
  if (value === undefined) throw new Error(`missing option: --${name}`);
  return value.slice(prefix.length);
}

const argv = process.argv.slice(2);
const owner = optionValue(argv, 'owner');
const totalTasks = Number(optionValue(argv, 'total-tasks'));
const taskStart = Number(optionValue(argv, 'task-start'));
const taskCount = Number(optionValue(argv, 'task-count'));
const claimAtMs = Number(optionValue(argv, 'claim-at-ms'));
const holdMs = Number(optionValue(argv, 'hold-ms'));

if (
  !owner
  || !Number.isSafeInteger(totalTasks)
  || totalTasks < 1
  || !Number.isSafeInteger(taskStart)
  || taskStart < 1
  || !Number.isSafeInteger(taskCount)
  || taskCount < 1
  || !Number.isSafeInteger(claimAtMs)
  || claimAtMs < 1
  || !Number.isSafeInteger(holdMs)
  || holdMs < 0
) {
  throw new Error('invalid engineering node worker options');
}

const pool = getPool();
let poolErrorCode = null;
pool.on('error', (error) => {
  poolErrorCode = String(error?.code || 'POOL_CONNECTION_ERROR').slice(0, 80);
});
const catalog = buildSyntheticScheduleCatalog({ taskCount: totalTasks });
const taskIds = catalog.tasks
  .map((task) => task.taskId)
  .slice(taskStart - 1, taskStart - 1 + taskCount);
if (taskIds.length !== taskCount) {
  throw new Error('engineering node worker task range invalid');
}
const runtime = new SchedulingPlatformRuntimeService({ pool });
const claimAt = new Date(claimAtMs);
let claimed = 0;
let finished = 0;

try {
  for (;;) {
    const item = await runtime.claimNextDueTask({
      catalog,
      owner,
      executorTaskIds: taskIds,
      at: claimAt,
    });
    if (!item) break;
    claimed += 1;
    try {
      await pool.query('SELECT pg_sleep($1)', [holdMs / 1000]);
    } catch (error) {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        event: 'database_connection_lost',
        errorCode: String(
          error?.code || poolErrorCode || 'DATABASE_CONNECTION_LOST',
        ).slice(0, 80),
      })}\n`);
      process.exitCode = 4;
      break;
    }
    try {
      const result = await runtime.finishLease({
        taskId: item.task.taskId,
        leaseToken: item.run.leaseToken,
        runId: item.run.runId,
        status: 'succeeded',
        at: new Date(claimAtMs + 60_000 + finished),
        catalog,
      });
      if (result.runtimeState !== 'scheduled') {
        throw new Error('completed task did not return to scheduled state');
      }
      finished += 1;
    } catch (error) {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        event: 'finish_lease_failed',
        errorCode: String(error?.code || 'FINISH_LEASE_FAILED').slice(0, 80),
      })}\n`);
      process.exitCode = 4;
      break;
    }
  }
  process.stdout.write(`${JSON.stringify({
    ok: process.exitCode !== 4,
    owner,
    claimed,
    finished,
  })}\n`);
} finally {
  await closePool();
}
