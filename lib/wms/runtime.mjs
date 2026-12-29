import path from 'node:path';

import { projectRoot } from '../runtime.mjs';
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
import {
  MiaoshouErpMcpClient,
} from './providers/miaoshou_erp/mcp-client.mjs';
import { WmsProviderRegistry } from './registry.mjs';
import { loadWriteCapabilityCatalog } from './write-capability-catalog.mjs';
import {
  loadWriteCapabilityContracts,
  validateWriteCapabilityContracts,
} from './controlled-write-contracts.mjs';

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
  const storageRoot = providerCode === 'boostware'
    ? undefined
    : path.join(projectRoot, 'data', 'wms-encrypted', providerCode);
  const rawStore = new EncryptedWmsRawStore({
    vault,
    ...(storageRoot ? { storageRoot } : {}),
  });
  if (providerCode === 'miaoshou_erp') {
    const writeCatalog = loadWriteCapabilityCatalog();
    const writeContracts = loadWriteCapabilityContracts();
    const contractErrors = validateWriteCapabilityContracts(
      writeCatalog,
      writeContracts,
      { allowedReadTools: manifest.readOnlyTools ?? [] },
    );
    if (contractErrors.length) {
      const error = new Error(
        `Miaoshou write contracts invalid: ${contractErrors.join('; ')}`,
      );
      error.code = 'WMS_WRITE_CONTRACTS_INVALID';
      throw error;
    }
    const client = new MiaoshouErpMcpClient({
      manifest,
      vault,
      writeToolNames: writeCatalog.capabilities
        .filter((item) => item.state === 'enabled')
        .map((item) => item.toolName),
    });
    const registry = new WmsProviderRegistry();
    for (const loaded of createDefaultWmsRegistry({
      client,
      providerCodes: [providerCode],
    }).list()) {
      registry.register(loaded);
    }
    return {
      manifest,
      vault,
      tokenManager: null,
      client,
      registry,
      rawStore,
      syncService: pool
        ? new WmsSyncService({ pool, registry, rawStore })
        : null,
    };
  }
  const tokenTransport = createFetchTokenTransport({ manifest });
  const tokenManager = new WmsTokenManager({
    vault,
    tokenTransport,
    refreshBeforeExpirySeconds:
      manifest.authentication.refreshBeforeExpirySeconds,
  });
  const client = new WmsHttpClient({
    manifest,
    tokenManager,
    timeoutMs: 30_000,
  });
  const registry = createDefaultWmsRegistry({
    client,
    providerCodes: [providerCode],
  });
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
