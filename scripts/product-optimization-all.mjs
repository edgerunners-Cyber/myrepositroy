import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { closePool, getPool } from '../lib/postgres.mjs';
import { TikTokShopClient } from '../lib/tiktok-client.mjs';
import {
  getAppCredentials,
  getValidTokenForAccount,
} from './token-manager.mjs';
import {
  resolveAuthorizedShopProfile,
} from '../workflow-platform/shop-authorization-registry.mjs';
import {
  ProductOptimizationApiClient,
} from '../workflow-platform/product-optimization-client.mjs';
import {
  TikTokControlPlaneAuthorizer,
} from '../workflow-platform/tiktok-control-plane-authorizer.mjs';
import {
  buildProductLinkOptimizationProposal,
  createProductOptimizationPublishPlan,
} from '../workflow-platform/product-link-optimization.mjs';
import {
  buildExternalProductStyleProfile,
} from '../workflow-platform/external-product-references.mjs';
import {
  OptimizationReviewService,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  createProductOptimizationExecutors,
} from '../workflow-platform/product-optimization-executor.mjs';
import {
  WorkflowRequestService,
} from '../workflow-platform/service.mjs';
import {
  WorkflowExecutionRuntime,
} from '../workflow-platform/runtime.mjs';
import {
  WorkflowOfficialToolReadback,
  WorkflowOfficialToolSender,
} from '../tool-factory/workflow-official-adapters.mjs';
import {
  sha256Json,
} from '../workflow-platform/catalog.mjs';

const STORES = Object.freeze([
  'CNSGCBCPLLCV',
  'CNSGCBJMLLT8',
  'SGSGLCFVLL93',
  'SGSGLCJVLL6X',
]);
const BATCH_ID = 'product-optimization-active-four-sg-20261231-v1';
const OWNER_SUBJECT = 'local-owner-27896';
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_MODEL = 'deepseek-chat';
const DEEPSEEK_SECRET =
  'D:\\codex\\app-data\\tiktok-shop-platform\\secrets\\control-plane\\legacy-listing-workflow-20261217.dpapi';
const argv = process.argv.slice(2);

function optionValue(name, fallback = null) {
  const prefix = `--${name}=`;
  return argv.find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length) ?? fallback;
}

function checkedInteger(value, label, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} invalid`);
  }
  return parsed;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function readDeepSeekKey() {
  const script = [
    "$ErrorView='ConciseView'",
    'Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop',
    '$bytes=[IO.File]::ReadAllBytes($env:VAULT_TARGET)',
    '$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '$json=[Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json',
    '[Console]::Out.Write([string]$json.deepseek_key)',
  ].join(';');
  const result = spawnSync(
    'pwsh',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, VAULT_TARGET: DEEPSEEK_SECRET },
    },
  );
  const key = String(result.stdout || '').trim();
  if (result.status !== 0 || key.length < 16) {
    throw new Error('Existing DeepSeek credential unavailable');
  }
  return key;
}

async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const results = new Array(items.length);
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => run()),
  );
  return results;
}

async function ensureOwner(pool) {
  const existing = (await pool.query(
    `SELECT member_id::text
       FROM workflow_platform.member
      WHERE external_subject = $1
        AND active = true`,
    [OWNER_SUBJECT],
  )).rows[0];
  if (existing) return existing.member_id;
  const memberId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO workflow_platform.member (
         member_id, external_subject, display_name, member_role, active
     ) VALUES ($1, $2, 'System Owner', 'owner', true)`,
    [memberId, OWNER_SUBJECT],
  );
  return memberId;
}

