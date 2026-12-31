import assert from 'node:assert/strict';
import test from 'node:test';

import {
  WORKFLOW_CATALOG,
} from '../tool-factory/workflow-catalog.mjs';
import {
  WorkflowToolPromotionService,
} from '../tool-factory/workflow-tool-promotion.mjs';

function fakePool() {
  const registry = new Map();
  const audits = [];
  for (const workflow of WORKFLOW_CATALOG.workflows) {
    for (const atom of workflow.atoms) {
      registry.set(atom.tool_name, {
        tool_name: atom.tool_name,
        registration_status: 'proposed',
        enabled: false,
      });
    }
  }
  async function query(sql, parameters = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith(
      'SELECT DISTINCT ON (workflow_code) workflow_code, manifest_version, manifest_sha256 FROM tool_factory.workflow_manifest',
    )) {
      return {
        rows: WORKFLOW_CATALOG.workflows.map((workflow) => ({
          workflow_code: workflow.workflow_code,
          manifest_version: workflow.manifest_version,
          manifest_sha256: workflow.manifest_sha256,
        })),
      };
    }
    if (text.startsWith(
      'SELECT tool_name, registration_status, enabled FROM tool_factory.tool_registry WHERE tool_name = ANY',
    )) {
      return {
        rows: parameters[0].map((toolName) => ({
          ...registry.get(toolName),
        })),
      };
    }
    if (text.startsWith(
      'SELECT registration_status FROM tool_factory.tool_registry WHERE tool_name',
    )) {
      const row = registry.get(parameters[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text.startsWith(
      "UPDATE tool_factory.tool_registry SET registration_status = 'ready'",
    )) {
      const row = registry.get(parameters[0]);
      row.registration_status = 'ready';
      row.enabled = true;
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith(
      'INSERT INTO tool_factory.audit_event',
    )) {
      audits.push({
        entity_id: parameters[0],
        metadata: JSON.parse(parameters[1]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected promotion query: ${text}`);
  }
  const client = { query, release() {} };
  return {
    audits,
    registry,
    pool: {
      query,
      connect: async () => client,
    },
  };
}

test('promotion review requires explicit reviewed evidence before moving proposed tools to ready', async () => {
  const fake = fakePool();
  const service = new WorkflowToolPromotionService({
    pool: fake.pool,
    clock: () => new Date('2026-12-31T06:30:00.000Z'),
  });
  const review = await service.review();
  assert.equal(review.ok, true);
  assert.equal(review.tools.length, 9);
  assert.ok(review.tools.every((tool) => tool.eligible));

  await assert.rejects(
    service.promote({
      toolNames: null,
      reason: 'Reviewed adapters',
      reviewer: 'local-owner-27896',
      reviewed: false,
    }),
    /explicit review/u,
  );
  assert.ok([...fake.registry.values()].every(
    (row) => row.registration_status === 'proposed',
  ));

  const promoted = await service.promote({
    toolNames: null,
    reason: 'Reviewed official contracts, adapters, workers and tests.',
    reviewer: 'local-owner-27896',
    reviewed: true,
  });
  assert.equal(promoted.promotedCount, 9);
  assert.ok([...fake.registry.values()].every(
    (row) => row.registration_status === 'ready' && row.enabled === true,
  ));
  assert.equal(fake.audits.length, 9);
  assert.equal(
    fake.audits[0].metadata.reviewer,
    'local-owner-27896',
  );
  assert.match(fake.audits[0].metadata.reasonSha256, /^[0-9a-f]{64}$/u);
});

test('promotion blocks handlers that are not verified or still have blockers', async () => {
  const fake = fakePool();
  const catalog = structuredClone(WORKFLOW_CATALOG);
  catalog.workflows[0].atoms[0].handler_status = 'bound_unverified';
  catalog.workflows[0].atoms[0].integration_blockers = ['pending_review'];
  const service = new WorkflowToolPromotionService({
    pool: fake.pool,
    catalog,
  });
  const review = await service.review({
    toolNames: [catalog.workflows[0].atoms[0].tool_name],
  });
  assert.equal(review.ok, false);
  assert.deepEqual(review.tools[0].blockers.sort(), [
    'handler_not_verified',
    'integration_blockers_present',
  ]);
  await assert.rejects(
    service.promote({
      toolNames: [catalog.workflows[0].atoms[0].tool_name],
      reason: 'Must remain blocked',
      reviewer: 'local-owner-27896',
      reviewed: true,
    }),
    /promotion blocked/u,
  );
});
