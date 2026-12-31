const BASE_URL = 'https://open-api.tiktokglobalshop.com';
const STORE_CODE = /^[A-Z0-9]{8,32}$/;
const PRODUCT_ID = /^\d{1,30}$/;
const CATEGORY_ID = /^\d{1,30}$/;
const AUTH_HEADERS = new Set([
  'authorization',
  'x-tts-access-token',
]);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const TEXT_OPTIMIZATION_FIELDS = new Set([
  'TITLE',
  'DESCRIPTION',
  'ALL',
  'NONE',
]);
const MAXIMUM_RESPONSE_BYTES = 16 * 1024 * 1024;

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checked(value, pattern, code) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(code);
  }
  return value;
}

function checkedText(value, code, maximum = 10000) {
  if (
    typeof value !== 'string'
    || !value
    || value.length > maximum
    || value.includes('\u0000')
  ) {
    throw new Error(code);
  }
  return value;
}

function checkedProductIds(productIds) {
  if (
    !Array.isArray(productIds)
    || productIds.length < 1
    || productIds.length > 20
  ) {
    throw new Error('OPTIMIZATION_PRODUCT_IDS_INVALID');
  }
  const ids = productIds.map((id) => checked(
    id,
    PRODUCT_ID,
    'OPTIMIZATION_PRODUCT_ID_INVALID',
  ));
  if (new Set(ids).size !== ids.length) {
    throw new Error('OPTIMIZATION_PRODUCT_IDS_DUPLICATE');
  }
  return ids;
}

function checkedOptimizationFields(values = ['TITLE', 'DESCRIPTION']) {
  if (
    !Array.isArray(values)
    || values.length < 1
    || values.length > 4
    || values.some((value) => !TEXT_OPTIMIZATION_FIELDS.has(value))
    || new Set(values).size !== values.length
  ) {
    throw new Error('OPTIMIZATION_FIELDS_INVALID');
  }
  return values;
}

function safeAuthorization(result) {
  if (!plainObject(result) || !plainObject(result.query) || !plainObject(result.headers)) {
    throw new Error('OPTIMIZATION_AUTHORIZATION_INVALID');
  }
  const query = {};
  for (const [key, value] of Object.entries(result.query)) {
    if (
      !/^[a-z][a-z0-9_]{1,63}$/i.test(key)
      || !['string', 'number'].includes(typeof value)
      || /[\r\n\u0000]/u.test(String(value))
    ) {
      throw new Error('OPTIMIZATION_AUTHORIZATION_INVALID');
    }
    query[key] = String(value);
  }
  const headers = {};
  for (const [key, value] of Object.entries(result.headers)) {
    if (
      !AUTH_HEADERS.has(key.toLowerCase())
      || typeof value !== 'string'
      || !value
      || value.length > 4000
      || /[\r\n\u0000]/u.test(value)
    ) {
      throw new Error('OPTIMIZATION_AUTHORIZATION_INVALID');
    }
    headers[key] = value;
  }
  return {
    query,
    headers,
    credentialVersion: Number.isSafeInteger(result.credentialVersion)
      ? result.credentialVersion
      : null,
  };
}

async function boundedResponse(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAXIMUM_RESPONSE_BYTES) {
    throw new Error('OPTIMIZATION_RESPONSE_TOO_LARGE');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAXIMUM_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('OPTIMIZATION_RESPONSE_TOO_LARGE');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function strings(items, maximum = 10000) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => item?.text)
    .filter((text) => (
      typeof text === 'string'
      && text.length > 0
      && text.length <= maximum
    ));
}

export function normalizeOptimizationDiagnosis(data) {
  const diagnoses = Array.isArray(data?.diagnoses)
    ? data.diagnoses
      .filter((item) => (
        plainObject(item)
        && ['TITLE', 'DESCRIPTION'].includes(item.field)
      ))
      .map((item) => ({
        field: item.field,
        diagnosisResults: Array.isArray(item.diagnosis_results)
          ? item.diagnosis_results
            .filter((result) => (
              plainObject(result) && typeof result.code === 'string'
            ))
            .map((result) => ({
              code: result.code,
              howToSolve: typeof result.how_to_solve === 'string'
                ? result.how_to_solve.slice(0, 2000)
                : '',
              qualityTier: ['FAIR', 'GOOD'].includes(result.quality_tier)
                ? result.quality_tier
                : null,
            }))
          : [],
        seoWords: strings(item.suggestion?.seo_words, 500),
        smartTexts: strings(item.suggestion?.smart_texts, 10000),
      }))
    : [];
  const quality = plainObject(data?.listing_quality)
    ? {
      currentTier: ['POOR', 'FAIR', 'GOOD'].includes(
        data.listing_quality.current_tier,
      )
        ? data.listing_quality.current_tier
        : null,
      remainingRecommendations: Number.isSafeInteger(
        data.listing_quality.remaining_recommendations,
      )
        ? data.listing_quality.remaining_recommendations
        : null,
    }
    : null;
  return {
    diagnoses,
    listingQuality: quality,
  };
}

