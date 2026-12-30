#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  WORKFLOW_CATALOG,
  workflowCatalogSummary,
} from '../tool-factory/workflow-catalog.mjs';
import { ToolWorkflowOnboardingService } from '../tool-factory/workflow-onboarding-service.mjs';
import { closePool, getPool } from '../lib/postgres.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const commands = new Set(['catalog', 'publish', 'status', 'verify']);

const USAGE = [
  'Usage: npm run tool-workflows -- <catalog|publish|status|verify>',
  '',
  'catalog  Show built-in workflow atom inventory without database access.',
  'publish  Register immutable manifests and atom tools as proposed only.',
  'status   Show source binding, proposed state and zero executable authority.',
  'verify   Verify onboarding migration, immutable guards and safe registry state.',
  '',
  'This command never promotes, enables or executes an external-write tool.',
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
    close = closePool,
  } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    output.write(USAGE);
    return 0;
  }
  if (argv.length !== 1 || !commands.has(argv[0])) {
    throw new Error('Usage: npm run tool-workflows -- <catalog|publish|status|verify>');
  }
  const command = argv[0];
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
