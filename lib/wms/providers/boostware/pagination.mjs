import {
  createPaginationIdentityGuard,
} from '../../core/pagination-identity.mjs';

function positiveMetadataInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`WMS pagination ${label} must be a non-negative integer`);
  }
  return value;
}

export function validateSearchPage(json, {
  dataset,
  requestedPage,
  requestedLimit,
  pageMaximum = null,
}) {
  if (
    !json ||
    typeof json !== 'object' ||
    Array.isArray(json) ||
    !json.data ||
    typeof json.data !== 'object' ||
    Array.isArray(json.data) ||
    !Array.isArray(json.data.data) ||
    !json.data.metadata ||
    typeof json.data.metadata !== 'object'
  ) {
    throw new Error(`WMS ${dataset} search response shape invalid`);
  }
  const metadata = json.data.metadata;
  const total = positiveMetadataInteger(metadata.total, 'total');
  const page = positiveMetadataInteger(metadata.page, 'page');
  const limit = positiveMetadataInteger(metadata.limit, 'limit');
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    throw new Error('WMS requested page must be a positive integer');
  }
  if (pageMaximum !== null && requestedPage > pageMaximum) {
    throw new Error(`WMS ${dataset} page exceeds official maximum`);
  }
  if (page !== requestedPage) {
    throw new Error(`WMS ${dataset} pagination page mismatch`);
  }
  if (limit !== requestedLimit) {
    throw new Error(`WMS ${dataset} pagination limit mismatch`);
  }
  const records = json.data.data;
  if (records.length > limit) {
    throw new Error(`WMS ${dataset} pagination returned too many records`);
  }
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const expectedOnPage =
    total === 0
      ? 0
      : Math.max(0, Math.min(limit, total - (requestedPage - 1) * limit));
  if (records.length !== expectedOnPage) {
    throw new Error(`WMS ${dataset} pagination returned incomplete page`);
  }
  return {
    records,
    metadata: {
      total,
      page,
      limit,
      totalPages,
      complete: requestedPage >= totalPages,
    },
  };
}

export async function* walkSearchPages({
  dataset,
  query = {},
  pageLimit,
  pageMaximum = null,
  initialLimit,
  fetchPage,
  maxConcurrency = 1,
  recordIdentity = null,
}) {
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1) {
    throw new Error('WMS page limit invalid');
  }
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error('WMS pagination concurrency invalid');
  }
  const requestedLimit =
    initialLimit === undefined ? pageLimit : initialLimit;
  if (
    !Number.isSafeInteger(requestedLimit) ||
    requestedLimit < 1 ||
    requestedLimit > pageLimit
  ) {
    throw new Error('WMS requested limit exceeds dataset maximum');
  }
  if (recordIdentity !== null && typeof recordIdentity !== 'function') {
    throw new Error('WMS pagination record identity extractor invalid');
  }
  const identityGuard = recordIdentity === null
    ? null
    : createPaginationIdentityGuard({
      dataset,
      extractIdentity: recordIdentity,
    });
  const firstResult = await fetchPage({
    page: 1,
    limit: requestedLimit,
    query,
  });
  const first = validateSearchPage(firstResult.json, {
    dataset,
    requestedPage: 1,
    requestedLimit,
    pageMaximum,
  });
  identityGuard?.register(first.records, 1);
  yield { response: firstResult.response, records: first.records, metadata: first.metadata };
  if (first.metadata.total === 0 || first.metadata.complete) {
    if (
      identityGuard
      && identityGuard.size() !== first.metadata.total
    ) {
      throw new Error(`WMS ${dataset} pagination identity completion mismatch`);
    }
    return;
  }

  const expectedTotal = first.metadata.total;
  const totalPages = first.metadata.totalPages;
  if (pageMaximum !== null && totalPages > pageMaximum) {
    throw new Error(`WMS ${dataset} pagination exceeded page maximum`);
  }
  const inFlight = new Map();
  const launch = (page) => {
    const pending = fetchPage({
      page,
      limit: requestedLimit,
      query,
    }).then(
      (result) => ({ ok: true, result }),
      (error) => ({ ok: false, error }),
    );
    inFlight.set(page, pending);
  };

  let nextToLaunch = 2;
  for (let page = 2; page <= totalPages; page += 1) {
    while (
      inFlight.size < maxConcurrency &&
      nextToLaunch <= totalPages
    ) {
      launch(nextToLaunch);
      nextToLaunch += 1;
    }
    const outcome = await inFlight.get(page);
    inFlight.delete(page);
    if (!outcome.ok) {
      throw outcome.error;
    }
    const { result } = outcome;
    const validated = validateSearchPage(result.json, {
      dataset,
      requestedPage: page,
      requestedLimit,
      pageMaximum,
    });
    if (validated.metadata.total !== expectedTotal) {
      throw new Error(`WMS ${dataset} pagination total changed mid-walk`);
    }
    const lastPage = page === totalPages;
    if (validated.metadata.complete !== lastPage) {
      throw new Error(`WMS ${dataset} pagination completion mismatch`);
    }
    identityGuard?.register(validated.records, page);
    yield {
      response: result.response,
      records: validated.records,
      metadata: validated.metadata,
    };
  }
  if (identityGuard && identityGuard.size() !== expectedTotal) {
    throw new Error(`WMS ${dataset} pagination identity completion mismatch`);
  }
}
