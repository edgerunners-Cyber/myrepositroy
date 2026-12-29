import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { loadProviderManifests } from '../lib/wms-provider-contract.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  loadWriteCapabilityCatalog,
  validateWriteCapabilityCatalog,
} from '../lib/wms/write-capability-catalog.mjs';
import {
  loadWriteCapabilityContracts,
  validateWriteCapabilityContracts,
} from '../lib/wms/controlled-write-contracts.mjs';
import {
  ControlledWriteWorkflow,
  buildControlledWritePlan,
} from '../lib/wms/controlled-write-workflow.mjs';

const providerRoot = path.join(projectRoot, 'config', 'wms', 'providers');
const manifest = loadProviderManifests(providerRoot)
  .map((item) => item.manifest)
  .find((item) => item.providerCode === 'miaoshou_erp');
const catalog = loadWriteCapabilityCatalog();
const contracts = loadWriteCapabilityContracts();
const sourceAccountId = '00000000-0000-4000-8000-000000000001';

function normalized(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

class MemoryPool {
  constructor() {
    this.plans = new Map();
    this.events = [];
  }

  async query(sql, params = []) {
    const statement = normalized(sql);
    if (statement === 'BEGIN' || statement === 'COMMIT' || statement === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (statement.includes('INSERT INTO wms.controlled_write_plan')) {
      const row = {
        plan_id: params[0],
        provider_code: params[1],
        source_account_id: params[2],
        capability_id: params[3],
        capability_contract_version: params[4],
        capability_contract_sha256: params[5],
        tool_name: params[6],
        target_ref: params[7],
        arguments: JSON.parse(params[8]),
        readback: JSON.parse(params[9]),
        plan_hash: params[10],
        status: 'proposed',
        requested_by: params[11],
        approved_by: null,
        approved_at: null,
        expires_at: null,
        execution_attempted_at: null,
        response_sha256: null,
        readback_response_sha256: null,
        outcome_code: null,
        created_at: params[12],
        updated_at: params[12],
      };
      this.plans.set(row.plan_id, row);
      return { rows: [], rowCount: 1 };
    }
    if (statement.includes('INSERT INTO wms.controlled_write_event')) {
      this.events.push({
        eventId: params[0],
        planId: params[1],
        type: params[2],
        actor: params[3],
        reason: params[4],
        details: JSON.parse(params[5]),
        createdAt: params[6],
      });
      return { rows: [], rowCount: 1 };
    }
    if (statement.startsWith('SELECT * FROM wms.controlled_write_plan')) {
      if (statement.includes("status = 'approved'")) {
        const now = params[0];
        const target = params.length > 1 && statement.includes('plan_id = $2')
          ? params[1]
          : null;
        const limit = target ? null : params[1];
        const rows = [...this.plans.values()]
          .filter((row) => (
            row.status === 'approved'
            && row.expires_at
            && new Date(row.expires_at).getTime() <= new Date(now).getTime()
            && (!target || row.plan_id === String(target))
          ))
          .slice(0, limit ?? 500)
          .map((row) => ({ ...row }));
        return { rows, rowCount: rows.length };
      }
      if (statement.includes("status = 'dispatching'")) {
        const cutoff = new Date(params[0]).getTime();
        const limit = params[1];
        const rows = [...this.plans.values()]
          .filter((row) => (
            row.status === 'dispatching'
            && row.execution_attempted_at
            && new Date(row.execution_attempted_at).getTime() <= cutoff
          ))
          .slice(0, limit)
          .map((row) => ({ ...row }));
        return { rows, rowCount: rows.length };
      }
      const row = this.plans.get(String(params[0]));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    const planId = String(params[0]);
    const row = this.plans.get(planId);
    if (!row) return { rows: [], rowCount: 0 };
    if (statement.includes("SET status = 'approved'")) {
      row.status = 'approved';
      row.approved_by = params[1];
      row.approved_at = params[2];
      row.expires_at = params[3];
      row.updated_at = params[2];
    } else if (statement.includes("SET status = 'dispatching'")) {
      row.status = 'dispatching';
      row.execution_attempted_at = params[1];
      row.updated_at = params[1];
    } else if (statement.includes("SET status = $2")) {
      row.status = params[1];
      row.response_sha256 = params[2];
      row.readback_response_sha256 = params[3];
      row.outcome_code = params[4];
      row.updated_at = params[5];
    } else if (
      statement.includes("SET status = 'outcome_unknown'")
      && statement.includes('outcome_code = $2')
    ) {
      row.status = 'outcome_unknown';
      row.outcome_code = params[1];
      row.updated_at = params[2];
    } else if (
      statement.includes("SET status = 'outcome_unknown'")
      && statement.includes("outcome_code = 'DISPATCH_OUTCOME_UNKNOWN'")
    ) {
      row.status = 'outcome_unknown';
      row.outcome_code = 'DISPATCH_OUTCOME_UNKNOWN';
      row.updated_at = params[1];
    } else if (statement.includes("SET status = 'expired'")) {
      row.status = 'expired';
      row.outcome_code = 'APPROVAL_WINDOW_EXPIRED';
      row.updated_at = params[1];
    } else if (statement.includes("SET status = 'succeeded'")) {
      row.status = 'succeeded';
      row.readback_response_sha256 = params[1];
      row.outcome_code = 'READBACK_RECOVERED';
      row.updated_at = params[2];
    } else if (statement.includes('SET outcome_code = $2')) {
      row.outcome_code = params[1];
      row.updated_at = params[2];
    }
    return { rows: [], rowCount: 1 };
  }

  async connect() {
    return {
      query: (sql, params) => this.query(sql, params),
      release: () => {},
    };
  }
}

function schemaValue(schema) {
  const resolved = schema.$ref
    ? contracts.$defs[schema.$ref.slice('#/$defs/'.length)]
    : schema;
  if (Array.isArray(resolved.enum)) return resolved.enum[0];
  if (resolved.type === 'object') {
    const value = {};
    for (const required of resolved.required ?? []) {
      value[required] = schemaValue(resolved.properties[required]);
    }
    if (
      Number.isSafeInteger(resolved.minProperties)
      && Object.keys(value).length < resolved.minProperties
      && resolved.additionalProperties
      && typeof resolved.additionalProperties === 'object'
    ) {
      value['fixture-0'] = schemaValue(resolved.additionalProperties);
    }
    return value;
  }
  if (resolved.type === 'array') {
    const count = Math.max(1, resolved.minItems ?? 0);
    return Array.from({ length: count }, () => schemaValue(resolved.items));
  }
  if (resolved.type === 'integer') {
    return Math.max(1, resolved.minimum ?? 0);
  }
  if (resolved.type === 'number') {
    return Math.max(0, resolved.minimum ?? 0);
  }
  if (resolved.type === 'boolean') return true;
  if (resolved.type === 'null') return null;
  return 'fixture-value';
}

function responseAtPointer(pointer, expected) {
  const parts = pointer.slice(1).split('/');
  const root = {};
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (index === parts.length - 1) {
      current[part] = expected;
      break;
    }
    const next = parts[index + 1];
    current[part] = /^\d+$/.test(next) ? [] : {};
    current = current[part];
  }
  return root;
}

class MockMcpClient {
  constructor({ expected, pointer }) {
    this.expected = expected;
    this.pointer = pointer;
    this.writeCalls = [];
    this.readCalls = [];
  }

  async callControlledWriteTool(toolName, params, approval) {
    this.writeCalls.push({ toolName, params, approval });
    const json = {
      result: 'success',
      code: 'success',
      data: { fixtureId: 1 },
    };
    return { json, text: JSON.stringify(json), toolName };
  }

  async callReadTool(toolName, params) {
    this.readCalls.push({ toolName, params });
    const json = {
      result: 'success',
      code: 'success',
      ...responseAtPointer(this.pointer, this.expected),
    };
    return { json, text: JSON.stringify(json), toolName };
  }
}

function fixtureFor(capabilityId) {
  const contract = contracts.capabilities[capabilityId];
  return {
    contract,
    arguments: schemaValue(contract.argumentSchema),
    readback: {
      toolName: contract.readback.toolName,
      params: schemaValue(contract.readback.paramsSchema),
      pointer: contract.readback.examplePointer,
      expected: contract.readback.exampleExpected,
    },
  };
}

function workflowWith(client, overrides = {}) {
  return new ControlledWriteWorkflow({
    pool: overrides.pool ?? new MemoryPool(),
    client,
    catalog: overrides.catalog ?? catalog,
    contracts: overrides.contracts ?? contracts,
    allowedReadTools: manifest.readOnlyTools,
    now: overrides.now ?? (() => new Date('2026-12-29T07:30:00.000Z')),
  });
}

test('reviewed write contracts cover all 20 catalog capabilities', () => {
  assert.deepEqual(validateWriteCapabilityCatalog(catalog, {
    readOnlyTools: manifest.readOnlyTools,
    prohibitedTools: manifest.prohibitedTools,
  }), []);
  assert.deepEqual(validateWriteCapabilityContracts(catalog, contracts, {
    allowedReadTools: manifest.readOnlyTools,
  }), []);
  assert.equal(Object.keys(contracts.capabilities).length, 20);
  assert.equal(catalog.capabilities.every((item) => item.state === 'enabled'), true);
});

test('all 20 capabilities complete mock write, single send and official readback', async () => {
  for (const capability of catalog.capabilities) {
    const fixture = fixtureFor(capability.id);
    const client = new MockMcpClient(fixture.readback);
    const pool = new MemoryPool();
    const workflow = workflowWith(client, { pool });
    const planned = await workflow.createPlan({
      sourceAccountId,
      capabilityId: capability.id,
      targetRef: `fixture:${capability.id}`,
      arguments: fixture.arguments,
      readback: fixture.readback,
      actor: 'requester:fixture',
    });
    assert.equal(planned.capability_contract_version, contracts.contractVersion);
    assert.equal(planned.capability_contract_sha256, contracts.catalogSha256);
    const approved = await workflow.approvePlan({
      planId: planned.plan_id,
      actor: 'reviewer:fixture',
    });
    assert.equal(approved.status, 'approved');
    const executed = await workflow.executePlan({
      planId: planned.plan_id,
      actor: 'executor:fixture',
    });
    assert.equal(executed.status, 'succeeded', capability.id);
    assert.equal(executed.outcome_code, 'READBACK_CONFIRMED');
    assert.equal(client.writeCalls.length, 1);
    assert.equal(client.readCalls.length, 1);
    assert.equal(client.readCalls[0].toolName, fixture.contract.readback.toolName);
    await assert.rejects(
      () => workflow.executePlan({
        planId: planned.plan_id,
        actor: 'executor:fixture',
      }),
      (error) => error.code === 'WMS_WRITE_PLAN_NOT_EXECUTABLE',
    );
    assert.equal(client.writeCalls.length, 1);
  }
});

test('schemas reject invalid arguments, unknown fields and unreviewed versions', async () => {
  const fixture = fixtureFor('catalog.goods.add');
  assert.throws(
    () => buildControlledWritePlan({
      providerCode: 'miaoshou_erp',
      sourceAccountId,
      capability: catalog.capabilities.find(
        (item) => item.id === 'catalog.goods.add',
      ),
      contract: fixture.contract,
      contracts,
      targetRef: 'goods:1',
      arguments: {
        ...fixture.arguments,
        unexpectedCredentialLikeField: 'not-allowed',
      },
      readback: fixture.readback,
    }),
    (error) => error.code === 'WMS_WRITE_ARGUMENT_SCHEMA_INVALID',
  );

  const disabledCatalog = structuredClone(catalog);
  disabledCatalog.capabilities.find(
    (item) => item.id === 'catalog.goods.add',
  ).state = 'disabled';
  const client = new MockMcpClient(fixture.readback);
  const workflow = workflowWith(client, { catalog: disabledCatalog });
  await assert.rejects(
    () => workflow.createPlan({
      sourceAccountId,
      capabilityId: 'catalog.goods.add',
      targetRef: 'goods:1',
      arguments: fixture.arguments,
      readback: fixture.readback,
      actor: 'requester:fixture',
    }),
    (error) => error.code === 'WMS_WRITE_CAPABILITY_DISABLED',
  );
  assert.equal(client.writeCalls.length, 0);

  const tamperedContracts = structuredClone(contracts);
  tamperedContracts.capabilities['catalog.goods.add']
    .argumentSchema.properties.goodsName.maxLength = 1000;
  assert.equal(
    validateWriteCapabilityContracts(catalog, tamperedContracts, {
      allowedReadTools: manifest.readOnlyTools,
    }).includes('contracts catalogSha256 mismatch'),
    true,
  );
});

test('expired approvals never dispatch and stale dispatch recovery never retries', async () => {
  let now = new Date('2026-12-29T07:30:00.000Z');
  const fixture = fixtureFor('catalog.safety_stock.set');
  const client = new MockMcpClient(fixture.readback);
  const pool = new MemoryPool();
  const workflow = workflowWith(client, { pool, now: () => now });
  const expiredPlan = await workflow.createPlan({
    sourceAccountId,
    capabilityId: 'catalog.safety_stock.set',
    targetRef: 'sku:warehouse',
    arguments: fixture.arguments,
    readback: fixture.readback,
    actor: 'requester:fixture',
  });
  await workflow.approvePlan({
    planId: expiredPlan.plan_id,
    actor: 'reviewer:fixture',
    ttlMinutes: 1,
  });
  now = new Date('2026-12-29T07:32:00.000Z');
  const expired = await workflow.expireStalePlans();
  assert.equal(expired[0].status, 'expired');
  await assert.rejects(
    () => workflow.executePlan({
      planId: expiredPlan.plan_id,
      actor: 'executor:fixture',
    }),
    (error) => error.code === 'WMS_WRITE_PLAN_NOT_EXECUTABLE',
  );
  assert.equal(client.writeCalls.length, 0);

  const stalePlan = await workflow.createPlan({
    sourceAccountId,
    capabilityId: 'catalog.safety_stock.set',
    targetRef: 'sku:warehouse:stale',
    arguments: fixture.arguments,
    readback: fixture.readback,
    actor: 'requester:fixture',
  });
  await workflow.approvePlan({
    planId: stalePlan.plan_id,
    actor: 'reviewer:fixture',
  });
  const stored = pool.plans.get(stalePlan.plan_id);
  stored.status = 'dispatching';
  stored.execution_attempted_at = new Date('2026-12-29T07:20:00.000Z');
  const recovered = await workflow.recoverStaleDispatching({
    staleAfterMinutes: 5,
  });
  assert.equal(recovered[0].status, 'outcome_unknown');
  assert.equal(recovered[0].outcome_code, 'DISPATCH_OUTCOME_UNKNOWN');
  assert.equal(client.writeCalls.length, 0);

  const reconciled = await workflow.reconcileUnknownPlan({
    planId: stalePlan.plan_id,
    actor: 'reviewer:fixture',
  });
  assert.equal(reconciled.status, 'succeeded');
  assert.equal(reconciled.outcome_code, 'READBACK_RECOVERED');
  assert.equal(client.writeCalls.length, 0);
  assert.equal(client.readCalls.length, 1);
});
