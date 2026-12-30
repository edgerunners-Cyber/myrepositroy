#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ROTATED_LOG_RETENTION_DAYS,
  DEFAULT_TEMPORARY_RETENTION_HOURS,
  retainRuntimeHistory,
} from '../lib/runtime-retention.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const knownPrefixes = [
  '--runtime-root=',
  '--now=',
  '--rotated-log-retention-days=',
  '--temporary-retention-hours=',
  '--output=',
];
const knownFlags = new Set(['--apply', '--confirm-cleanup', '--help', '-h']);

function optionValue(argv, name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length)
    ?? fallback;
}

async function writeReport(report, output, root) {
  const normalized = String(output ?? '').replaceAll('\\', '/');
  if (
    path.isAbsolute(output)
    || !normalized.startsWith('reports/')
    || !normalized.endsWith('.json')
    || normalized.split('/').includes('..')
  ) {
    throw new Error('Output must be a reports/*.json relative path');
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, normalized);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Output escaped project root');
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      temporary,
      `${JSON.stringify(report, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

const USAGE = [
  'Usage: npm run runtime:retain -- [options]',
  '',
  'Dry-run by default. Cleans only dated rotated logs and explicit .tmp files.',
  'Active undated logs, reports, evidence and symlinks are never deleted.',
  'Options:',
  '  --rotated-log-retention-days=<1-3650>',
  '  --temporary-retention-hours=<1-8760>',
  '  --runtime-root=<directory> --now=<ISO timestamp>',
  '  --apply --confirm-cleanup',
  '  --output=reports/runtime-retention-cleanup-v1.json',
  '',
].join('\n');

export async function main(
  argv = process.argv.slice(2),
  {
    root = projectRoot,
    output = process.stdout,
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  const unknown = argv.filter((argument) => (
    !knownFlags.has(argument)
    && !knownPrefixes.some((prefix) => argument.startsWith(prefix))
  ));
  if (unknown.length > 0) {
    throw new Error(`Unknown arguments: ${unknown.join(', ')}`);
  }
  const report = await retainRuntimeHistory({
    runtimeRoot: optionValue(
      argv,
      'runtime-root',
      path.join(root, '.runtime'),
    ),
    now: optionValue(argv, 'now', new Date().toISOString()),
    rotatedLogRetentionDays: Number(optionValue(
      argv,
      'rotated-log-retention-days',
      String(DEFAULT_ROTATED_LOG_RETENTION_DAYS),
    )),
    temporaryRetentionHours: Number(optionValue(
      argv,
      'temporary-retention-hours',
      String(DEFAULT_TEMPORARY_RETENTION_HOURS),
    )),
    apply: argv.includes('--apply'),
    confirmCleanup: argv.includes('--confirm-cleanup'),
  });
  const reportPath = await writeReport(
    report,
    optionValue(
      argv,
      'output',
      'reports/runtime-retention-cleanup-v1.json',
    ),
    root,
  );
  output.write(`${JSON.stringify({
    ...report,
    report_path: path.relative(root, reportPath).replaceAll('\\', '/'),
  })}\n`);
  return report.ok ? 0 : 1;
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        error: String(error?.message ?? error).slice(0, 300),
      })}\n`);
      process.exitCode = 1;
    });
}
