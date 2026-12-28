import { DpapiCredentialVault } from './core/credential-vault.mjs';
import { EncryptedWmsRawStore } from './core/encrypted-raw-store.mjs';
import {
  WmsHttpClient,
  createFetchTokenTransport,
} from './core/http-client.mjs';
import { WmsSyncService } from './core/sync-service.mjs';
import { WmsTokenManager } from './core/token-manager.mjs';
import {
  loadValidatedWmsProviders,
} from './registry.mjs';
import { createDefaultWmsRegistry } from './registry.mjs';

function boostwareManifest() {
  const loaded = loadValidatedWmsProviders().find(
    ({ manifest }) => manifest.providerCode === 'boostware',
  );
  if (!loaded) {
    throw new Error('Boostware WMS manifest not found');
  }
  return loaded.manifest;
}

export function createWmsRuntime({ pool = null } = {}) {
  const manifest = boostwareManifest();
  const vault = new DpapiCredentialVault();
  const tokenTransport = createFetchTokenTransport({ manifest });
  const tokenManager = new WmsTokenManager({
    vault,
    tokenTransport,
    refreshBeforeExpirySeconds:
      manifest.authentication.refreshBeforeExpirySeconds,
  });
  const client = new WmsHttpClient({ manifest, tokenManager });
  const registry = createDefaultWmsRegistry({ client });
  const rawStore = new EncryptedWmsRawStore({ vault });
  const syncService = pool
    ? new WmsSyncService({ pool, registry, rawStore })
    : null;
  return {
    manifest,
    vault,
    tokenManager,
    client,
    registry,
    rawStore,
    syncService,
  };
}
