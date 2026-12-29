import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  writeContextCheckpoint,
} from '../lib/context-system.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function usage() {
  return 'Usage: npm run context:checkpoint -- --file=<draft.json>';
}

function parseDraftPath(args) {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument.startsWith('--file=')) {
      return argument.slice('--file='.length);
    }
    if (argument === '--file' && args[index + 1]) {
      return args[index + 1];
    }
  }
  return null;
}

const draftPath = parseDraftPath(process.argv.slice(2));
if (!draftPath) {
  process.stderr.write(`${usage()}\n`);
  process.exitCode = 1;
} else {
  try {
    const resolvedDraftPath = path.isAbsolute(draftPath)
      ? draftPath
      : path.resolve(projectRoot, draftPath);
    let draft;
    try {
      draft = JSON.parse(fs.readFileSync(resolvedDraftPath, 'utf8'));
    } catch (error) {
      throw new Error(`unable to read checkpoint draft: ${error.message}`);
    }
    const result = writeContextCheckpoint(projectRoot, draft);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        path: result.path,
        bytes: result.bytes,
        latest_commit: result.checkpoint.latest_commit,
        updated_at: result.checkpoint.updated_at,
      })}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `context checkpoint failed: ${String(error.message ?? error)}\n`,
    );
    process.exitCode = 1;
  }
}
