import { loadProviderManifests } from '../lib/wms-provider-contract.mjs';
import { projectRoot } from '../lib/runtime.mjs';
import {
  loadWriteCapabilityCatalog,
  validateWriteCapabilityCatalog,
  writeCapabilitySummary,
} from '../lib/wms/write-capability-catalog.mjs';
import {
  loadWriteCapabilityContracts,
  validateWriteCapabilityContracts,
} from '../lib/wms/controlled-write-contracts.mjs';
import path from 'node:path';

const catalog = loadWriteCapabilityCatalog();
const contracts = loadWriteCapabilityContracts();
const manifest = loadProviderManifests(
  path.join(projectRoot, 'config', 'wms', 'providers'),
).map((item) => item.manifest).find(
  (item) => item.providerCode === 'miaoshou_erp',
);
const errors = validateWriteCapabilityCatalog(catalog, {
  readOnlyTools: manifest?.readOnlyTools ?? [],
  prohibitedTools: manifest?.prohibitedTools ?? [],
});
const contractErrors = validateWriteCapabilityContracts(
  catalog,
  contracts,
  { allowedReadTools: manifest?.readOnlyTools ?? [] },
);
if (errors.length || contractErrors.length) {
  throw new Error([
    ...errors,
    ...contractErrors,
  ].join('; '));
}
const domainArgument = process.argv.find(
  (value) => value.startsWith('--domain='),
);
const domain = domainArgument?.slice('--domain='.length) ?? null;
const capabilities = domain
  ? catalog.capabilities.filter((item) => item.domain === domain)
  : catalog.capabilities;
process.stdout.write(`${JSON.stringify({
  ok: true,
  summary: writeCapabilitySummary(catalog),
  contractVersion: contracts.contractVersion,
  contractSha256: contracts.catalogSha256,
  domain,
  automaticExecution: false,
  realWritesPerformed: 0,
  capabilities,
})}\n`);
