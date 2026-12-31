#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  WORKFLOW_CATALOG,
  workflowCatalogSummary,
} from '../tool-factory/workflow-catalog.mjs';
import { ToolWorkflowOnboardingService } from '../tool-factory/workflow-onboarding-service.mjs';
import { WorkflowToolPromotionService } from '../tool-factory/workflow-tool-promotion.mjs';
import { runExternalWorkflow } from '../tool-factory/external-workflow-runtime.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';
import {
  authorizedStoreRuntimeProfiles,
} from '../workflow-platform/shop-authorization-registry.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const commands = new Set([
  'catalog',
  'publish',
  'status',
  'verify',
  'review',
  'promote',
  'plan-listing',
  'plan-tap',
]);

const USAGE = [
  'Usage: npm run tool-workflows -- <catalog|publish|status|verify|review|promote|plan-listing|plan-tap>',
  '',
  'catalog  Show built-in workflow atom inventory without database access.',
  'publish  Register immutable manifests and atom tools as proposed only.',
  'status   Show source binding, proposed state and zero executable authority.',
  'verify   Verify onboarding migration, immutable guards and safe registry state.',
  'review   Review latest registered evidence for proposed-to-ready promotion.',
  'promote  Explicitly promote reviewed tools; requires --reviewed, --reason and --reviewer.',
  'plan-listing  Normalize an Excel table and extract image artifacts without external writes.',
  '              Add --registry to load authorized store runtime profiles from PostgreSQL.',
  'plan-tap      Build per-product TAP plan candidates from a pid file without external writes.',
  '',
  'Only promote performs explicit registration changes; no command executes an external write.',
  '',
].join('\n');

export function catalogProjection() {
  return {
    ok: true,
    summary: workflowCatalogSummary(WORKFLOW_CATALOG),
    workflows: WORKFLOW_CATALOG.workflows.map((workflow) => ({
      workflowCode: workflow.workflow_code,
      displayName: workflow.display_name,
      manifestVersion: workflow.manifest_version,
      manifestSha256: workflow.manifest_sha256,
      sourceBindingStatus: workflow.source_binding_status,
      sourceProjectRef: workflow.source_project_ref,
      orchestrationOwner: workflow.orchestration_owner,
      ...(workflow.store_scope
        ? {
          storeScope: workflow.store_scope,
        }
        : {}),
      atoms: workflow.atoms.map((atom) => ({
        toolName: atom.tool_name,
        displayName: atom.display_name,
        capabilityClass: atom.capability_class,
        method: atom.official_method,
        pathTemplate: atom.official_path_template,
        contractStatus: atom.contract_status,
        handlerStatus: atom.handler_status,
        handlerRef: atom.handler_ref,
        registration: atom.factory_registration,
        dependsOn: atom.depends_on,
        maximumAttempts: atom.maximum_attempts,
        requiresApproval: atom.requires_approval,
        sensitiveOutputs: atom.sensitive_outputs,
        integrationBlockers: atom.integration_blockers,
      })),
      nonFactorySteps: workflow.non_factory_steps,
      forbiddenLegacyPatterns: workflow.forbidden_legacy_patterns,
    })),
    executableAtoms: 0,
    externalWrites: 0,
  };
}