function createAuthorizer(pool) {
  const profiles = new Map();
  const broker = {
    async getAccessToken({ accountId }) {
      const result = await getValidTokenForAccount(accountId);
      return {
        accessToken: result.token.access_token,
        expiresAtMs: Date.parse(result.expiresAtUtc),
        version: 1,
        refreshed: result.refreshed,
        degraded: Boolean(result.degraded),
      };
    },
    async handleUnauthorized({ accountId }) {
      const result = await getValidTokenForAccount(accountId, {
        force: true,
      });
      return {
        accessToken: result.token.access_token,
        expiresAtMs: Date.parse(result.expiresAtUtc),
        version: 2,
        refreshed: true,
        degraded: false,
      };
    },
  };
  return new TikTokControlPlaneAuthorizer({
    credentialBroker: broker,
    storeProfileResolver: async ({ storeCode }) => {
      if (profiles.has(storeCode)) return profiles.get(storeCode);
      const profile = await resolveAuthorizedShopProfile(pool, storeCode);
      if (profile) profiles.set(storeCode, profile);
      return profile;
    },
    appCredentialProvider: async () => getAppCredentials(),
    workerId: 'product-optimization-all',
  });
}

async function listActiveProducts(pool, storeCode) {
  const row = (await pool.query(
    `SELECT shop_id, region, shop_cipher, token_source
       FROM workflow_platform.shop_authorization_profile
      WHERE shop_code = $1
        AND credential_status = 'authorized'`,
    [storeCode],
  )).rows[0];
  if (!row) throw new Error(`Authorized shop missing: ${storeCode}`);
  const client = new TikTokShopClient({
    region: row.region,
    shopId: row.token_source === 'shop' ? row.shop_id : null,
  });
  const products = [];
  let pageToken = null;
  let pages = 0;
  do {
    const query = {
      shop_cipher: row.shop_cipher,
      page_size: 100,
    };
    if (pageToken) query.page_token = pageToken;
    const response = await client.request({
      source: 'product.optimization.inventory',
      endpoint: '/product/202502/products/search',
      method: 'POST',
      query,
      body: { status: 'ACTIVATE' },
      runId: crypto.randomUUID(),
    });
    const page = Array.isArray(response.payload.data?.products)
      ? response.payload.data.products
      : [];
    for (const product of page) {
      const id = String(product?.id ?? '');
      if (/^\d{1,30}$/.test(id) && !products.some((item) => item.id === id)) {
        products.push({
          id,
          title: typeof product.title === 'string' ? product.title : null,
          status: product.status ?? null,
        });
      }
    }
    pageToken = typeof response.payload.data?.next_page_token === 'string'
      && response.payload.data.next_page_token
      ? response.payload.data.next_page_token
      : null;
    pages += 1;
    if (pages > 10_000) throw new Error('Product pagination safety limit');
  } while (pageToken);
  return {
    shopId: row.shop_id,
    shopCode: storeCode,
    products,
    pages,
  };
}

function mergePlatformEvidence(evidence, diagnosis = null) {
  const title = [...(evidence.suggestions?.TITLE ?? [])];
  const description = [...(evidence.suggestions?.DESCRIPTION ?? [])];
  const seoWords = [...(evidence.seoWords ?? [])];
  for (const item of diagnosis?.diagnoses ?? []) {
    if (item?.field === 'TITLE' && Array.isArray(item.smartTexts)) {
      title.push(...item.smartTexts);
    }
    if (item?.field === 'DESCRIPTION' && Array.isArray(item.smartTexts)) {
      description.push(...item.smartTexts);
    }
    if (Array.isArray(item?.seoWords)) seoWords.push(...item.seoWords);
  }
  return {
    suggestions: { TITLE: title, DESCRIPTION: description },
    seoWords,
    diagnosis: diagnosis ?? evidence.diagnosis ?? null,
  };
}

function mergeEvidenceMaps(chunks) {
  const suggestion = new Map();
  const seo = new Map();
  const diagnosis = new Map();
  for (const chunk of chunks) {
    for (const item of chunk.suggestions.products) {
      suggestion.set(item.productId, item.suggestions);
    }
    for (const item of chunk.seo.products) {
      seo.set(item.productId, item.seoWords);
    }
    for (const item of chunk.diagnoses.products) {
      diagnosis.set(item.productId, item);
    }
  }
  return { suggestion, seo, diagnosis };
}

