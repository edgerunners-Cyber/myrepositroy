import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../runtime.mjs';
import {
  loadProviderManifests,
  validateProviderManifest,
} from '../wms-provider-contract.mjs';
import { assertWmsAdapter } from './core/adapter-contract.mjs';
import { createBoostwareAdapter } from './providers/boostware/adapter.mjs';
import { createMiaoshouErpAdapter } from './providers/miaoshou_erp/adapter.mjs';

const DEFAULT_PROVIDER_ROOT = path.join(
  projectRoot,
  'config',
  'wms',
  'providers',
);
const ADAPTER_FACTORIES = new Map([
  [
    'boostware',
    ({ manifest, client }) => createBoostwareAdapter({ manifest, client }),
  ],
  [
    'miaoshou_erp',
    ({ manifest, client }) => createMiaoshouErpAdapter({
      manifest,
      client,
    }),
  ],
]);

export function supportedWmsProviderCodes() {
  return [...ADAPTER_FACTORIES.keys()].sort();
}

export function loadValidatedWmsProviders(providerRoot = DEFAULT_PROVIDER_ROOT) {
  const loaded = loadProviderManifests(providerRoot);
  const seen = new Set();
  return loaded.map(({ manifestPath, manifest }) => {
    const errors = validateProviderManifest(manifest);
    if (errors.length > 0) {
      throw new Error(
        `Invalid WMS manifest ${path.basename(manifestPath)}: ${errors.join('; ')}`,
      );
    }
    if (seen.has(manifest.providerCode)) {
      throw new Error(`Duplicate WMS provider: ${manifest.providerCode}`);
    }
    seen.add(manifest.providerCode);
    return {
      manifest,
      manifestPath,
      manifestSha256: crypto
        .createHash('sha256')
        .update(fs.readFileSync(manifestPath))
        .digest('hex'),
    };
  });
}

export class WmsProviderRegistry {
  constructor(providers = []) {
    this.providers = new Map();
    providers.forEach((provider) => this.register(provider));
  }

  register(provider) {
    const code = provider?.manifest?.providerCode;
    if (!code) {
      throw new Error('WMS provider manifest code missing');
    }
    if (this.providers.has(code)) {
      throw new Error(`WMS provider already registered: ${code}`);
    }
    this.providers.set(code, {
      ...provider,
      adapter: assertWmsAdapter(provider.adapter),
    });
    return this;
  }

  get(providerCode) {
    return this.providers.get(providerCode) ?? null;
  }

  require(providerCode) {
    const provider = this.get(providerCode);
    if (!provider) {
      throw new Error(`WMS provider not registered: ${providerCode}`);
    }
    return provider;
  }

  list() {
    return [...this.providers.values()];
  }
}

export function createDefaultWmsRegistry({
  client,
  providerCodes = supportedWmsProviderCodes(),
}) {
  const registry = new WmsProviderRegistry();
  for (const loaded of loadValidatedWmsProviders()) {
    const providerCode = loaded.manifest.providerCode;
    const factory = ADAPTER_FACTORIES.get(providerCode);
    if (factory && providerCodes.includes(providerCode)) {
      registry.register({
        ...loaded,
        adapter: factory({
          manifest: loaded.manifest,
          client,
        }),
      });
    }
  }
  return registry;
}
