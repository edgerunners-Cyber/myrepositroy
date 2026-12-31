import {
  buildProductOptimizationProposalBatch,
  ProductOptimizationEvidenceBatch,
} from '../workflow-platform/product-optimization-batch.mjs';

function dependency(value, method, label) {
  if (!value || typeof value[method] !== 'function') {
    throw new Error(`Capability handler dependency missing: ${label}`);
  }
  return value;
}

function externalPlanHandler(externalRuntime, command) {
  return async (input) => {
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || typeof input.sourceFile !== 'string'
    ) {
      throw Object.assign(new Error('Workflow plan input invalid'), {
        code: 'CAPABILITY_WORKFLOW_INPUT_INVALID',
      });
    }
    return externalRuntime(command, {
      sourceFile: input.sourceFile,
      options: input.options ?? {},
    });
  };
}

export function createDefaultCapabilityHandlers({
  health,
  source,
  scheduling,
  externalRuntime,
  optimizationClient,
  optimizationReviewWorker,
}) {
  const handlers = {
    'data.control_plane.health.snapshot': async () => {
      dependency(health, 'snapshot', 'health');
      return health.snapshot();
    },
    'data.source_catalog.snapshot': async () => {
      dependency(source, 'snapshot', 'source');
      return source.snapshot();
    },
    'data.schedule_catalog.snapshot': async () => {
      dependency(scheduling, 'snapshot', 'scheduling');
      return scheduling.snapshot();
    },
  };
  if (typeof externalRuntime === 'function') {
    handlers['workflow.listing.plan'] = externalPlanHandler(
      externalRuntime,
      'listing.plan',
    );
    handlers['workflow.tap.plan'] = externalPlanHandler(
      externalRuntime,
      'tap.plan',
    );
    handlers['workflow.listing.payload'] = externalPlanHandler(
      externalRuntime,
      'listing.payload',
    );
  }
  if (optimizationClient) {
    handlers['optimization.evidence.batch.read'] = async (input) => {
      const batch = new ProductOptimizationEvidenceBatch({
        client: optimizationClient,
        chunkSize: input.chunkSize ?? 20,
        concurrency: input.concurrency ?? 2,
      });
      return batch.read({
        storeCode: input.storeCode,
        productIds: input.productIds,
      });
    };
  }
  handlers['optimization.proposals.batch.build'] = async (input) => {
    const results = await buildProductOptimizationProposalBatch({
      items: input.items,
      concurrency: input.concurrency ?? 4,
    });
    return {
      ok: results.every((item) => item.ok),
      inspected: results.length,
      succeeded: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      results,
      externalWrites: 0,
    };
  };
  if (optimizationReviewWorker) {
    handlers['optimization.reviews.reconcile'] = async (input) => (
      optimizationReviewWorker.runOnce({
        workerId: input.workerId ?? 'capability-optimization-review',
      })
    );
  }
  return handlers;
}
