import { closePool } from '../lib/postgres.mjs';
import { writeOpsConsole } from '../lib/ops-console.mjs';

try {
  const result = await writeOpsConsole();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  await closePool();
}
