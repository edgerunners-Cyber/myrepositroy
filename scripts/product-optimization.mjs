#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildExternalProductStyleProfile,
  createDeterministicReferenceCandidates,
  normalizeExternalReferenceRows,
} from '../workflow-platform/external-product-references.mjs';
import {
  buildProductLinkOptimizationProposal,
  createProductOptimizationPublishPlan,
} from '../workflow-platform/product-link-optimization.mjs';

const MAXIMUM_INPUT_BYTES = 2 * 1024 * 1024;
const USAGE = [
  'Usage: npm run product-optimization -- <propose|publish-plan> [options]',
  '',
  'propose      --input=<json>',
  'publish-plan --proposal=<json> --product-id=<id> --store-code=<code>',
  '',
  'Local-only command: no network, no database request, no external product write.',
  '',
].join('\n');

function parseOptions(argv) {
  const options = new Map();
  for (const argument of argv) {
    const match = /^--([a-z][a-z0-9-]*)=(.+)$/u.exec(argument);
    if (!match || options.has(match[1])) {
      throw new Error('Product optimization option invalid');
    }
    options.set(match[1], match[2]);
  }
  return options;
}

function onlyOptions(options, allowed) {
  for (const key of options.keys()) {
    if (!Array.isArray(allowed) || !allowed.includes(key)) {
      throw new Error(`Product optimization option unsupported: ${key}`);
    }
  }
}

function required(options, key) {
  const value = options.get(key);
  if (!value) throw new Error(`Product optimization option required: ${key}`);
  return value;
}

function readJson(filePath, fsImpl = fs) {
  const resolved = path.resolve(filePath);
  const stat = fsImpl.statSync(resolved);
  if (!stat.isFile() || stat.size > MAXIMUM_INPUT_BYTES) {
    throw new Error('Product optimization JSON input invalid');
  }
  try {
    return JSON.parse(fsImpl.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('Product optimization JSON input invalid');
  }
}

export async function main(
  argv = process.argv.slice(2),
  {
    output = process.stdout,
    fsImpl = fs,
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  const [command, ...raw] = argv;
  if (!['propose', 'publish-plan'].includes(command)) {
    throw new Error(
      'Usage: npm run product-optimization -- <propose|publish-plan>',
    );
  }
  const options = parseOptions(raw);
  let result;
  if (command === 'propose') {
    onlyOptions(options, ['input']);
    const input = readJson(required(options, 'input'), fsImpl);
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || Object.keys(input).some((key) => ![
        'storeCode',
        'region',
        'product',
        'platform',
        'generated',
        'references',
        'referenceRows',
        'productTruth',
        'market',
        'categoryId',
      ].includes(key))
    ) {
      throw new Error('Product optimization proposal input invalid');
    }
    let referenceProfile = null;
    let generated = input.generated ?? null;
    const references = input.referenceRows !== undefined
      ? normalizeExternalReferenceRows(input.referenceRows)
      : input.references;
    if (input.references !== undefined && input.referenceRows !== undefined) {
      throw new Error('Product optimization reference input ambiguous');
    }
    if (references !== undefined) {
      referenceProfile = buildExternalProductStyleProfile({
        references,
        market: input.market ?? input.region,
        categoryId: input.categoryId ?? input.product?.categoryId,
      });
      if (!generated && input.productTruth) {
        generated = createDeterministicReferenceCandidates({
          productTruth: input.productTruth,
          referenceProfile,
        });
      }
    }
    result = {
      ok: true,
      command,
      proposal: buildProductLinkOptimizationProposal({
        storeCode: input.storeCode,
        region: input.region,
        product: input.product,
        platform: input.platform,
        generated,
        referenceProfile,
      }),
      externalWrites: 0,
    };
  } else {
    onlyOptions(options, ['proposal', 'product-id', 'store-code']);
    const proposal = readJson(required(options, 'proposal'), fsImpl);
    result = {
      ok: true,
      command,
      plan: createProductOptimizationPublishPlan({
        proposal,
        productId: required(options, 'product-id'),
        storeCode: required(options, 'store-code'),
      }),
      externalWrites: 0,
    };
  }
  output.write(`${JSON.stringify(result)}\n`);
  return 0;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        error_code: 'PRODUCT_OPTIMIZATION_COMMAND_FAILED',
        error: String(error?.message ?? error).slice(0, 300),
      })}\n`);
      process.exitCode = 1;
    });
}
