import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  WORKFLOW_CATALOG,
  validateWorkflowManifest,
  workflowCatalogSummary,
  workflowManifestSha256,
} from '../tool-factory/workflow-catalog.mjs';
import { ToolWorkflowOnboardingService } from '../tool-factory/workflow-onboarding-service.mjs';
import { main as toolWorkflowsMain } from '../scripts/tool-workflows.mjs';

const FIXED_TIME = '2026-12-30T08:00:00.000Z';

function manifestFor(workflowCode) {
  const workflow = structuredClone(
    WORKFLOW_CATALOG.workflows.find(
      (candidate) => candidate.workflow_code === workflowCode,
    ),
  );
  delete workflow.manifest_sha256;
  return workflow;
}

function fakePool() {
  const manifests = [];
  const registry = new Map();
  const tools = [];
  const audits = [];

  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
      return { rows: [] };
    }
    if (
      text.startsWith('SELECT manifest_id, manifest_sha256')
      && text.includes('FROM tool_factory.workflow_manifest')
    ) {
      return {
        rows: manifests
          .filter((item) => (
            item.workflow_code === parameters[0]
            && item.manifest_version === parameters[1]
          ))
          .map((item) => ({
            manifest_id: item.manifest_id,
            manifest_sha256: item.manifest_sha256,
          })),
      };
    }
    if (text.startsWith('INSERT INTO tool_factory.workflow_manifest')) {
      manifests.push({
        manifest_id: parameters[0],
        workflow_code: parameters[1],
        manifest_version: parameters[2],
        manifest_sha256: parameters[3],
        source_binding_status: parameters[4],
        source_project_ref: parameters[5],
        orchestration_owner: parameters[6],
        manifest: JSON.parse(parameters[7]),
        atom_count: parameters[8],
        external_write_atoms: parameters[9],
        registered_at: parameters[10],
      });
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO tool_factory.audit_event')) {
      audits.push({
        entity_type: parameters[0],
        entity_id: parameters[1],
        event_code: parameters[2],
        actor_role: 'tool_workflow_inspector',
        metadata: JSON.parse(parameters[3]),
      });
      return { rows: [] };
    }
    if (
      text.startsWith('SELECT domain, capability_class, requires_approval')
      && text.includes('FROM tool_factory.tool_registry')
    ) {
      const row = registry.get(parameters[0]);
      return { rows: row ? [row] : [] };
    }
    if (text.startsWith('INSERT INTO tool_factory.tool_registry')) {
      registry.set(parameters[0], {
        tool_name: parameters[0],
        domain: parameters[1],
        capability_class: parameters[2],
        requires_approval: parameters[3],
        enabled: false,
        maximum_attempts: parameters[4],
        registration_status: 'proposed',
        registration_updated_at: parameters[5],
      });
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO tool_factory.workflow_tool')) {
      tools.push({
        workflow_code: parameters[0],
        manifest_version: parameters[1],
        capability_order: parameters[2],
        tool_name: parameters[3],
        capability_class: parameters[4],
        factory_registration: parameters[5],
        official_document_id: parameters[6],
        official_method: parameters[7],
        official_path_template: parameters[8],
        contract_status: parameters[9],
        handler_status: parameters[10],
        requires_approval: parameters[11],
        maximum_attempts: parameters[12],
        sensitive_outputs: JSON.parse(parameters[13]),
        external_writes: 0,
        registered_at: parameters[14],
      });
      return { rows: [] };
    }
    if (
      text.startsWith('SELECT DISTINCT ON (workflow_code)')
      && text.includes('FROM tool_factory.workflow_manifest m')
    ) {
      const latest = [...manifests]
        .sort((left, right) => (
          left.workflow_code.localeCompare(right.workflow_code)
          || right.manifest_version.localeCompare(left.manifest_version)
        ))
        .filter((manifest, index, all) => (
          index === 0
          || all[index - 1].workflow_code !== manifest.workflow_code
        ));
      return {
        rows: latest.map((manifest) => {
          const atoms = tools.filter((tool) => (
            tool.workflow_code === manifest.workflow_code
            && tool.manifest_version === manifest.manifest_version
          ));
          return {
            workflow_code: manifest.workflow_code,
            manifest_version: manifest.manifest_version,
            manifest_sha256: manifest.manifest_sha256,
            source_binding_status: manifest.source_binding_status,
            source_project_ref: manifest.source_project_ref,
            atom_count: atoms.length,
            proposed_atoms: atoms.filter(
              (atom) => atom.factory_registration === 'proposed',
            ).length,
            blocked_atoms: atoms.filter(
              (atom) => atom.factory_registration === 'blocked',
            ).length,
            unbound_handlers: atoms.filter(
              (atom) => atom.handler_status === 'not_bound',
            ).length,
            executable_atoms: atoms.filter(
              (atom) => (
                registry.get(atom.tool_name)?.registration_status === 'ready'
              ),
            ).length,
          };
        }),
      };
    }
    if (text.includes('AS migration_present')) {
      const unsafeReady = tools.filter((tool) => {
        const registration = registry.get(tool.tool_name)?.registration_status;
        return registration === 'ready'
          && (
            tool.handler_status !== 'bound_verified'
            || tool.contract_status !== 'official_document_present'
          );
      }).length;
      return {
        rows: [{
          migration_present: true,
          guards_present: 3,
          unsafe_ready_atoms: unsafeReady,
          write_violations: 0,
        }],
      };
    }
    throw new Error(`Unexpected workflow onboarding query: ${text}`);
  }

  const client = {
    query,
    release() {},
  };
  return {
    pool: {
      connect: async () => client,
      query,
    },
    manifests,
    registry,
    tools,
    audits,
  };
}

