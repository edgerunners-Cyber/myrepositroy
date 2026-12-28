import {
  OBSERVABILITY_METRIC_CATALOG,
  observabilityMetricCatalogSummary,
} from './catalog.mjs';

export class ObservabilityPlatformWorker {
  constructor({ service }) {
    if (
      !service
      || typeof service.publishMetricCatalog !== 'function'
      || typeof service.captureSnapshot !== 'function'
    ) {
      throw new Error(
        'Observability platform worker requires observability service',
      );
    }
    this.service = service;
  }

  async runOnce() {
    const catalog = await this.service.publishMetricCatalog(
      OBSERVABILITY_METRIC_CATALOG,
    );
    const snapshot = await this.service.captureSnapshot({
      catalog: OBSERVABILITY_METRIC_CATALOG,
    });
    return {
      schemaVersion: 'observability-platform-worker-result.v1',
      catalog: {
        ...catalog,
        ...observabilityMetricCatalogSummary(
          OBSERVABILITY_METRIC_CATALOG,
        ),
      },
      snapshot,
      readOnlyProjection: true,
      externalWrites: 0,
    };
  }
}
