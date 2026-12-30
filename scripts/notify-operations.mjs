#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOperationsNotification,
  createWebhookSender,
  deriveOperationalSnapshot,
  resolveOperationsWebhook,
} from '../lib/operations-notification.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const knownPrefixes = ['--input=', '--secret-name='];
const knownFlags = new Set(['--send', '--help', '-h', '--json']);

function optionValues(argv, name) {
  const prefix = `--${name}=`;
  return argv
    .filter((value) => value.startsWith(prefix))
    .map((value) => value.slice(prefix.length));
}

function optionValue(argv, name, fallback = null) {
  return optionValues(argv, name).at(-1) ?? fallback;
}

async function readOperationalInput(input, root) {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, input);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Operations input escaped project root');
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 10 * 1024 * 1024) {
    throw new Error('Operations input must be a regular JSON file under 10 MiB');
  }
  const realTarget = await fs.realpath(target);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('Operations input escaped project root after resolution');
  }
  const document = JSON.parse(await fs.readFile(realTarget, 'utf8'));
  return deriveOperationalSnapshot(document, realTarget);
}

const USAGE = [
  'Usage: npm run ops:notify -- --input=<reports/file.json> [options]',
  '',
  'Dry-run by default. Builds a bounded, credential-free operational summary.',
  'Options:',
  '  --input=<file>          Repeatable project-relative JSON report.',
  '  --secret-name=<name>    DPAPI vault secret; default operations-webhook.',
  '  --send                  Deliver exactly once when a webhook is configured.',
  '  --json                  Emit the structured result.',
  '',
].join('\n');

export async function main(
  argv = process.argv.slice(2),
  {
    root = projectRoot,
    output = process.stdout,
    now = new Date(),
    sender = createWebhookSender(),
    secretProvider = resolveOperationsWebhook,
    environment = process.env,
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
  const inputs = optionValues(argv, 'input');
  if (inputs.length === 0) {
    throw new Error('At least one --input=<file> is required');
  }
  if (inputs.length > 20) {
    throw new Error('At most 20 operational inputs are supported');
  }
  const snapshots = [];
  for (const input of inputs) {
    snapshots.push(await readOperationalInput(input, root));
  }
  const notification = buildOperationsNotification(snapshots, { now });
  const requestedSend = argv.includes('--send');
  let delivery = {
    attempted: false,
    delivered: false,
    status: requestedSend ? 'not_attempted' : 'dry_run',
    http_status: null,
    automatic_retry: false,
  };
  let ok = true;
  if (requestedSend) {
    let secret;
    try {
      secret = secretProvider({
        environment,
        secretName: optionValue(argv, 'secret-name', 'operations-webhook'),
      });
    } catch {
      ok = false;
      delivery = {
        attempted: false,
        delivered: false,
        status: 'configuration_error',
        http_status: null,
        automatic_retry: false,
      };
    }
    if (ok && !secret.configured) {
      delivery = {
        attempted: false,
        delivered: false,
        status: 'noop_not_configured',
        http_status: null,
        automatic_retry: false,
      };
    } else if (ok) {
      try {
        const result = await sender(secret.webhook_url, notification);
        delivery = {
          attempted: true,
          delivered: result.delivered === true,
          status: 'delivered',
          http_status: result.http_status ?? null,
          automatic_retry: false,
        };
      } catch {
        ok = false;
        delivery = {
          attempted: true,
          delivered: false,
          status: 'delivery_failed',
          http_status: null,
          automatic_retry: false,
        };
      }
    }
  }
  const result = {
    schema_version: 1,
    ok,
    mode: requestedSend ? 'send' : 'dry_run',
    severity: notification.severity,
    text: notification.text,
    delivery,
  };
  output.write(`${JSON.stringify(result)}\n`);
  return ok ? 0 : 1;
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch(() => {
      process.stderr.write('Operations notification failed\n');
      process.exitCode = 1;
    });
}
