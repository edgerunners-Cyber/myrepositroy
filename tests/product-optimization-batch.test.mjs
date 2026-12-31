import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  buildProductOptimizationProposalBatch,
  ProductOptimizationEvidenceBatch,
} from '../workflow-platform/product-optimization-batch.mjs';

const STORE = 'CNSGCBCPLLCV';
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('evidence batch splits official product_ids into chunks of at most 20', async () => {
  const calls = [];
  let inFlight = 0;
  let maximumInFlight = 0;
  const record = async (kind, productIds) => {
    calls.push({ kind, productIds });
    inFlight += 1;
    maximumInFlight = Math.max(maximumInFlight, inFlight);
    await sleep(2);
    inFlight -= 1;
  };
  const client = {
    async getTitleDescriptionSuggestions({ productIds }) {
      await record('suggestions', productIds);
      return {
        products: productIds.map((productId) => ({
          productId,
          suggestions: { TITLE: [`Title ${productId}`], DESCRIPTION: [] },
        })),
      };
    },
    async getSeoWords({ productIds }) {
      await record('seo', productIds);
      return {
        products: productIds.map((productId) => ({
          productId,
          seoWords: [`keyword-${productId}`],
        })),
      };
    },
    async getProductDiagnoses({ productIds }) {
      await record('diagnoses', productIds);
      return {
        products: productIds.map((productId) => ({
          productId,
          diagnoses: [],
          listingQuality: null,
        })),
      };
    },
  };
  const batch = new ProductOptimizationEvidenceBatch({
    client,
    chunkSize: 20,
    concurrency: 2,
  });
  const productIds = Array.from({ length: 45 }, (_, index) => String(100000 + index));
  const result = await batch.read({ storeCode: STORE, productIds });
  assert.equal(result.products.length, 45);
  assert.equal(result.externalWrites, 0);
  assert.equal(result.chunks.length, 3);
  assert.deepEqual(
    result.chunks.map((chunk) => chunk.products),
    [20, 20, 5],
  );
  assert.equal(
    calls.every((call) => call.productIds.length <= 20),
    true,
  );
  assert.ok(maximumInFlight <= 2);
  assert.equal(
    result.products[0].suggestions.TITLE[0],
    'Title 100000',
  );
});

test('evidence batch isolates one failed chunk and keeps successful results', async () => {
  const batch = new ProductOptimizationEvidenceBatch({
    client: {
      async getTitleDescriptionSuggestions({ productIds }) {
        if (productIds[0] === '200020') {
          const error = new Error('rejected');
          error.code = 'OPTIMIZATION_API_REJECTED';
          throw error;
        }
        return {
          products: productIds.map((productId) => ({
            productId,
            suggestions: { TITLE: [], DESCRIPTION: [] },
          })),
        };
      },
      async getSeoWords() {
        return { products: [] };
      },
      async getProductDiagnoses() {
        return { products: [] };
      },
    },
    chunkSize: 20,
    concurrency: 2,
  });
  const ids = Array.from({ length: 40 }, (_, index) => String(200000 + index));
  const result = await batch.read({ storeCode: STORE, productIds: ids });
  assert.equal(result.chunks[0].ok, true);
  assert.equal(result.chunks[1].ok, false);
  assert.equal(result.chunks[1].errorCode, 'OPTIMIZATION_API_REJECTED');
  assert.equal(result.products.length, 40);
  assert.equal(result.externalWrites, 0);
});

function proposalInput(index) {
  const id = String(300000 + index);
  return {
    storeCode: STORE,
    region: 'SG',
    product: {
      productId: id,
      status: 'ACTIVATE',
      title: `Original Product ${id} Hydrating Daily Care`,
      description: `<p>Original product ${id} with hydrating daily care and factual details.</p>`,
      searchTerms: [],
    },
    generated: {
      titleCandidates: [
        `Optimized Product ${id} Hydrating Daily Care For Home Use`,
      ],
      descriptionCandidates: [
        `<p>Optimized product ${id} with hydrating daily care for convenient home use.</p>`,
      ],
      searchTerms: ['hydrating daily care'],
    },
  };
}

test('proposal batch processes 1000 items with bounded concurrency and deterministic order', async () => {
  const items = Array.from({ length: 1000 }, (_, index) => proposalInput(index));
  const started = performance.now();
  const result = await buildProductOptimizationProposalBatch({
    items,
    concurrency: 8,
  });
  const durationMs = performance.now() - started;
  assert.equal(result.length, 1000);
  assert.ok(result.every((item) => item.ok && item.readyToPublish));
  assert.equal(result[0].key, `${STORE}:300000`);
  assert.equal(result[999].key, `${STORE}:300999`);
  assert.ok(durationMs < 5000);
});

test('proposal batch isolates invalid items and rejects duplicate product identities', async () => {
  const valid = proposalInput(1);
  const invalid = {
    ...proposalInput(2),
    product: {
      ...proposalInput(2).product,
      status: 'DRAFT',
    },
  };
  const result = await buildProductOptimizationProposalBatch({
    items: [valid, invalid],
    concurrency: 2,
  });
  assert.equal(result[0].ok, true);
  assert.equal(result[1].ok, false);
  assert.equal(
    result[1].errorCode,
    'PRODUCT_OPTIMIZATION_REQUIRES_LIVE_PRODUCT',
  );
  await assert.rejects(
    () => buildProductOptimizationProposalBatch({
      items: [valid, { ...valid }],
    }),
    /BATCH_DUPLICATE/u,
  );
});