function serviceFor(fake) {
  let next = 0;
  return new ToolWorkflowOnboardingService({
    pool: fake.pool,
    clock: () => new Date(FIXED_TIME),
    id: () => {
      next += 1;
      return `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
    },
  });
}

test('workflow catalog classifies listing and TAP actions without execution authority', () => {
  const summary = workflowCatalogSummary(WORKFLOW_CATALOG);
  assert.deepEqual(summary, {
    catalog_version: '2026-12-31.2',
    catalog_sha256: WORKFLOW_CATALOG.catalog_sha256,
    workflow_count: 2,
    atom_count: 9,
    external_write_atoms: 9,
    proposed_atoms: 9,
    blocked_atoms: 0,
    bound_handlers: 9,
    executable_atoms: 0,
    external_writes_performed: 0,
  });
  const listing = WORKFLOW_CATALOG.workflows.find(
    (workflow) => workflow.workflow_code === 'auto_listing',
  );
  assert.deepEqual(
    listing.atoms.map((atom) => atom.tool_name),
    [
      'tiktok.product.image.upload',
      'tiktok.product.create',
      'tiktok.product.partial_edit',
      'tiktok.product.price.update',
      'tiktok.product.inventory.update',
      'tiktok.product.activate',
      'tiktok.product.deactivate',
      'tiktok.product.delete',
    ],
  );
  assert.ok(listing.atoms.every((atom) => (
    atom.requires_approval === true
    && atom.maximum_attempts === 1
    && atom.handler_ref !== null
  )));
  assert.deepEqual(
    listing.atoms.map((atom) => atom.handler_status),
    [
      'bound_unverified',
      'bound_verified',
      'bound_verified',
      'bound_verified',
      'bound_verified',
      'bound_verified',
      'bound_verified',
      'bound_verified',
    ],
  );
  assert.deepEqual(listing.atoms[0].integration_blockers, [
    'official_readback_not_bound',
  ]);
  assert.ok(listing.atoms.slice(1).every((atom) => (
    atom.readback.status === 'verified'
    && atom.integration_blockers.length === 0
  )));
  assert.equal(listing.store_scope.execution_permission, 'approved');
  assert.equal(listing.store_scope.store_count, 26);
  assert.deepEqual(listing.store_scope.region_counts, {
    MY: 8,
    PH: 4,
    SG: 14,
  });
  assert.equal(listing.store_scope.source_profile_count, 3);
  assert.equal(listing.store_scope.runtime_profile_pending_count, 23);
  assert.ok(listing.store_scope.stores.every((store) => (
    store.execution_permission === 'approved'
  )));
  assert.equal(
    listing.non_factory_steps.find(
      (step) => step.step === 'table_file_inbound',
    ).required,
    true,
  );
  assert.equal(
    listing.non_factory_steps.find(
      (step) => step.step === 'optional_status_projection',
    ).required,
    false,
  );
  const tap = WORKFLOW_CATALOG.workflows.find(
    (workflow) => workflow.workflow_code === 'tap_link_export',
  );
  assert.deepEqual(tap.atoms[0].sensitive_outputs, ['product_promotion_link']);
  assert.equal(
    tap.atoms[0].official_path_template,
    '/affiliate_partner/202405/campaigns/{campaign_id}/products/{product_id}/promotion_link/generate',
  );
  assert.equal(tap.source_binding_status, 'bound_verified');
  assert.equal(tap.atoms[0].handler_status, 'bound_verified');
  assert.equal(tap.atoms[0].readback.status, 'official_write_response');
  assert.equal(tap.store_scope.decision_id, 'DEC-0022');
  assert.equal(tap.store_scope.store_count, 26);
  assert.equal(tap.store_scope.planning_permission, 'approved');
  assert.ok(tap.store_scope.stores.every((store) => (
    store.planning_profile_configured === false
    && store.execution_profile_configured === false
  )));
});

test('workflow validation rejects unsafe contracts and false source binding', () => {
  const unsafeAttempts = manifestFor('auto_listing');
  unsafeAttempts.atoms[0].maximum_attempts = 2;
  assert.match(
    validateWorkflowManifest(unsafeAttempts).join('; '),
    /external write requires approval and one attempt/u,
  );

  const falseBinding = manifestFor('tap_link_export');
  falseBinding.source_binding_status = 'not_bound';
  assert.match(
    validateWorkflowManifest(falseBinding).join('; '),
    /unbound workflow cannot claim handler binding/u,
  );

  const leakedText = manifestFor('tap_link_export');
  leakedText.display_name = 'Bearer https://secret.invalid token';
  assert.match(
    validateWorkflowManifest(leakedText).join('; '),
    /workflow invalid/u,
  );
});

test('migration makes workflow manifests immutable and keeps onboarding proposed', async () => {
  const sql = fs.readFileSync(
    path.resolve(
      'tool-factory',
      'migrations',
      '007_workflow_onboarding.sql',
    ),
    'utf8',
  );
  assert.match(sql, /workflow manifests are immutable/u);
  assert.match(sql, /workflow registrations are immutable/u);
  assert.match(
    sql,
    /workflow onboarding can only bind proposed tool registrations/u,
  );
  assert.match(sql, /executable_atoms integer NOT NULL DEFAULT 0 CHECK \(executable_atoms = 0\)/u);
  assert.match(sql, /external_writes integer NOT NULL DEFAULT 0 CHECK \(external_writes = 0\)/u);
});

test('register stores workflow atoms as proposed and is idempotent', async () => {
  const fake = fakePool();
  const service = serviceFor(fake);
  const manifest = manifestFor('auto_listing');
  const first = await service.registerManifest(manifest);
  assert.equal(first.duplicate, false);
  assert.equal(first.atomsRegistered, 8);
  assert.equal(first.executableAtoms, 0);
  assert.equal(first.externalWrites, 0);
  assert.equal(fake.tools.length, 8);
  assert.ok([...fake.registry.values()].every((row) => (
    row.registration_status === 'proposed' && row.enabled === false
  )));
  assert.equal(fake.audits.filter((event) => (
    event.event_code === 'workflow_atom_proposed'
  )).length, 8);

  const duplicate = await service.registerManifest(manifest);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.atomsRegistered, 0);
  assert.equal(fake.tools.length, 8);
});

test('same workflow version cannot change content and ready tools cannot be onboarded', async () => {
  const fake = fakePool();
  const service = serviceFor(fake);
  const manifest = manifestFor('tap_link_export');
  await service.registerManifest(manifest);

  const changed = structuredClone(manifest);
  changed.display_name = 'Changed without version';
  await assert.rejects(
    () => service.registerManifest(changed),
    /version content changed/u,
  );

  const otherFake = fakePool();
  otherFake.registry.set(
    'tiktok.affiliate_partner.campaign_product_link.generate',
    {
      tool_name: 'tiktok.affiliate_partner.campaign_product_link.generate',
      domain: 'tiktok',
      capability_class: 'external_write',
      requires_approval: true,
      enabled: true,
      maximum_attempts: 1,
      registration_status: 'ready',
    },
  );
  await assert.rejects(
    () => serviceFor(otherFake).registerManifest(manifest),
    /conflicts with existing registry/u,
  );
});

test('status and verification report zero executable onboarding authority', async () => {
  const fake = fakePool();
  const service = serviceFor(fake);
  await service.registerManifest(manifestFor('auto_listing'));
  await service.registerManifest(manifestFor('tap_link_export'));
  const status = await service.status();
  assert.equal(status.workflows.length, 2);
  assert.equal(
    status.workflows.reduce((sum, item) => sum + item.atomCount, 0),
    9,
  );
  assert.equal(
    status.workflows.reduce((sum, item) => sum + item.executableAtoms, 0),
    0,
  );
  const verified = await service.verify();
  assert.equal(verified.ok, true);
  assert.equal(verified.unsafeReadyAtoms, 0);
  assert.equal(verified.externalWrites, 0);
});

test('catalog command reports verified and unverified handlers without database', async () => {
  let sink = '';
  const exitCode = await toolWorkflowsMain(['catalog'], {
    output: {
      write(chunk) {
        sink += String(chunk);
      },
    },
    serviceFactory() {
      throw new Error('database service must not be created for catalog');
    },
    close: async () => {},
  });
  assert.equal(exitCode, 0);
  const result = JSON.parse(sink.trim());
  assert.equal(result.executableAtoms, 0);
  assert.equal(result.externalWrites, 0);
  const statuses = Object.fromEntries(
    result.workflows.flatMap((workflow) => (
      workflow.atoms.map((atom) => [atom.toolName, atom.handlerStatus])
    )),
  );
  assert.equal(statuses['tiktok.product.image.upload'], 'bound_unverified');
  assert.equal(
    statuses['tiktok.affiliate_partner.campaign_product_link.generate'],
    'bound_verified',
  );
  assert.equal(statuses['tiktok.product.delete'], 'bound_verified');
  assert.equal(
    Object.values(statuses).filter((status) => status === 'bound_verified')
      .length,
    8,
  );
});