function normalizeSuggestionProducts(data) {
  if (!Array.isArray(data?.products)) return [];
  const byId = new Map();
  for (const product of data.products) {
    if (
      !plainObject(product)
      || typeof product.id !== 'string'
      || !PRODUCT_ID.test(product.id)
    ) {
      continue;
    }
    const suggestions = {
      TITLE: [],
      DESCRIPTION: [],
    };
    if (Array.isArray(product.suggestions)) {
      for (const suggestion of product.suggestions) {
        if (!plainObject(suggestion) || !Object.hasOwn(suggestions, suggestion.field)) {
          continue;
        }
        suggestions[suggestion.field].push(...strings(suggestion.items));
      }
    }
    byId.set(product.id, {
      productId: product.id,
      suggestions,
    });
  }
  return [...byId.values()];
}

function normalizeSeoProducts(data) {
  if (!Array.isArray(data?.products)) return [];
  return data.products
    .filter((product) => (
      plainObject(product)
      && typeof product.id === 'string'
      && PRODUCT_ID.test(product.id)
    ))
    .map((product) => ({
      productId: product.id,
      seoWords: strings(product.seo_words, 500),
    }));
}

function normalizeDiagnosisProducts(data) {
  if (!Array.isArray(data?.products)) return [];
  return data.products
    .filter((product) => (
      plainObject(product)
      && typeof product.id === 'string'
      && PRODUCT_ID.test(product.id)
    ))
    .map((product) => ({
      productId: product.id,
      ...normalizeOptimizationDiagnosis(product),
    }));
}

function normalizedProductDetail(data) {
  const product = plainObject(data?.product) ? data.product : data;
  if (
    !plainObject(product)
    || typeof product.id !== 'string'
    || !PRODUCT_ID.test(product.id)
  ) {
    throw new Error('OPTIMIZATION_PRODUCT_DETAIL_INVALID');
  }
  const categoryChain = Array.isArray(product.category_chains)
    ? product.category_chains
    : [];
  const leaf = [...categoryChain].reverse().find(
    (item) => plainObject(item)
      && typeof item.id === 'string'
      && CATEGORY_ID.test(item.id),
  );
  return {
    productId: product.id,
    status: typeof product.status === 'string'
      ? product.status
      : (typeof product.product_status === 'string'
        ? product.product_status
        : null),
    title: typeof product.title === 'string' ? product.title : null,
    description: typeof product.description === 'string'
      ? product.description
      : null,
    searchTerms: Array.isArray(product.search_terms)
      ? product.search_terms.map((term) => (
        typeof term === 'string' ? term : term?.text ?? ''
      )).filter(Boolean)
      : [],
    categoryId: leaf?.id ?? null,
    levelOneCategoryId: categoryChain[0]?.id ?? null,
  };
}

export class ProductOptimizationApiClient {
  constructor({
    authorizeRequest,
    fetchImpl = fetch,
    tiktokBaseUrl = BASE_URL,
    timeoutMs = 60_000,
    maximumAttempts = 2,
    sleepImpl = (milliseconds) => new Promise(
      (resolve) => setTimeout(resolve, milliseconds),
    ),
  } = {}) {
    if (typeof authorizeRequest !== 'function') {
      throw new Error('Product optimization client requires authorization');
    }
    const base = new URL(tiktokBaseUrl);
    if (base.protocol !== 'https:') {
      throw new Error('Product optimization client base URL must use HTTPS');
    }
    if (
      !Number.isSafeInteger(maximumAttempts)
      || maximumAttempts < 1
      || maximumAttempts > 3
    ) {
      throw new Error('Product optimization client attempts invalid');
    }
    this.authorizeRequest = authorizeRequest;
    this.fetchImpl = fetchImpl;
    this.tiktokBaseUrl = base.origin;
    this.timeoutMs = timeoutMs;
    this.maximumAttempts = maximumAttempts;
    this.sleepImpl = sleepImpl;
  }

