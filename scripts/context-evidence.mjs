import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EVIDENCE_HOT_PATH,
  queryProjectEvidence,
  writeEvidenceHotSummary,
} from '../lib/context-evidence.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const VALUE_FLAGS = new Set([
  'id',
  'source',
  'kind',
  'status',
  'hash',
  'from',
  'to',
  'since',
  'until',
  'limit',
  'max-bytes',
]);
const BOOLEAN_FLAGS = new Set([
  'detail',
  'content',
  'build-hot',
  'help',
]);

function parseArguments(argv) {
  const options = {};
  for (const argument of argv) {
    if (argument === '-h') {
      options.help = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      throw new Error(`unexpected argument: ${argument}`);
    }
    const equalsIndex = argument.indexOf('=');
    const name =
      equalsIndex === -1
        ? argument.slice(2)
        : argument.slice(2, equalsIndex);
    if (BOOLEAN_FLAGS.has(name)) {
      if (equalsIndex !== -1) {
        throw new Error(`--${name} does not take a value`);
      }
      options[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`unknown option: --${name}`);
    }
    if (equalsIndex === -1 || equalsIndex === argument.length - 1) {
      throw new Error(`--${name} requires a value`);
    }
    options[name] = argument.slice(equalsIndex + 1);
  }
  return options;
}

function helpText() {
  return [
    'Usage: node scripts/context-evidence.mjs [options]',
    '',
    'Summary query (default):',
    '  --id=<evidence-id>',
    '  --source=<kind-or-path-text>',
    '  --kind=<evidence-kind>',
    '  --status=<status>',
    '  --hash=<4-64-char-sha256-prefix>',
    '  --from=<YYYY-MM-DD-or-ISO-time>',
    '  --to=<YYYY-MM-DD-or-ISO-time>',
    '  --since / --until (aliases for from / to)',
    '  --limit=<1-100>',
    '  --detail',
    '  --content      read one matched evidence file (requires --id)',
    '  --max-bytes=<1-5242880>',
    '',
    'Maintenance:',
    `  --build-hot    rebuild ${EVIDENCE_HOT_PATH} from the full index`,
  ].join('\n');
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(helpText());
  } else if (options['build-hot']) {
    const written = writeEvidenceHotSummary(projectRoot);
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'build_hot',
          path: EVIDENCE_HOT_PATH,
          bytes: written.bytes,
          counts: written.summary.counts,
        },
        null,
        2,
      ),
    );
  } else {
    const result = queryProjectEvidence(projectRoot, {
      id: options.id,
      source: options.source,
      kind: options.kind,
      status: options.status,
      hash: options.hash,
      from: options.from,
      to: options.to,
      since: options.since,
      until: options.until,
      limit: options.limit,
      detail: options.detail,
      content: options.content,
      maxBytes: options['max-bytes'],
    });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
