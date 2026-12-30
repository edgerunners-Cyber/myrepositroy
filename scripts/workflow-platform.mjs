#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { closePool, getPool } from '../lib/postgres.mjs';
import { GlobalSkuIdentityRegistry } from '../workflow-platform/sku-registry.mjs';
import {
  OptimizationReviewService,
} from '../workflow-platform/optimization-review-service.mjs';
import { WorkflowRequestService } from '../workflow-platform/service.mjs';

const COMMANDS = new Set([
  'status',
  'create',
  'submit',
  'approve',
  'sku-status',
  'optimization-review-status',
]);
const MAXIMUM_INPUT_BYTES = 2 * 1024 * 1024;

const USAGE = [
  'Usage: npm run workflow-platform -- <status|create|submit|approve|sku-status|optimization-review-status> [options]',
  '',
  'status  [--state=<state>] [--limit=<1-1000>] [--request-id=<uuid>]',
  'create  --request-file=<json> --actor-id=<uuid> [--plan-file=<json>]',
  'submit  --request-id=<uuid> --actor-id=<uuid>',
  'approve --request-id=<uuid> --approver-id=<uuid>',
  'sku-status  Show global SKU identity counts and historical conflicts.',
  'optimization-review-status  Show published/pending/rejected/expired optimization reviews.',
  '',
  'This command never claims, executes, retries or writes to TikTok, TAP or Feishu.',
  '',
].join('\n');

function parseOptions(argv) {
  const options = new Map();
  for (const argument of argv) {
    const match = /^--([a-z][a-z0-9-]*)=(.+)$/u.exec(argument);
    if (!match) throw new Error('Workflow command option invalid');
    const [, name, value] = match;
    if (options.has(name)) {
      throw new Error(`Workflow command duplicate option: ${name}`);
    }
    options.set(name, value);
  }
  return options;
}

function onlyOptions(options, allowed) {
  for (const name of options.keys()) {
    if (!allowed.has(name)) {
      throw new Error(`Workflow command option unsupported: ${name}`);
    }
  }
}

function required(options, name) {
  const value = options.get(name);
  if (!value) throw new Error(`Workflow command option required: ${name}`);
  return value;
}

function readJson(filePath, fsImpl = fs) {
  const resolved = path.resolve(filePath);
  const stat = fsImpl.statSync(resolved);
  if (!stat.isFile() || stat.size > MAXIMUM_INPUT_BYTES) {
    throw new Error('Workflow JSON input invalid');
  }
  try {
    return JSON.parse(fsImpl.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('Workflow JSON input invalid');
  }
}

function safeRequestProjection(row) {
  return {
    requestId: row.request_id,
    workflowCode: row.workflow_code,
    nodeCode: row.node_code,
    riskKind: row.risk_kind,
    approvalPolicy: row.approval_policy,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    ruleVersion: row.rule_version,
    mappingVersion: row.mapping_version,
    planSha256: row.plan_sha256,
    state: row.state,
    requestedBy: row.requested_by,
    approvedBy: row.approved_by,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export async function main(
  argv = process.argv.slice(2),
  {
    output = process.stdout,
    serviceFactory = () => new WorkflowRequestService({
      pool: getPool(),
    }),
    skuRegistryFactory = () => new GlobalSkuIdentityRegistry({
      pool: getPool(),
    }),
    optimizationReviewFactory = () => new OptimizationReviewService({
      pool: getPool(),
    }),
    close = closePool,
    fsImpl = fs,
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  const [command, ...rawOptions] = argv;
  if (!COMMANDS.has(command)) {
    throw new Error(
      'Usage: npm run workflow-platform -- <status|create|submit|approve|sku-status|optimization-review-status>',
    );
  }
  const options = parseOptions(rawOptions);
  let service;
  try {
    if (command === 'sku-status') {
      onlyOptions(options, new Set());
      const status = await skuRegistryFactory().status();
      const result = {
        ok: true,
        command,
        ...status,
        externalWrites: 0,
      };
      output.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    if (command === 'optimization-review-status') {
      onlyOptions(options, new Set());
      const status = await optimizationReviewFactory().status();
      const result = {
        ok: true,
        command,
        ...status,
        externalWrites: 0,
      };
      output.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    service = serviceFactory();
    let result;
    if (command === 'status') {
      onlyOptions(options, new Set(['state', 'limit', 'request-id']));
      const requestId = options.get('request-id');
      if (requestId) {
        onlyOptions(options, new Set(['request-id']));
        const row = await service.getRequest(requestId);
        result = {
          ok: true,
          command,
          request: row ? safeRequestProjection(row) : null,
          externalWrites: 0,
        };
      } else {
        const state = options.get('state') ?? null;
        const limit = Number(options.get('limit') ?? 100);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
          throw new Error('Workflow status limit invalid');
        }
        const rows = await service.listRequests({ state, limit });
        result = {
          ok: true,
          command,
          requests: rows.map(safeRequestProjection),
          externalWrites: 0,
        };
      }
    } else if (command === 'create') {
      onlyOptions(options, new Set([
        'request-file',
        'plan-file',
        'actor-id',
      ]));
      const request = readJson(required(options, 'request-file'), fsImpl);
      const planFile = options.get('plan-file');
      const plan = planFile ? readJson(planFile, fsImpl) : null;
      result = {
        ok: true,
        command,
        ...(await service.createRequest({
          request,
          actorId: required(options, 'actor-id'),
          plan,
        })),
      };
    } else if (command === 'submit') {
      onlyOptions(options, new Set(['request-id', 'actor-id']));
      result = {
        ok: true,
        command,
        ...(await service.submitRequest({
          requestId: required(options, 'request-id'),
          actorId: required(options, 'actor-id'),
        })),
      };
    } else {
      onlyOptions(options, new Set(['request-id', 'approver-id']));
      result = {
        ok: true,
        command,
        ...(await service.approveAndQueue({
          requestId: required(options, 'request-id'),
          approverId: required(options, 'approver-id'),
        })),
      };
    }
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  } finally {
    await close();
  }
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
        error_code: 'WORKFLOW_PLATFORM_COMMAND_FAILED',
        error: String(error?.message ?? error).slice(0, 300),
      })}\n`);
      process.exitCode = 1;
    });
}
