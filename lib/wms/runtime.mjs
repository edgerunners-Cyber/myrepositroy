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
  supportedWmsProviderCodes,
} from './registry.mjs';
import { createDefaultWmsRegistry } from './registry.mjs';

function wmsProviderManifest(providerCode) {
  const loaded = loadValidatedWmsProviders().find(
    ({ manifest }) => manifest.providerCode === providerCode,
  );
  if (!loaded) {
    throw new Error(`WMS provider manifest not found: ${providerCode}`);
  }
  return loaded.manifest;
}

export function createWmsRuntime({
  pool = null,
  providerCode = 'boostware',
} = {}) {
  if (!supportedWmsProviderCodes().includes(providerCode)) {
    const error = new Error(
      `WMS provider adapter is not implemented: ${providerCode}`,
    );
    error.code = 'WMS_ADAPTER_NOT_IMPLEMENTED';
    throw error;
  }
  const manifest = wmsProviderManifest(providerCode);
  const vault = new DpapiCredentialVault({ providerCode });
  const tokenTransport = createFetchTokenTransport({ manifest });
  const tokenManager = new WmsTokenManager({
    vault,
    tokenTransport,
    refreshBeforeExpirySeconds:
      manifest.authentication.refreshBeforeExpirySeconds,
  });
  const client = new WmsHttpClient({ manifest, tokenManager });
  const registry = createDefaultWmsRegistry({
    client,
    providerCodes: [providerCode],
  });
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
