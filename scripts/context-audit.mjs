import path from 'node:path';
import { auditContext } from '../lib/context-system.mjs';

const projectRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);
const taskArgument = process.argv.find((argument) =>
  argument.startsWith('--task='),
);
const taskId = taskArgument
  ? taskArgument.slice('--task='.length)
  : null;

try {
  const result = auditContext(projectRoot, taskId);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
