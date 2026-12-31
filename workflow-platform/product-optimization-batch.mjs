import {
  buildProductLinkOptimizationProposal,
} from './product-link-optimization.mjs';

const PRODUCT_ID = /^\d{1,30}$/;
const STORE_CODE = /^[A-Z0-9]{8,32}$/;

async function mapLimit(items, concurrency, work) {
  const output = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        output[index] = await work(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return output;
}

function checkedConcurrency(value, maximum) {
  if (
    !Number.isSafeInteger(value)
    || value < 1
    || value > maximum
  ) {
    throw new Error('OPTIMIZATION_BATCH_CONCURRENCY_INVALID');
  }
  return value;
}

export class ProductOptimizationEvidenceBatch {
  constructor({
    client,
    chunkSize = 20,
    concurrency = 2,
  }) {
    if (
      !client
      || typeof client.getTitleDescriptionSuggestions !== 'function'
      || typeof client.getSeoWords !== 'function'
      || typeof client.getProductDiagnoses !== 'function'
    ) {
      throw new Error('Optimization evidence batch requires client');
    }
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 20) {
      throw new Error('Optimization evidence batch chunk invalid');
    }
    this.client = client;
    this.chunkSize = chunkSize;
    this.concurrency = checkedConcurrency(concurrency, 8);
  }

  async read({ storeCode, productIds }) {
    if (typeof storeCode !== 'string' || !STORE_CODE.test(storeCode)) {
      throw new Error('OPTIMIZATION_BATCH_STORE_INVALID');
    }
    if (
      !Array.isArray(productIds)
      || productIds.length < 1
      || productIds.length > 1000
      || productIds.some((id) => (
        typeof id !== 'string' || !PRODUCT_ID.test(id)
      ))
      || new Set(productIds).size !== productIds.length
    ) {
      throw new Error('OPTIMIZATION_BATCH_PRODUCT_IDS_INVALID');
    }
    const chunks = [];
    for (let offset = 0; offset < productIds.length; offset += this.chunkSize) {
      chunks.push(productIds.slice(offset, offset + this.chunkSize));
    }
    const evidence = new Map(productIds.map((id) => [id, {
      productId: id,
      suggestions: { TITLE: [], DESCRIPTION: [] },
      seoWords: [],
      diagnosis: null,
    }]));
    const outcomes = await mapLimit(
      chunks,
      this.concurrency,
      async (ids, chunkIndex) => {
        try {
          const suggestions = await this.client.getTitleDescriptionSuggestions({
            storeCode,
            productIds: ids,
          });
          const seo = await this.client.getSeoWords({
            storeCode,
            productIds: ids,
          });
          const diagnoses = await this.client.getProductDiagnoses({
            storeCode,
            productIds: ids,
          });
          for (const item of suggestions.products) {
            evidence.get(item.productId).suggestions = item.suggestions;
          }
          for (const item of seo.products) {
            evidence.get(item.productId).seoWords = item.seoWords;
          }
          for (const item of diagnoses.products) {
            evidence.get(item.productId).diagnosis = item;
          }
          return {
            chunkIndex,
            ok: true,
            products: ids.length,
          };
        } catch (error) {
          return {
            chunkIndex,
            ok: false,
            products: ids.length,
            errorCode: typeof error?.code === 'string'
              ? error.code
              : 'OPTIMIZATION_EVIDENCE_CHUNK_FAILED',
          };
        }
      },
    );
    return {
      storeCode,
      products: productIds.map((id) => evidence.get(id)),
      chunks: outcomes,
      externalWrites: 0,
    };
  }
}

export async function buildProductOptimizationProposalBatch({
  items,
  concurrency = 4,
}) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 2000) {
    throw new Error('OPTIMIZATION_PROPOSAL_BATCH_SIZE_INVALID');
  }
  const checkedConcurrencyValue = checkedConcurrency(concurrency, 16);
  const keys = new Set();
  for (const item of items) {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.storeCode !== 'string'
      || typeof item.product?.productId !== 'string'
    ) {
      throw new Error('OPTIMIZATION_PROPOSAL_BATCH_ITEM_INVALID');
    }
    const key = `${item.storeCode}:${item.product.productId}`;
    if (keys.has(key)) {
      throw new Error('OPTIMIZATION_PROPOSAL_BATCH_DUPLICATE');
    }
    keys.add(key);
  }
  return mapLimit(items, checkedConcurrencyValue, async (item, index) => {
    const key = `${item.storeCode}:${item.product.productId}`;
    try {
      const proposal = buildProductLinkOptimizationProposal(item);
      return {
        index,
        key,
        ok: true,
        proposalSha256: proposal.proposalSha256,
        readyToPublish: proposal.recommended.readyToPublish,
      };
    } catch (error) {
      return {
        index,
        key,
        ok: false,
        errorCode: typeof error?.message === 'string'
          && /^PRODUCT_OPTIMIZATION_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'PRODUCT_OPTIMIZATION_BATCH_ITEM_FAILED',
      };
    }
  });
}
