import path from 'node:path';
import { projectRoot } from '../lib/runtime.mjs';
import {
  loadProviderManifests,
  validateProviderManifest,
} from '../lib/wms-provider-contract.mjs';

const providerRoot = path.join(projectRoot, 'config', 'wms', 'providers');
const loaded = loadProviderManifests(providerRoot);
const results = loaded.map(({ manifestPath, manifest }) => ({
  file: path.basename(manifestPath),
  provider_code: manifest.providerCode ?? null,
  ok: validateProviderManifest(manifest).length === 0,
  errors: validateProviderManifest(manifest),
}));
const seen = new Set();
for (const result of results) {
  if (result.provider_code && seen.has(result.provider_code)) {
    result.ok = false;
    result.errors.push('providerCode: duplicate across manifests');
  }
  if (result.provider_code) {
    seen.add(result.provider_code);
  }
}
const output = {
  ok: results.length > 0 && results.every((result) => result.ok),
  checked_at: new Date().toISOString(),
  manifests: results,
};
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
if (!output.ok) {
  process.exitCode = 1;
}
