#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { rotateMiaoshouMcpKey } from '../lib/wms/miaoshou-key-rotation.mjs';

const USAGE = [
  'Usage: npm run wms:miaoshou:rotate-key',
  '',
  'Rotate the locally protected Miaoshou MCP key.',
  'Enter the new key only at the hidden terminal prompt.',
  'After rotation, run wms:miaoshou:probe and wms:miaoshou:verify.',
  '',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv.length > 0) {
    process.stderr.write(`Unexpected arguments.\n\n${USAGE}`);
    return 2;
  }

  const result = await rotateMiaoshouMcpKey();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

const invokedPath = process.argv[1]
  ? pathToFileURL(process.argv[1]).href
  : null;

if (invokedPath === import.meta.url) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error?.message ?? 'Unknown rotation error';
      process.stderr.write(`Miaoshou MCP key rotation failed: ${message}\n`);
      process.exitCode = 1;
    });
}
