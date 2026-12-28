import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { closePool } from '../lib/postgres.mjs';
import {
  getDailyBriefData,
  getOpsStatus,
  renderDailyBrief,
  runMaintenance,
} from '../lib/ops-maintenance.mjs';
import { writeOpsConsole } from '../lib/ops-console.mjs';

const args = new Set(process.argv.slice(2));
const triggerArg = process.argv
  .slice(2)
  .find((argument) => argument.startsWith('--trigger='));
const triggerSource = triggerArg?.slice('--trigger='.length) || 'manual';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

try {
  if (args.has('--run')) {
    const summary = await runMaintenance({ triggerSource });
    const opsConsole = await writeOpsConsole();
    summary.opsConsole = opsConsole;
    printJson(summary);
  } else if (args.has('--status')) {
    printJson(await getOpsStatus());
  } else if (args.has('--brief') || args.has('--write-report')) {
    const data = await getDailyBriefData();
    const markdown = renderDailyBrief(data);
    if (args.has('--write-report')) {
      const outputPath = path.resolve(process.cwd(), 'reports/ops-daily-brief.md');
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, markdown, 'utf8');
      printJson({
        written: outputPath,
        generatedAt: data.generatedAt,
      });
    } else {
      process.stdout.write(markdown);
    }
  } else if (args.has('--console')) {
    printJson(await writeOpsConsole());
  } else {
    process.stderr.write(
      'Usage: node scripts/ops-maintenance.mjs ' +
      '[--run|--status|--brief|--write-report|--console] [--trigger=name]\n',
    );
    process.exitCode = 2;
  }
} finally {
  await closePool();
}