  async requestJson({
    storeCode,
    method,
    path: requestPath,
    query = {},
    body = null,
  }) {
    const checkedStore = checked(
      storeCode,
      STORE_CODE,
      'OPTIMIZATION_STORE_CODE_INVALID',
    );
    const bodyText = body === null ? '' : JSON.stringify(body);
    let rejectedCredentialVersion = null;
    let refreshedOnce = false;
    for (let attempt = 1; attempt <= this.maximumAttempts; attempt += 1) {
      let authorization;
      try {
        authorization = safeAuthorization(
          await this.authorizeRequest({
            storeCode: checkedStore,
            method,
            path: requestPath,
            query,
            body: bodyText,
            rejectedCredentialVersion,
          }),
        );
      } catch {
        const error = new Error('Optimization authorization failed');
        error.code = 'OPTIMIZATION_AUTHORIZATION_FAILED';
        throw error;
      }
      const url = new URL(requestPath, this.tiktokBaseUrl);
      for (const [key, value] of Object.entries(authorization.query)) {
        url.searchParams.set(key, value);
      }
      let response;
      let bytes;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Accept: 'application/json',
            ...(body === null
              ? {}
              : { 'Content-Type': 'application/json; charset=utf-8' }),
            ...authorization.headers,
          },
          ...(body === null ? {} : { body: bodyText }),
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        bytes = await boundedResponse(response);
      } catch {
        if (attempt < this.maximumAttempts) {
          await this.sleepImpl(250 * attempt);
          continue;
        }
        const error = new Error('Optimization read failed');
        error.code = 'OPTIMIZATION_READ_FAILED';
        throw error;
      }
      if (
        response.status === 401
        && !refreshedOnce
        && authorization.credentialVersion !== null
      ) {
        refreshedOnce = true;
        rejectedCredentialVersion = authorization.credentialVersion;
        attempt -= 1;
        continue;
      }
      if (RETRYABLE_STATUS.has(response.status) && attempt < this.maximumAttempts) {
        await this.sleepImpl(250 * attempt);
        continue;
      }
      let payload;
      try {
        payload = JSON.parse(bytes.toString('utf8'));
      } catch {
        const error = new Error('Optimization response invalid');
        error.code = 'OPTIMIZATION_RESPONSE_INVALID';
        throw error;
      }
      if (!response.ok || payload?.code !== 0 || !plainObject(payload.data)) {
        const error = new Error('Optimization API rejected');
        error.code = 'OPTIMIZATION_API_REJECTED';
        error.httpStatus = response.status;
        error.apiCode = Number.isInteger(payload?.code) ? payload.code : null;
        error.apiMessage = typeof payload?.message === 'string'
          ? payload.message.slice(0, 500)
          : null;
        throw error;
      }
      return payload;
    }
    const error = new Error('Optimization retry limit reached');
    error.code = 'OPTIMIZATION_RETRY_LIMIT';
    throw error;
  }

  async getTitleDescriptionSuggestions({ storeCode, productIds }) {
    const ids = checkedProductIds(productIds);
    const payload = await this.requestJson({
      storeCode,
      method: 'GET',
      path: '/product/202405/products/suggestions',
      query: { product_ids: ids.join(',') },
    });
    return {
      products: normalizeSuggestionProducts(payload.data),
      requestId: typeof payload.request_id === 'string'
        ? payload.request_id
        : null,
    };
  }

  async getSeoWords({ storeCode, productIds }) {
    const ids = checkedProductIds(productIds);
    const payload = await this.requestJson({
      storeCode,
      method: 'GET',
      path: '/product/202405/products/seo_words',
      query: { product_ids: ids.join(',') },
    });
    return {
      products: normalizeSeoProducts(payload.data),
      requestId: typeof payload.request_id === 'string'
        ? payload.request_id
        : null,
    };
  }

  async getProductDiagnoses({ storeCode, productIds }) {
    const ids = checkedProductIds(productIds);
    const payload = await this.requestJson({
      storeCode,
      method: 'GET',
      path: '/product/202405/products/diagnoses',
      query: { product_ids: ids.join(',') },
    });
    return {
      products: normalizeDiagnosisProducts(payload.data),
      requestId: typeof payload.request_id === 'string'
        ? payload.request_id
        : null,
    };
  }

  async diagnoseProduct({
    storeCode,
    productId,
    categoryId,
    title = null,
    description = null,
    optimizationFields = ['TITLE', 'DESCRIPTION'],
  }) {
    const id = checked(productId, PRODUCT_ID, 'OPTIMIZATION_PRODUCT_ID_INVALID');
    const category = checked(
      categoryId,
      CATEGORY_ID,
      'OPTIMIZATION_CATEGORY_ID_INVALID',
    );
    const body = {
      product_id: id,
      category_id: category,
      optimization_fields: checkedOptimizationFields(optimizationFields),
    };
    if (title !== null) {
      body.title = checkedText(
        title,
        'OPTIMIZATION_TITLE_INVALID',
        300,
      );
    }
    if (description !== null) {
      body.description = checkedText(
        description,
        'OPTIMIZATION_DESCRIPTION_INVALID',
        10000,
      );
    }
    const payload = await this.requestJson({
      storeCode,
      method: 'POST',
      path: '/product/202411/products/diagnose_optimize',
      body,
    });
    return {
      productId: id,
      ...normalizeOptimizationDiagnosis(payload.data),
      requestId: typeof payload.request_id === 'string'
        ? payload.request_id
        : null,
    };
  }

  async getProductDetail({ storeCode, productId }) {
    const id = checked(productId, PRODUCT_ID, 'OPTIMIZATION_PRODUCT_ID_INVALID');
    const payload = await this.requestJson({
      storeCode,
      method: 'GET',
      path: `/product/202309/products/${id}`,
    });
    return {
      ...normalizedProductDetail(payload.data),
      requestId: typeof payload.request_id === 'string'
        ? payload.request_id
        : null,
    };
  }

  async getBestsellingProducts({
    storeCode,
    categoryId,
    date,
    timeSlot = '7D',
    currency = 'LOCAL',
  }) {
    const category = checked(
      categoryId,
      CATEGORY_ID,
      'OPTIMIZATION_CATEGORY_ID_INVALID',
    );
    if (!['1D', '7D', '30D'].includes(timeSlot)) {
      throw new Error('OPTIMIZATION_BESTSELLING_TIME_INVALID');
    }
    if (!['USD', 'LOCAL'].includes(currency)) {
      throw new Error('OPTIMIZATION_BESTSELLING_CURRENCY_INVALID');
    }
    let selectedDate = date;
    if (
      typeof selectedDate !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)
    ) {
      throw new Error('OPTIMIZATION_BESTSELLING_DATE_INVALID');
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const payload = await this.requestJson({
          storeCode,
          method: 'GET',
          path: '/analytics/202511/products/bestselling',
          query: {
            category_id: category,
            date: selectedDate,
            time_slot: timeSlot,
            currency,
          },
        });
        return {
          date: selectedDate,
          timeSlot,
          currency,
          products: Array.isArray(payload.data?.products)
            ? payload.data.products.map((product) => ({
              rank: Number.isSafeInteger(product?.rank)
                ? product.rank
                : null,
              productId: typeof product?.id === 'string'
                ? product.id
                : null,
              name: typeof product?.name === 'string'
                ? product.name.slice(0, 500)
                : null,
              gmvRange: typeof product?.gmv_range === 'string'
                ? product.gmv_range.slice(0, 120)
                : null,
              rating: typeof product?.rating === 'string'
                ? product.rating.slice(0, 40)
                : null,
              shopId: typeof product?.shop_id === 'string'
                ? product.shop_id
                : null,
              shopName: typeof product?.shop_name === 'string'
                ? product.shop_name.slice(0, 200)
                : null,
            })).filter((product) => product.productId && product.name)
            : [],
          requestId: typeof payload.request_id === 'string'
            ? payload.request_id
            : null,
        };
      } catch (error) {
        const latest = /on or before (\d{4}-\d{2}-\d{2})/
          .exec(error?.apiMessage ?? '')?.[1];
        if (error?.apiCode !== 28001022 || !latest || latest === selectedDate) {
          throw error;
        }
        selectedDate = latest;
      }
    }
    throw new Error('OPTIMIZATION_BESTSELLING_DATE_UNRESOLVED');
  }
}
