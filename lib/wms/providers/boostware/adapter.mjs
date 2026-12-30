import { walkSearchPages } from './pagination.mjs';
import { normalizeDataset } from './normalize.mjs';

const LIST_LIMIT = {
  product: 100,
  asn: 10,
  outbound_order: 100,
  return_order: 100,
};

const PAGE_MAXIMUM = {
  return_order: 999999999999999,
};

function datasetDefinition(manifest, dataset) {
  const definition = manifest.datasets?.[dataset];
  if (!definition || typeof definition !== 'object') {
    throw new Error(`Unsupported Boostware dataset: ${dataset}`);
  }
  return definition;
}

function text(value) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

export function createBoostwareAdapter({ manifest, client }) {
  if (!manifest || !client) {
    throw new Error('Boostware adapter dependencies missing');
  }

  async function requestDefinition(operationId, query = {}) {
    return client.requestBusiness({
      method: 'GET',
      operationId,
      query,
    });
  }

  return {
    manifest,

    async listPage(dataset, { page, limit, query = {} }) {
      const definition = datasetDefinition(manifest, dataset);
      if (definition.paginationMode !== 'page') {
        throw new Error(`Boostware dataset is not paginated: ${dataset}`);
      }
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > LIST_LIMIT[dataset]
      ) {
        throw new Error(`Boostware list limit invalid: ${dataset}`);
      }
      const response = await requestDefinition(
        definition.listOperationId,
        { ...query, page, limit },
      );
      return { response, json: response.json };
    },

    async listStatic(dataset) {
      const definition = datasetDefinition(manifest, dataset);
      if (definition.paginationMode !== 'none') {
        throw new Error(`Boostware dataset is paginated: ${dataset}`);
      }
      const response = await requestDefinition(definition.listOperationId);
      return { response, json: response.json };
    },

    async getDetail(dataset, id) {
      const definition = datasetDefinition(manifest, dataset);
      if (!definition.detailOperationId) {
        throw new Error(`Boostware dataset has no detail operation: ${dataset}`);
      }
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error(`Boostware detail id missing: ${dataset}`);
      }
      const endpoint = manifest.businessEndpoints.find(
        (entry) => entry.operationId === definition.detailOperationId,
      );
      if (!endpoint) {
        throw new Error('Boostware detail endpoint missing from manifest');
      }
      const path = endpoint.path.replace(
        /\{[a-z][a-z0-9_]*\}/,
        encodeURIComponent(id),
      );
      const detailResponse = await client.requestBusiness({
        method: 'GET',
        operationId: definition.detailOperationId,
        path,
      });
      return { response: detailResponse, json: detailResponse.json };
    },

    normalizeList(dataset, json) {
      if (dataset === 'warehouse') {
        const records = Array.isArray(json?.data) ? json.data : [];
        return normalizeDataset(dataset, records);
      }
      return normalizeDataset(dataset, json);
    },

    normalizeDetail(dataset, json) {
      return normalizeDataset(dataset, json);
    },

    extractListId(dataset, record) {
      switch (dataset) {
        case 'product':
          return text(record?.productId);
        case 'asn':
          return text(record?.asnId);
        case 'outbound_order':
          return text(record?.orderId);
        case 'return_order':
          return text(record?.returnId);
        default:
          throw new Error(`Boostware list id unsupported: ${dataset}`);
      }
    },

    async *walkList(dataset, { query = {}, initialLimit } = {}) {
      const definition = datasetDefinition(manifest, dataset);
      if (definition.paginationMode !== 'page') {
        throw new Error(`Boostware dataset is not paginated: ${dataset}`);
      }
      yield* walkSearchPages({
        dataset,
        query,
        pageLimit: LIST_LIMIT[dataset],
        pageMaximum: PAGE_MAXIMUM[dataset],
        initialLimit:
          initialLimit ??
          Math.min(
            LIST_LIMIT[dataset],
            manifest.pagination?.defaultPageSize ?? LIST_LIMIT[dataset],
          ),
        maxConcurrency: manifest.rateLimit?.maxConcurrency ?? 1,
        recordIdentity: (record) => this.extractListId(dataset, record),
        fetchPage: ({ page, limit, query: pageQuery }) =>
          this.listPage(dataset, {
            page,
            limit,
            query: pageQuery,
          }),
      });
    },
  };
}
