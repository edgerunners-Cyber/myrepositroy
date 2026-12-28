import {
  SOURCE_CONNECTOR_CATALOG,
  catalogSummary,
} from './catalog.mjs';

export class SourcePlatformWorker {
  constructor({ service }) {
    if (
      !service
      || typeof service.publishConnectorCatalog !== 'function'
      || typeof service.snapshot !== 'function'
    ) {
      throw new Error('Source platform worker requires source service');
    }
    this.service = service;
  }

  async runOnce() {
    const release = await this.service.publishConnectorCatalog(
      SOURCE_CONNECTOR_CATALOG,
    );
    return {
      schemaVersion: 'source-platform-worker-result.v1',
      catalog: {
        ...release,
        ...catalogSummary(SOURCE_CONNECTOR_CATALOG),
      },
      externalWrites: 0,
    };
  }
}
