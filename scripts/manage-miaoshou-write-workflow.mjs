import path from 'node:path';

import { closePool, getPool } from '../lib/postgres.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import { loadProviderManifests } from '../lib/wms-provider-contract.mjs';
import { ControlledWriteWorkflow } from '../lib/wms/controlled-write-workflow.mjs';
import {
  loadWriteCapabilityContracts,
} from '../lib/wms/controlled-write-contracts.mjs';
import { findEnabledWmsContext } from '../lib/wms/operations.mjs';
import { createWmsRuntime } from '../lib/wms/runtime.mjs';
import { loadWriteCapabilityCatalog } from '../lib/wms/write-capability-catalog.mjs';

function options(argv) {
  return Object.fromEntries(argv.map((argument) => {
    if (!argument.startsWith('--') || !argument.includes('=')) {
      throw new Error(`Expected --name=value: ${argument}`);
    }
    const index = argument.indexOf('=');
    return [argument.slice(2, index), argument.slice(index + 1)];
  }));
}

function required(map, name) {
  if (!map[name]) throw new Error(`--${name}=... required`);
  return map[name];
}

function jsonOption(map, name) {
  try {
    return JSON.parse(required(map, name));
  } catch {
    throw new Error(`--${name} must be valid JSON`);
  }
}

const [command = 'list', ...rest] = process.argv.slice(2);
const map = options(rest);
const pool = getPool();
try {
  if (command === 'list' || command === 'catalog') {
    const catalog = loadWriteCapabilityCatalog();
    const contracts = loadWriteCapabilityContracts();
    process.stdout.write(`${JSON.stringify({
      ok: true,
      automaticExecution: false,
      realWritesPerformed: 0,
      contractVersion: contracts.contractVersion,
      contractSha256: contracts.catalogSha256,
      capabilities: catalog.capabilities,
    })}\n`);
  } else if (command === 'show') {
    const result = await pool.query(
      `SELECT * FROM wms.controlled_write_plan WHERE plan_id = $1`,
      [required(map, 'plan-id')],
    );
    process.stdout.write(`${JSON.stringify({ ok: true, plan: result.rows[0] ?? null })}\n`);
  } else {
    const runtime = createWmsRuntime({ pool, providerCode: 'miaoshou_erp' });
    const manifest = loadProviderManifests(
      path.join(projectRoot, 'config', 'wms', 'providers'),
    ).map((item) => item.manifest).find(
      (item) => item.providerCode === 'miaoshou_erp',
    );
    const workflow = new ControlledWriteWorkflow({
      pool,
      client: runtime.client,
      catalog: loadWriteCapabilityCatalog(),
      contracts: loadWriteCapabilityContracts(),
      allowedReadTools: manifest.readOnlyTools,
    });
    let result;
    if (command === 'plan') {
      const binding = await findEnabledWmsContext(pool, {
        providerCode: 'miaoshou_erp',
        sourceAccountId: map['source-account-id'] ?? null,
      });
      result = await workflow.createPlan({
        sourceAccountId: binding.sourceAccountId,
        capabilityId: required(map, 'capability'),
        targetRef: required(map, 'target'),
        arguments: jsonOption(map, 'arguments-json'),
        readback: jsonOption(map, 'readback-json'),
        actor: required(map, 'actor'),
      });
    } else if (command === 'approve') {
      result = await workflow.approvePlan({
        planId: required(map, 'plan-id'),
        actor: required(map, 'actor'),
        reasonCode: map.reason ?? 'INDEPENDENT_WRITE_APPROVAL',
      });
    } else if (command === 'execute') {
      result = await workflow.executePlan({
        planId: required(map, 'plan-id'),
        actor: required(map, 'actor'),
        reasonCode: map.reason ?? 'APPROVED_SINGLE_SEND',
      });
    } else if (command === 'expire') {
      result = await workflow.expireStalePlans({
        planId: map['plan-id'] ?? null,
        actor: map.actor ?? 'system:wms-workflow',
        limit: map.limit ? Number(map.limit) : 100,
      });
    } else if (command === 'recover') {
      result = await workflow.recoverStaleDispatching({
        staleAfterMinutes: map['stale-after-minutes']
          ? Number(map['stale-after-minutes'])
          : 5,
        actor: map.actor ?? 'system:wms-workflow',
        limit: map.limit ? Number(map.limit) : 100,
      });
    } else if (command === 'reconcile') {
      result = await workflow.reconcileUnknownPlan({
        planId: required(map, 'plan-id'),
        actor: required(map, 'actor'),
        reasonCode: map.reason ?? 'READ_ONLY_OUTCOME_RECOVERY',
      });
    } else {
      throw new Error(
        'Command must be list, catalog, plan, show, approve, execute, '
        + 'expire, recover or reconcile',
      );
    }
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
  }
} finally {
  await closePool();
}
