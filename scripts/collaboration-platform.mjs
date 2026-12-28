import { CollaborationPlatformService } from '../collaboration-platform/service.mjs';
import { CollaborationPlatformWorker } from '../collaboration-platform/worker.mjs';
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
  if (!value) {
    process.stderr.write(`Missing argument: --${name}\n`);
    process.exit(2);
  }
  return value;
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const pool = getPool();
const service = new CollaborationPlatformService({ pool });
try {
  if (command === 'status') {
    allowedArguments(['status', 'category', 'shop-id', 'limit']);
    output({
      ok: true,
      snapshot: await service.snapshot(),
      todos: await service.listTodos({
        status: argumentsMap.get('status') ?? null,
        category: argumentsMap.get('category') ?? null,
        shopId: argumentsMap.get('shop-id') ?? null,
        limit: Number(argumentsMap.get('limit') ?? 50),
      }),
      routeIntents: await service.listRouteIntents({
        limit: Number(argumentsMap.get('limit') ?? 50),
      }),
    });
  } else if (command === 'verify') {
    allowedArguments([]);
    const result = await service.verify();
    output({
      ok: result.ok,
      verification: result,
    });
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'run') {
    allowedArguments([]);
    output({
      ok: true,
      result: await new CollaborationPlatformWorker({ service }).runOnce(),
    });
  } else if (command === 'route') {
    allowedArguments(['todo-id', 'route-code', 'evidence', 'actor-role']);
    const evidence = argumentsMap.has('evidence')
      ? argumentsMap.get('evidence').split(',').filter(Boolean)
      : [];
    output({
      ok: true,
      result: await service.routeTodo({
        todoId: requiredArgument('todo-id'),
        routeCode: requiredArgument('route-code'),
        evidenceSha256s: evidence,
        actorRole: argumentsMap.get('actor-role') ?? 'human_operator',
      }),
    });
  } else if (command === 'transition') {
    allowedArguments([
      'todo-id',
      'status',
      'reason-code',
      'actor-role',
    ]);
    output({
      ok: true,
      result: await service.transitionTodo({
        todoId: requiredArgument('todo-id'),
        status: requiredArgument('status'),
        reasonCode: argumentsMap.get('reason-code') ?? null,
        actorRole: argumentsMap.get('actor-role') ?? 'human_operator',
      }),
    });
  } else {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.exitCode = 2;
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `${error?.code && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error?.message ?? 'Collaboration platform command failed'}\n`,
  );
} finally {
  await closePool();
}
