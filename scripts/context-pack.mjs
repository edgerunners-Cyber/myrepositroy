import fs from 'node:fs';
import path from 'node:path';
import {
  auditContext,
  buildContextPack,
  getActiveTaskIds,
} from '../lib/context-system.mjs';

const projectRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);
const taskArgument = process.argv.find((argument) =>
  argument.startsWith('--task='),
);
let taskId = taskArgument ? taskArgument.slice('--task='.length) : null;
const writeOutput = process.argv.includes('--write');

try {
  if (!taskId) {
    const activeTaskIds = getActiveTaskIds(projectRoot);
    if (activeTaskIds.length !== 1) {
      throw new Error(
        `provide --task=<id>; active tasks: ${activeTaskIds.join(', ') || 'none'}`,
      );
    }
    [taskId] = activeTaskIds;
  }
  const audit = auditContext(projectRoot, taskId);
  if (!audit.ok) {
    throw new Error(
      `context audit failed: ${audit.errors.join('; ')}`,
    );
  }
  const pack = buildContextPack({
    projectRoot,
    taskId,
    evidenceStatuses: audit.evidence.statuses,
  });
  if (pack.missingReferences.length > 0) {
    throw new Error(
      `missing references: ${pack.missingReferences.join(', ')}`,
    );
  }
  if (writeOutput) {
    const outputDirectory = path.resolve(
      'D:\\codex\\app-data\\tiktok-shop-platform\\context-packs',
    );
    fs.mkdirSync(outputDirectory, { recursive: true });
    const timestamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
    const outputPath = path.join(
      outputDirectory,
      `${taskId}-${timestamp}.md`,
    );
    fs.writeFileSync(outputPath, pack.content, 'utf8');
    console.log(outputPath);
  } else {
    process.stdout.write(pack.content);
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
