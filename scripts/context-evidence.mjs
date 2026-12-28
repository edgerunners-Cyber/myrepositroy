import path from 'node:path';

import {
  queryProjectEvidence,
  writeHotEvidenceIndex,
} from '../lib/evidence-catalog.mjs';

const projectRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

const VALUE_FLAGS = new Set([
  'id',
  'source',
  'kind',
  'status',
  'hash',
  'since',
  'until',
  'limit',
]);
const BOOLEAN_FLAGS = new Set(['detail', 'build-hot', 'help']);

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
    '  --hash=<sha256-prefix>',
    '  --since=<YYYY-MM-DD-or-ISO-time>',
    '  --until=<YYYY-MM-DD-or-ISO-time>',
    '  --limit=<1-200>',
    '  --detail',
    '',
    'Maintenance:',
    '  --build-hot    rebuild context/evidence-hot.json from the full index',
  ].join('\n');
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(helpText());
  } else if (options['build-hot']) {
    const hot = writeHotEvidenceIndex(projectRoot);
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'build_hot',
          path: 'context/evidence-hot.json',
          source_hash: hot.source_hash,
          counts: hot.counts,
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
      since: options.since,
      until: options.until,
      limit: options.limit,
      detail: options.detail,
    });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
}
