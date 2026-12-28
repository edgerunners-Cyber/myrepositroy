import { SchedulingPlatformService } from '../scheduling-platform/service.mjs';
import { SchedulingPlatformWorker } from '../scheduling-platform/worker.mjs';
import { SchedulingPlatformRuntimeService } from '../scheduling-platform/runtime-service.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const [command = 'status', ...rawArguments] = process.argv.slice(2);
const argumentsMap = new Map();
for (const argument of rawArguments) {
  if (!argument.startsWith('--') || !argument.includes('=')) {
    process.stderr.write(`Unknown argument: ${argument}\n`);
    process.exit(2);
  }
  const separator = argument.indexOf('=');
  argumentsMap.set(
    argument.slice(2, separator),
    argument.slice(separator + 1),
  );
}

function allowedArguments(names) {
  const unknown = [...argumentsMap.keys()].filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    process.stderr.write(`Unknown argument: --${unknown[0]}\n`);
    process.exit(2);
  }
}

function requiredArgument(name) {
  const value = argumentsMap.get(name);
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Scheduler requeue --${name} required`);
  }
  return value;
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const pool = getPool();
const service = new SchedulingPlatformService({ pool });
const runtimeService = new SchedulingPlatformRuntimeService({ pool });
try {
  if (command === 'status') {
    allowedArguments(['task-id', 'limit']);
    output({
      ok: true,
      snapshot: await service.snapshot(),
      runtime: await runtimeService.runtimeSnapshot(),
      schedules: await runtimeService.listSchedules({
        taskId: argumentsMap.get('task-id') ?? null,
        limit: Number(argumentsMap.get('limit') ?? 100),
      }),
      runs: await service.listRuns({
        taskId: argumentsMap.get('task-id') ?? null,
        limit: Number(argumentsMap.get('limit') ?? 50),
      }),
    });
  } else if (command === 'verify') {
    allowedArguments([]);
    const result = await service.verify();
    output({
      ok: result.ok,
      verification: result,
      runs: await service.listRuns({ limit: 10 }),
    });
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'run') {
    allowedArguments([]);
    output({
      ok: true,
      result: await new SchedulingPlatformWorker({ service }).runOnce(),
    });
  } else if (command === 'requeue') {
    allowedArguments(['task-id', 'actor', 'reason']);
    output({
      ok: true,
      result: await runtimeService.requeueTask({
        taskId: requiredArgument('task-id'),
        actorRef: requiredArgument('actor'),
        reasonCode: requiredArgument('reason'),
      }),
    });
  } else {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.exitCode = 2;
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `${error?.code && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error?.message ?? 'Scheduling platform command failed'}\n`,
  );
} finally {
  await closePool();
}
