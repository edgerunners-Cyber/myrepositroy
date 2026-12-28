import assert from 'node:assert/strict';
import test from 'node:test';
import { walkSearchPages } from '../lib/wms/providers/boostware/pagination.mjs';

function pageResponse(total, page, limit, observedTotal = total) {
  const all = Array.from({ length: total }, (_, index) => index + 1);
  const data = all.slice((page - 1) * limit, page * limit);
  return {
    data: {
      data,
      metadata: {
        total: observedTotal,
        page,
        limit,
      },
    },
  };
}

test('WMS pagination prefetches concurrently and yields in page order', async () => {
  const total = 450;
  const limit = 100;
  const started = [];
  let active = 0;
  let maximumActive = 0;
  const pages = [];
  for await (const page of walkSearchPages({
    dataset: 'outbound_order',
    pageLimit: limit,
    maxConcurrency: 4,
    fetchPage: async ({ page }) => {
      started.push(page);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 6 - page));
      active -= 1;
      return {
        response: { page },
        json: pageResponse(total, page, limit),
      };
    },
  })) {
    pages.push(page.metadata.page);
  }

  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  assert.equal(started[0], 1);
  assert.ok(maximumActive >= 2);
  assert.ok(maximumActive <= 4);
});

test('WMS pagination rejects total changes during concurrent walk', async () => {
  await assert.rejects(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'outbound_order',
        pageLimit: 100,
        maxConcurrency: 3,
        fetchPage: async ({ page }) => {
          if (page === 3) {
            return {
              response: { page },
              json: {
                data: {
                  data: Array.from({ length: 51 }, (_, index) => index + 1),
                  metadata: { total: 251, page, limit: 100 },
                },
              },
            };
          }
          return {
            response: { page },
            json: pageResponse(250, page, 100),
          };
        },
      })) {
        void page;
      }
    },
    /total changed mid-walk/,
  );
});

test('WMS pagination surfaces a failed prefetched page in order', async () => {
  await assert.rejects(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'outbound_order',
        pageLimit: 100,
        maxConcurrency: 3,
        fetchPage: async ({ page }) => {
          if (page === 3) {
            throw new Error('synthetic page failure');
          }
          return {
            response: { page },
            json: pageResponse(250, page, 100),
          };
        },
      })) {
        void page;
      }
    },
    /synthetic page failure/,
  );
});
