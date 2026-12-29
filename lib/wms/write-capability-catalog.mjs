import fs from 'node:fs';
import path from 'node:path';

import { projectRoot } from '../runtime.mjs';

const TOOL = /^[A-Za-z][A-Za-z0-9_.-]{2,127}$/;
const ID = /^[a-z][a-z0-9_.-]{2,127}$/;
const RISKS = new Set(['low', 'medium', 'high', 'critical']);
const STATES = new Set([
  'cataloged_requires_readback',
  'planned',
  'enabled',
  'disabled',
]);

export function defaultMiaoshouWriteCatalogPath() {
  return path.join(
    projectRoot,
    'config',
    'wms',
    'write-capabilities',
    'miaoshou_erp.json',
  );
}

export function validateWriteCapabilityCatalog(catalog, {
  readOnlyTools = [],
  prohibitedTools = [],
} = {}) {
  const errors = [];
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    return ['catalog object required'];
  }
  if (catalog.schemaVersion !== 1) errors.push('schemaVersion invalid');
  if (catalog.providerCode !== 'miaoshou_erp') {
    errors.push('providerCode invalid');
  }
  if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(catalog.writeContractVersion ?? '')) {
    errors.push('writeContractVersion invalid');
  }
  if (!/^[0-9a-f]{64}$/.test(catalog.writeContractSha256 ?? '')) {
    errors.push('writeContractSha256 invalid');
  }
  const policy = catalog.defaultPolicy;
  if (
    !policy
    || policy.automaticExecution !== false
    || policy.requiresExactPlan !== true
    || policy.requiresIndependentApproval !== true
    || policy.singleSend !== true
    || policy.requiresOfficialReadback !== true
    || policy.requiresOutcomeRecovery !== true
    || policy.credentialsInPlan !== false
  ) {
    errors.push('defaultPolicy unsafe');
  }
  if (!Array.isArray(catalog.capabilities) || !catalog.capabilities.length) {
    errors.push('capabilities required');
    return errors;
  }
  const ids = new Set();
  const tools = new Set();
  const readOnly = new Set(readOnlyTools);
  for (const [index, capability] of catalog.capabilities.entries()) {
    if (!capability || typeof capability !== 'object') {
      errors.push(`capabilities[${index}] invalid`);
      continue;
    }
    if (!ID.test(capability.id ?? '') || ids.has(capability.id)) {
      errors.push(`capabilities[${index}].id invalid`);
    } else {
      ids.add(capability.id);
    }
    if (!TOOL.test(capability.toolName ?? '') || tools.has(capability.toolName)) {
      errors.push(`capabilities[${index}].toolName invalid`);
    } else {
      tools.add(capability.toolName);
    }
    if (readOnly.has(capability.toolName)) {
      errors.push(`capabilities[${index}] overlaps readOnlyTools`);
    }
    if (!RISKS.has(capability.risk)) {
      errors.push(`capabilities[${index}].risk invalid`);
    }
    if (!STATES.has(capability.state)) {
      errors.push(`capabilities[${index}].state invalid`);
    }
    if (
      !/^\d{4}-\d{2}-\d{2}\.\d+$/.test(capability.contractVersion ?? '')
      || capability.contractVersion !== catalog.writeContractVersion
    ) {
      errors.push(`capabilities[${index}].contractVersion invalid`);
    }
    for (const key of ['domain', 'action']) {
      if (typeof capability[key] !== 'string' || !capability[key]) {
        errors.push(`capabilities[${index}].${key} invalid`);
      }
    }
    if (typeof capability.reversible !== 'boolean') {
      errors.push(`capabilities[${index}].reversible invalid`);
    }
  }
  return errors;
}

export function loadWriteCapabilityCatalog(catalogPath =
  defaultMiaoshouWriteCatalogPath()) {
  return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
}

export function writeCapabilitySummary(catalog) {
  const byRisk = {};
  const byState = {};
  const byDomain = {};
  for (const item of catalog.capabilities) {
    byRisk[item.risk] = (byRisk[item.risk] ?? 0) + 1;
    byState[item.state] = (byState[item.state] ?? 0) + 1;
    byDomain[item.domain] = (byDomain[item.domain] ?? 0) + 1;
  }
  return {
    providerCode: catalog.providerCode,
    capabilityCount: catalog.capabilities.length,
    automaticExecution: catalog.defaultPolicy.automaticExecution,
    byRisk,
    byState,
    byDomain,
  };
}