function gmvSignal(range) {
  const values = String(range ?? '').match(/\d+(?:\.\d+)?/gu) ?? [];
  const first = Number(values[0]);
  return Number.isFinite(first) && first > 0 ? first : 0;
}

async function buildBestsellerProfiles({
  api,
  storeCode,
  categoryIds,
  ownShopIds,
}) {
  const profiles = new Map();
  const date = new Date(Date.now() - 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  for (const categoryId of categoryIds) {
    let bestsellers;
    try {
      bestsellers = await api.getBestsellingProducts({
        storeCode,
        categoryId,
        date,
        timeSlot: '7D',
        currency: 'LOCAL',
      });
    } catch {
      profiles.set(categoryId, null);
      continue;
    }
    const references = bestsellers.products
      .filter((item) => (
        item.productId
        && item.name
        && item.shopId
        && !ownShopIds.has(item.shopId)
      ))
      .slice(0, 30)
      .map((item) => ({
        sourceRef: `tiktok-bestseller:${categoryId}:${item.productId}`,
        market: 'SG',
        categoryId,
        title: item.name,
        description: '',
        salesSignal: gmvSignal(item.gmvRange),
        rank: item.rank ?? 1_000_000,
        observedAt: `${bestsellers.date}T00:00:00.000+08:00`,
      }));
    if (references.length < 3) {
      profiles.set(categoryId, null);
      continue;
    }
    profiles.set(
      categoryId,
      buildExternalProductStyleProfile({
        references,
        market: 'SG',
        categoryId,
        signalType: 'tiktok-official-bestselling-7d',
      }),
    );
  }
  return profiles;
}

function safeGeneratedCandidate(productDetail, platform, referenceProfile) {
  if (!referenceProfile) return null;
  const title = String(productDetail.title ?? '').trim()
    .replace(/\s+/gu, ' ');
  const currentDescription = String(productDetail.description ?? '').trim();
  if (title.length < 1 || title.length > 255 || currentDescription.length < 1) {
    return null;
  }
  const escaped = (value) => value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
  const visible = currentDescription
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const titleAlreadyVisible = visible.toLowerCase()
    .includes(title.toLowerCase());
  const structuredDescription = [
    `<h2>${escaped(title)}</h2>`,
    currentDescription,
    ...(titleAlreadyVisible ? [] : [`<p>${escaped(title)}</p>`]),
  ].join('');
  if (structuredDescription.length > 10_000) return null;
  const titleWords = title
    .split(/[|,;:/()[\]{}]+|\s+/u)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2 && term.length <= 100);
  const ownCorpus = `${title} ${visible}`.toLowerCase();
  const referenceTerms = [
    ...(referenceProfile.title.keywordCandidates ?? []),
    ...(referenceProfile.title.phraseCandidates ?? []),
    ...(referenceProfile.description.keywordCandidates ?? []),
  ]
    .map((item) => item.term)
    .filter((term) => (
      typeof term === 'string'
      && term.length >= 3
      && ownCorpus.includes(term.toLowerCase())
    ));
  let styledTitle = title;
  for (const term of [...new Set(referenceTerms)]) {
    if (
      styledTitle.length >= 110
      || styledTitle.toLowerCase().includes(term.toLowerCase())
    ) {
      continue;
    }
    const next = `${styledTitle} ${term}`.trim();
    if (next.length <= 255) styledTitle = next;
  }
  const searchTerms = [...new Set([
    ...referenceTerms,
    ...(platform.seoWords ?? []),
    ...(title.length <= 100 ? [title] : []),
    ...titleWords,
  ])].slice(0, 15);
  return {
    titleCandidates: [styledTitle],
    descriptionCandidates: [structuredDescription],
    searchTerms,
  };
}

function plainText(value, maximum = 1800) {
  return String(value ?? '')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maximum);
}

