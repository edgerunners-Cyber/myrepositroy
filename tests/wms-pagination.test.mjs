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

test('WMS pagination rejects duplicate record identity across valid-looking pages', async () => {
  await assert.rejects(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'outbound_order',
        pageLimit: 100,
        maxConcurrency: 3,
        recordIdentity: (record) => String(record),
        fetchPage: async ({ page }) => {
          const response = pageResponse(250, page, 100);
          if (page === 2) response.data.data[0] = 1;
          return { response: { page }, json: response };
        },
      })) {
        void page;
      }
    },
    /duplicate record identity across pages: first_page=1 repeated_page=2/,
  );
});

test('WMS pagination rejects a record without a stable identity', async () => {
  await assert.rejects(
    async () => {
      for await (const page of walkSearchPages({
        dataset: 'outbound_order',
        pageLimit: 100,
        recordIdentity: (record) => record,
        fetchPage: async ({ page }) => {
          const response = pageResponse(20, page, 100);
          if (page === 1) response.data.data[0] = null;
          return { response: { page }, json: response };
        },
      })) {
        void page;
      }
    },
    /missing record identity on page 1/,
  );
});

test('bounded transient page retry recovers without duplicate or missing rows', async () => {
  const attempts = new Map();
  const records = [];
  const flakyFetch = async ({ page }) => {
    const count = (attempts.get(page) ?? 0) + 1;
    attempts.set(page, count);
    if (page === 2 && count === 1) {
      throw new Error('transient external timeout');
    }
    return {
      response: { page },
      json: pageResponse(250, page, 100),
    };
  };
  for await (const page of walkSearchPages({
    dataset: 'outbound_order',
    pageLimit: 100,
    maxConcurrency: 3,
    recordIdentity: (record) => String(record),
    fetchPage: async (request) => {
      try {
        return await flakyFetch(request);
      } catch {
        return flakyFetch(request);
      }
    },
  })) {
    records.push(...page.records);
  }
  assert.equal(records.length, 250);
  assert.equal(new Set(records).size, 250);
  assert.equal(attempts.get(2), 2);
});
