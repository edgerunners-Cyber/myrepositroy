import {
  COLLABORATION_CATALOG,
  collaborationCatalogSummary,
} from './catalog.mjs';

export class CollaborationPlatformWorker {
  constructor({ service }) {
    if (
      !service
      || typeof service.publishCatalog !== 'function'
      || typeof service.syncTodos !== 'function'
      || typeof service.snapshot !== 'function'
    ) {
      throw new Error(
        'Collaboration platform worker requires collaboration service',
      );
    }
    this.service = service;
  }

  async runOnce() {
    const catalog = await this.service.publishCatalog(COLLABORATION_CATALOG);
    const synced = await this.service.syncTodos();
    return {
      schemaVersion: 'collaboration-platform-worker-result.v1',
      catalog: {
        ...catalog,
        ...collaborationCatalogSummary(COLLABORATION_CATALOG),
      },
      synced,
      approvalAuthority: false,
      dispatchAuthority: false,
      externalNotificationAllowed: false,
      externalWrites: 0,
    };
  }
}