async function generateDeepSeekCandidates(items, apiKey) {
  const payload = items.map((item) => ({
    product_id: item.productId,
    current_title: item.productDetail.title,
    current_description: plainText(item.productDetail.description),
    current_search_terms: item.productDetail.searchTerms,
    official_title_suggestions: item.platform.suggestions.TITLE.slice(0, 5),
    official_description_suggestions:
      item.platform.suggestions.DESCRIPTION.slice(0, 3).map(
        (value) => plainText(value, 1200),
      ),
    official_seo_words: item.platform.seoWords.slice(0, 30),
    external_bestseller_style: item.referenceProfile
      ? {
        sourceCount: item.referenceProfile.sourceCount,
        signalType: item.referenceProfile.evidence.signalType,
        title: item.referenceProfile.title,
        description: item.referenceProfile.description,
        compliance: item.referenceProfile.compliance,
      }
      : null,
  }));
  const body = {
    model: DEEPSEEK_MODEL,
    temperature: 0.35,
    max_tokens: 5000,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: [
          'You optimize TikTok Shop product listing copy for Singapore.',
          'Return strict JSON only: {"items":[{"product_id":"","title":"","description":"","search_terms":[]}]}.',
          'Process every input product_id exactly once.',
          'Use only facts explicitly present in current_title, current_description, or official suggestions.',
          'Never invent ingredients, materials, dimensions, certifications, warranties, origin, sales, discounts, medical effects, safety claims, or performance claims.',
          'No absolute claims, banned medical terms, contact details, URLs, emoji, or keyword stuffing.',
          'Keep the current language; if unclear use English.',
          'Title: preserve product identity and useful existing words, 25 to 120 characters.',
          'Description: valid safe HTML using p, ul, li, strong, and br only; 80 to 1800 visible characters; reorganize existing facts for clarity and conversion.',
          'Search terms: at most 10 short phrases, each must appear verbatim in the generated description, no trademark stuffing.',
          'When external_bestseller_style is present, follow its title length, keyword ordering and description section structure, but use only keywords supported by this product facts; never copy external product names, brands, or sentences.',
        ].join(' '),
      },
      {
        role: 'user',
        content: JSON.stringify({ products: payload }),
      },
    ],
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(DEEPSEEK_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
      const result = await response.json();
      const content = result?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('DeepSeek content missing');
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed?.items)) throw new Error('DeepSeek JSON invalid');
      return new Map(parsed.items
        .filter((item) => (
          typeof item?.product_id === 'string'
          && typeof item?.title === 'string'
          && typeof item?.description === 'string'
          && Array.isArray(item?.search_terms)
        ))
        .map((item) => [item.product_id, {
          titleCandidates: [item.title],
          descriptionCandidates: [item.description],
          searchTerms: item.search_terms.filter(
            (term) => typeof term === 'string',
          ),
        }]));
    } catch {
      if (attempt < 3) await sleep(attempt * 1000);
    }
  }
  throw new Error('DeepSeek batch generation failed');
}

async function prepareProduct({
  api,
  evidence,
  productId,
  storeCode,
}) {
  const detail = await api.getProductDetail({ storeCode, productId });
  let platform = mergePlatformEvidence({
    suggestions: evidence.suggestion.get(productId) ?? {
      TITLE: [],
      DESCRIPTION: [],
    },
    seoWords: evidence.seo.get(productId) ?? [],
    diagnosis: evidence.diagnosis.get(productId) ?? null,
  }, evidence.diagnosis.get(productId));
  let proposal = buildProductLinkOptimizationProposal({
    storeCode,
    region: 'SG',
    product: detail,
    platform,
  });
  if (!proposal.recommended.readyToPublish) {
    // The batch-level text model fills this after all products in the chunk
    // have been prepared.
  }
  return {
    storeCode,
    productId,
    productDetail: detail,
    platform,
    proposal,
    title: detail.title,
    changedFields: proposal.recommended.changedFields,
  };
}