export async function main(
  argv = process.argv.slice(2),
  {
    output = process.stdout,
    serviceFactory = () => new ToolWorkflowOnboardingService({
      pool: getPool(),
    }),
    promotionServiceFactory = () => new WorkflowToolPromotionService({
      pool: getPool(),
    }),
    externalRuntime = runExternalWorkflow,
    close = closePool,
    shopProfileProvider = async () => (
      authorizedStoreRuntimeProfiles(getPool())
    ),
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  if (argv.length < 1 || !commands.has(argv[0])) {
    throw new Error(
      'Usage: npm run tool-workflows -- <catalog|publish|status|verify|plan-listing|plan-tap>',
    );
  }
  const command = argv[0];
  const rest = argv.slice(1);
  const values = (name) => rest
    .filter((value) => value.startsWith(`--${name}=`))
    .map((value) => value.slice(name.length + 3));
  const value = (name, fallback = null) => values(name).at(-1) ?? fallback;
  const knownFlags = new Set(
    command === 'plan-listing'
      ? ['--no-merge', '--registry']
      : command === 'plan-tap'
        ? []
        : command === 'promote'
          ? ['--reviewed']
          : [],
  );
  const knownPrefixes = command === 'plan-listing'
    ? ['--input=', '--sheet=', '--shop-code=']
    : command === 'plan-tap'
      ? ['--input=', '--rate=', '--campaign-id=']
      : ['review', 'promote'].includes(command)
        ? ['--tools=', '--reason=', '--reviewer=']
        : [];
  if (command === 'plan-listing' || command === 'plan-tap') {
    const unknown = rest.filter((argument) => (
      !knownFlags.has(argument)
      && !knownPrefixes.some((prefix) => argument.startsWith(prefix))
    ));
    if (unknown.length > 0 || values('input').length !== 1) {
      throw new Error(`Invalid ${command} arguments`);
    }
    const sourceFile = value('input');
    const options = command === 'plan-listing'
      ? {
        sheet_name: value('sheet', ''),
        merge_same_product: !rest.includes('--no-merge'),
        ...(value('shop-code')
          ? { shop_code: value('shop-code') }
          : {}),
      }
      : {
        creator_commission_rate: Number(value('rate')),
        ...(value('campaign-id')
          ? { campaign_id: value('campaign-id') }
          : {}),
      };
    const useRegistry = command === 'plan-listing' && rest.includes('--registry');
    try {
      if (useRegistry) {
        options.runtime_profiles = await shopProfileProvider();
      }
      const result = await externalRuntime(
        command === 'plan-listing' ? 'listing.plan' : 'tap.plan',
        { sourceFile, options },
      );
      output.write(`${JSON.stringify(result)}\n`);
      return result.ok === true ? 0 : 1;
    } finally {
      if (useRegistry) await close();
    }
  }
  if (['review', 'promote'].includes(command)) {
    const allowed = new Set([
      ...(command === 'promote' ? ['--reviewed'] : []),
      '--tools=',
      ...(command === 'promote'
        ? ['--reason=', '--reviewer=']
        : []),
    ]);
    const unknown = rest.filter((argument) => (
      !allowed.has(argument)
      && ![...allowed].some(
        (prefix) => prefix.endsWith('=') && argument.startsWith(prefix),
      )
    ));
    if (unknown.length > 0) {
      throw new Error(`Invalid ${command} arguments`);
    }
    const configuredTools = value('tools', 'all');
    const toolNames = configuredTools === 'all'
      ? null
      : configuredTools.split(',').map((item) => item.trim());
    let promotionService;
    try {
      promotionService = promotionServiceFactory();
      const result = command === 'review'
        ? await promotionService.review({ toolNames })
        : await promotionService.promote({
          toolNames,
          reason: value('reason'),
          reviewer: value('reviewer'),
          reviewed: rest.includes('--reviewed'),
        });
      output.write(`${JSON.stringify(result)}\n`);
      return result.ok === true ? 0 : 1;
    } finally {
      await close();
    }
  }
  if (rest.length > 0) {
    throw new Error(`Unexpected arguments for ${command}`);
  }
  if (command === 'catalog') {
    output.write(`${JSON.stringify(catalogProjection())}\n`);
    return 0;
  }
  let service;
  try {
    service = serviceFactory();
    if (command === 'publish') {
      const results = [];
      for (const workflow of WORKFLOW_CATALOG.workflows) {
        results.push(await service.registerManifest(workflow));
      }
      const result = {
        ok: true,
        command,
        project_root: projectRoot,
        results,
        totalAtomsRegistered: results.reduce(
          (sum, item) => sum + item.atomsRegistered,
          0,
        ),
        executableAtoms: 0,
        externalWrites: 0,
      };
      output.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    const result = command === 'status'
      ? await service.status()
      : await service.verify();
    output.write(`${JSON.stringify(result)}\n`);
    return result.ok === true ? 0 : 1;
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
        error_code: 'TOOL_WORKFLOWS_COMMAND_FAILED',
        error: String(error?.message ?? error).slice(0, 300),
      })}\n`);
      process.exitCode = 1;
    });
}
