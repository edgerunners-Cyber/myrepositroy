import {
  SCHEDULE_TASK_CATALOG,
  scheduleCatalogSummary,
} from './catalog.mjs';

export class SchedulingPlatformWorker {
  constructor({ service }) {
    if (
      !service
      || typeof service.publishScheduleCatalog !== 'function'
      || typeof service.snapshot !== 'function'
    ) {
      throw new Error('Scheduling platform worker requires scheduling service');
    }
    this.service = service;
  }

  async runOnce() {
    const release = await this.service.publishScheduleCatalog(
      SCHEDULE_TASK_CATALOG,
    );
    return {
      schemaVersion: 'scheduling-platform-worker-result.v1',
      catalog: {
        ...release,
        ...scheduleCatalogSummary(SCHEDULE_TASK_CATALOG),
      },
      externalWrites: 0,
    };
  }
}