async function main() {
  const execute = argv.includes('--execute');
  const userAuthorized = argv.includes('--user-authorized');
  if (execute && !userAuthorized) {
    throw new Error('Execution requires --user-authorized');
  }
  const limit = optionValue('limit')
    ? checkedInteger(optionValue('limit'), 'limit', 1, 10_000)
    : null;
  const concurrency = checkedInteger(
    optionValue('concurrency', '4'),
    'concurrency',
    1,
    8,
  );
  const selectedStores = optionValue('stores')
    ? optionValue('stores').split(',').map((value) => value.trim())
    : [...STORES];
  if (
    selectedStores.length === 0
    || selectedStores.some((value) => !STORES.includes(value))
  ) {
    throw new Error('stores selection invalid');
  }
  const pool = getPool();
  const deepSeekKey = readDeepSeekKey();
  const authorizer = createAuthorizer(pool);
  const api = new ProductOptimizationApiClient({
    authorizeRequest: authorizer.authorizeRequest.bind(authorizer),
  });
  const ownShopIds = new Set((await pool.query(
    `SELECT shop_id
       FROM workflow_platform.shop_authorization_profile
      WHERE shop_code = ANY($1::text[])
        AND credential_status = 'authorized'`,
    [selectedStores],
  )).rows.map((row) => row.shop_id));
  let ownerId = null;
  let requests = null;
  let runtime = null;
  if (execute) {
    ownerId = await ensureOwner(pool);
    requests = new WorkflowRequestService({ pool });
    const review = new OptimizationReviewService({ pool });
    const sender = new WorkflowOfficialToolSender({
      authorizeRequest: authorizer.authorizeRequest.bind(authorizer),
    });
    const readback = new WorkflowOfficialToolReadback({
      authorizeRequest: authorizer.authorizeRequest.bind(authorizer),
    });
    runtime = new WorkflowExecutionRuntime({
      requests,
      executors: createProductOptimizationExecutors({
        sender,
        readback,
        reviewRegistrar: review,
      }),
    });
  }
  const summary = {
    ok: true,
    mode: execute ? 'execute' : 'dry_run',
    batchId: BATCH_ID,
    stores: [],
    totalActiveProducts: 0,
    readyProducts: 0,
    noSafeCandidate: 0,
    created: 0,
    duplicates: 0,
    approvedAndQueued: 0,
    succeeded: 0,
    pendingReview: 0,
    blocked: 0,
    outcomeUnknown: 0,
    failures: [],
    modelCandidates: 0,
    localCandidates: 0,
    officialCandidates: 0,
    externalWrites: 0,
  };
  for (const storeCode of selectedStores) {
    const inventory = await listActiveProducts(pool, storeCode);
    const products = limit
      ? inventory.products.slice(0, limit)
      : inventory.products;
    const storeSummary = {
      shopCode: storeCode,
      shopId: inventory.shopId,
      activeProducts: inventory.products.length,
      processedProducts: products.length,
      readyProducts: 0,
      noSafeCandidate: 0,
      succeeded: 0,
      pendingReview: 0,
      blocked: 0,
      outcomeUnknown: 0,
      created: 0,
      duplicates: 0,
      failures: [],
      modelCandidates: 0,
      localCandidates: 0,
      officialCandidates: 0,
    };
    process.stderr.write(
      `${JSON.stringify({ progress: 'store_start', storeCode, active: inventory.products.length, processing: products.length })}\n`,
    );
    for (let start = 0; start < products.length; start += 20) {
      const chunk = products.slice(start, start + 20).map((item) => item.id);
      let combined;
      try {
        const [suggestions, seo, diagnoses] = await Promise.all([
          api.getTitleDescriptionSuggestions({
            storeCode,
            productIds: chunk,
          }),
          api.getSeoWords({ storeCode, productIds: chunk }),
          api.getProductDiagnoses({ storeCode, productIds: chunk }),
        ]);
        combined = mergeEvidenceMaps([{ suggestions, seo, diagnoses }]);
      } catch (error) {
        storeSummary.failures.push({
          stage: 'official_evidence',
          productIds: chunk,
          errorCode: error?.code ?? 'OFFICIAL_EVIDENCE_FAILED',
        });
        summary.failures.push(storeSummary.failures.at(-1));
        continue;
      }
      const evaluated = await mapLimit(chunk, concurrency, async (productId) => {
        try {
          const result = await prepareProduct({
            api,
            evidence: combined,
            productId,
            storeCode,
          });
          return { productId, ok: true, ...result };
        } catch (error) {
          return {
            productId,
            ok: false,
            errorCode: error?.code ?? 'PRODUCT_OPTIMIZATION_EVALUATION_FAILED',
          };
        }
      });
      const categoryIds = [...new Set(evaluated
        .filter((item) => item.ok && item.productDetail.levelOneCategoryId)
        .map((item) => item.productDetail.levelOneCategoryId))];
      let referenceProfiles;
      try {
        referenceProfiles = await buildBestsellerProfiles({
          api,
          storeCode,
          categoryIds,
          ownShopIds,
        });
      } catch (error) {
        storeSummary.failures.push({
          stage: 'official_bestseller_references',
          errorCode: error?.code ?? 'BESTSELLER_REFERENCE_FAILED',
        });
        referenceProfiles = new Map();
      }
      for (const item of evaluated) {
        item.referenceProfile = item.ok
          ? referenceProfiles.get(item.productDetail.levelOneCategoryId) ?? null
          : null;
      }
      const needsModel = evaluated.filter(
        (item) => item.ok && item.referenceProfile,
      );
      const modelMaps = await mapLimit(
        Array.from(
          { length: Math.ceil(needsModel.length / 5) },
          (_, index) => needsModel.slice(index * 5, index * 5 + 5),
        ),
        2,
        async (items) => {
          try {
            return {
              items,
              generated: await generateDeepSeekCandidates(
                items,
                deepSeekKey,
              ),
            };
          } catch {
            return { items, generated: new Map() };
          }
        },
      );
      const generatedByProduct = new Map();
      for (const group of modelMaps) {
        for (const item of group.items) {
          if (group.generated.has(item.productId)) {
            generatedByProduct.set(item.productId, {
              source: 'deepseek',
              value: group.generated.get(item.productId),
            });
          }
        }
      }
      for (const item of needsModel) {
        const generated = generatedByProduct.get(item.productId);
        if (generated) {
          item.proposal = buildProductLinkOptimizationProposal({
            storeCode,
            region: 'SG',
            product: item.productDetail,
            platform: item.platform,
            generated: generated.value,
            referenceProfile: item.referenceProfile,
          });
          item.changedFields = item.proposal.recommended.changedFields;
        }
        if (!item.proposal.recommended.readyToPublish) {
          const local = safeGeneratedCandidate(
            item.productDetail,
            item.platform,
            item.referenceProfile,
          );
          if (local) {
            item.proposal = buildProductLinkOptimizationProposal({
              storeCode,
              region: 'SG',
              product: item.productDetail,
              platform: item.platform,
              generated: local,
              referenceProfile: item.referenceProfile,
            });
            item.changedFields = item.proposal.recommended.changedFields;
            generatedByProduct.set(item.productId, {
              source: 'local_fallback',
              value: local,
            });
          }
        }
      }
      const ready = evaluated.filter(
        (item) => (
          item.ok
          && item.referenceProfile
          && item.proposal.recommended.readyToPublish
        ),
      );
      const unavailable = evaluated.filter(
        (item) => (
          !item.ok
          || !item.referenceProfile
          || !item.proposal.recommended.readyToPublish
        ),
      );
      storeSummary.readyProducts += ready.length;
      storeSummary.noSafeCandidate += unavailable.length;
      summary.readyProducts += ready.length;
      summary.noSafeCandidate += unavailable.length;
      for (const item of ready) {
        const source = generatedByProduct.get(item.productId)?.source;
        if (source === 'deepseek') {
          storeSummary.modelCandidates += 1;
          summary.modelCandidates += 1;
        } else if (source === 'local_fallback') {
          storeSummary.localCandidates += 1;
          summary.localCandidates += 1;
        } else {
          storeSummary.officialCandidates += 1;
          summary.officialCandidates += 1;
        }
      }
      for (const item of unavailable) {
        if (!item.ok) {
          storeSummary.failures.push({
            stage: 'evaluation',
            productId: item.productId,
            errorCode: item.errorCode,
          });
        }
      }
      if (!execute) continue;
      for (const item of ready) {
        const proposal = item.proposal;
        const plan = createProductOptimizationPublishPlan({
          proposal,
          productId: item.productId,
          storeCode,
        });
        const idempotencyKey = sha256Json({
          batchId: BATCH_ID,
          shopCode: storeCode,
          productId: item.productId,
          nodeCode: 'listing.optimization.publish',
        });
        const created = await requests.createRequest({
          request: {
            workflow_code: 'product_link_optimization',
            node_code: 'listing.optimization.publish',
            source: {
              kind: 'internal_command',
              source_ref: `${BATCH_ID}:${storeCode}:${item.productId}`,
              row_sha256: proposal.proposalSha256,
              mapping_version: 'product-optimization-all-v1',
            },
            rule_version: 'DEC-0023-v1',
            shop_code: storeCode,
            payload: proposal,
            idempotency_key: idempotencyKey,
          },
          actorId: ownerId,
          plan,
        });
        if (created.duplicate) {
          storeSummary.duplicates += 1;
          summary.duplicates += 1;
        } else {
          storeSummary.created += 1;
          summary.created += 1;
        }
        let current = await requests.getRequest(created.requestId);
        if (current.state === 'draft') {
          await requests.submitRequest({
            requestId: created.requestId,
            actorId: ownerId,
          });
          current = await requests.getRequest(created.requestId);
        }
        if (current.state === 'awaiting_approval') {
          await requests.approveAndQueue({
            requestId: created.requestId,
            approverId: ownerId,
          });
          summary.approvedAndQueued += 1;
          current = await requests.getRequest(created.requestId);
        }
        if (current.state === 'queued') {
          await sleep(260);
          const executed = await runtime.executeNext({
            workerId: 'product-optimization-all-owner',
          });
          if (!executed) {
            storeSummary.failures.push({
              stage: 'execution',
              productId: item.productId,
              errorCode: 'WORKFLOW_QUEUE_EMPTY',
            });
            continue;
          }
          const terminal = await requests.getRequest(executed.requestId);
          if (executed.state === 'succeeded') {
            storeSummary.succeeded += 1;
            summary.succeeded += 1;
            summary.externalWrites += 1;
            if (terminal.result?.platform_review_pending === true) {
              storeSummary.pendingReview += 1;
              summary.pendingReview += 1;
            }
          } else if (executed.state === 'blocked') {
            storeSummary.blocked += 1;
            summary.blocked += 1;
          } else {
            storeSummary.outcomeUnknown += 1;
            summary.outcomeUnknown += 1;
          }
        } else if (current.state === 'succeeded') {
          storeSummary.succeeded += 1;
          summary.succeeded += 1;
          if (current.result?.platform_review_pending === true) {
            storeSummary.pendingReview += 1;
            summary.pendingReview += 1;
          }
        } else if (current.state === 'blocked') {
          storeSummary.blocked += 1;
          summary.blocked += 1;
        } else if (current.state === 'outcome_unknown') {
          storeSummary.outcomeUnknown += 1;
          summary.outcomeUnknown += 1;
        }
      }
    }
    summary.totalActiveProducts += inventory.products.length;
    summary.stores.push(storeSummary);
    summary.failures.push(...storeSummary.failures);
    process.stderr.write(
      `${JSON.stringify({ progress: 'store_done', ...storeSummary })}\n`,
    );
  }
  summary.ok = summary.failures.length === 0;
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (!summary.ok) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closePool();
}
