import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IntelligenceService } from '../intelligence-platform/service.mjs';
import { IntelligenceWorker } from '../intelligence-platform/worker.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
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

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const pool = getPool();
const service = new IntelligenceService({ pool });
try {
  if (command === 'status') {
    allowedArguments(['proposal-status', 'limit']);
    const status = argumentsMap.get('proposal-status') ?? 'open';
    const limit = Number(argumentsMap.get('limit') ?? 50);
    output({
      ok: true,
      snapshot: await service.snapshot(),
      proposals: await service.listProposals({ status, limit }),
    });
  } else if (command === 'run') {
    allowedArguments([]);
    const worker = new IntelligenceWorker({ service, projectRoot });
    output({ ok: true, result: await worker.runOnce() });
  } else if (command === 'decide') {
    allowedArguments(['proposal-id', 'decision', 'reason']);
    output({
      ok: true,
      proposal: await service.decideKnowledgeReview({
        proposalId: argumentsMap.get('proposal-id'),
        decision: argumentsMap.get('decision'),
        reason: argumentsMap.get('reason') ?? null,
      }),
    });
  } else {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.exitCode = 2;
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(
    `${error?.code && /^[A-Z0-9_.:-]+$/.test(error.code) ? `${error.code}: ` : ''}${error?.message ?? 'Intelligence platform command failed'}\n`,
  );
} finally {
  await closePool();
}
