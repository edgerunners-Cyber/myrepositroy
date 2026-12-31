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
  validateOptimizationDescription,
  validateOptimizationTitle,
} from '../workflow-platform/product-link-optimization.mjs';
import {
  buildExternalProductStyleProfile,
} from '../workflow-platform/external-product-references.mjs';
import {
  OptimizationReviewService,
} from '../workflow-platform/optimization-review-service.mjs';
import {
  OptimizationExperimentService,
  validateOptimizationRoundId,
} from '../workflow-platform/optimization-experiment-service.mjs';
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
const LEGACY_ROUND_ID = 'product-optimization-active-four-sg-20261231-v2';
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

function listingBodyFromProductDetail(productDetail) {
  return {
    save_mode: 'LISTING',
    ...(productDetail.title
      ? { title: productDetail.title }
      : {}),
    ...(productDetail.description
      ? { description: productDetail.description }
      : {}),
    ...(productDetail.searchTerms?.length
      ? { search_terms: productDetail.searchTerms }
      : {}),
  };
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
  persistProfile = null,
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
        salesSignal: gmvSignal(item.gmvRange),
        rank: item.rank ?? 1_000_000,
        observedAt: `${bestsellers.date}T00:00:00.000+08:00`,
      }));
    if (references.length < 3) {
      profiles.set(categoryId, null);
      continue;
    }
    try {
      const profile = buildExternalProductStyleProfile({
        references,
        market: 'SG',
        categoryId,
        signalType: 'tiktok-official-bestselling-7d',
      });
      const frozen = persistProfile
        ? await persistProfile({
          categoryId,
          profile,
          referenceDate: bestsellers.date,
          timeSlot: bestsellers.timeSlot,
          currency: bestsellers.currency,
          signalType: 'tiktok-official-bestselling-7d',
        })
        : {
          profile,
          snapshotId: null,
          duplicate: false,
          driftDetected: false,
        };
      profiles.set(categoryId, frozen);
    } catch {
      profiles.set(categoryId, null);
    }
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
  const ownWords = new Set(ownCorpus.match(/[a-z][a-z'-]{2,}/gu) ?? []);
  const referenceTerms = [
    ...(referenceProfile.title.keywordCandidates ?? []),
    ...(referenceProfile.title.phraseCandidates ?? []),
    ...(referenceProfile.description.keywordCandidates ?? []),
  ]
    .map((item) => item.term)
    .filter((term) => (
      typeof term === 'string'
      && term.length >= 3
      && (
        ownCorpus.includes(term.toLowerCase())
        || (term.match(/[a-z][a-z'-]{2,}/gu) ?? [])
          .every((word) => ownWords.has(word))
      )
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
  if (styledTitle === title) {
    const cleaned = title
      .replace(/[【】]/gu, ' ')
      .replace(/[（(]\s*([^)）]+?)\s*[)）]/gu, (_, inner) => (
        `, ${inner.replace(/\s*([+*])\s*/gu, ' $1 ')}`
      ))
      .replace(/\s+-\s+/gu, ', ')
      .replace(/\s+and\s+/giu, ', ')
      .replace(/([A-Za-z0-9)\]])\s+(\d+(?:\.\d+)?\s*(?:g|kg|ml|l|pcs|pieces|sheets|sets|boxes)\b)/iu, '$1, $2')
      .replace(/\s+/gu, ' ')
      .replace(/\s+,/gu, ',')
      .replace(/^[,\s]+|[,\s]+$/gu, '');
    if (cleaned !== title) styledTitle = cleaned;
  }
  const searchTerms = [...new Set([
    ...referenceTerms,
    ...(platform.seoWords ?? []),
    ...(title.length <= 100 ? [title] : []),
    ...titleWords,
  ])].slice(0, 15);
  return {
    titleCandidates: validateOptimizationTitle(styledTitle, 'SG').ok
      ? [styledTitle]
      : [],
    descriptionCandidates:
      validateOptimizationDescription(structuredDescription).ok
        ? [structuredDescription]
        : [],
    searchTerms,
    referenceProfileSha256: referenceProfile.profileSha256,
    generationMode: 'deterministic_style_blueprint',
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

const GENERIC_WORDS = new Set([
  'about', 'after', 'also', 'and', 'are', 'before', 'between', 'both',
  'can', 'daily', 'each', 'every', 'for', 'from', 'has', 'have', 'into',
  'its', 'made', 'more', 'most', 'not', 'only', 'other', 'our', 'out',
  'over', 'plus', 'same', 'such', 'than', 'that', 'the', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'use',
  'used', 'using', 'very', 'was', 'when', 'where', 'which', 'while',
  'with', 'without', 'you', 'your',
]);

function groundedGeneratedCandidate(item, generated) {
  if (
    !generated
    || !Array.isArray(generated.titleCandidates)
    || !Array.isArray(generated.descriptionCandidates)
  ) return null;
  const title = generated.titleCandidates[0];
  let description = generated.descriptionCandidates[0];
  if (typeof title !== 'string' || typeof description !== 'string') return null;
  const currentDescription = String(item.productDetail.description ?? '');
  const source = [
    item.productDetail.title,
    plainText(currentDescription, 10_000),
    ...(item.platform.suggestions?.TITLE ?? []),
    ...(item.platform.suggestions?.DESCRIPTION ?? []).map(
      (value) => plainText(value, 10_000),
    ),
    ...(item.platform.seoWords ?? []),
  ].join(' ');
  const sourceLower = source.toLowerCase();
  const sourceNumbers = new Set(source.match(/\d+(?:[.,]\d+)?/gu) ?? []);
  const sourceWords = new Set(sourceLower.match(/[a-z][a-z'-]{2,}/gu) ?? []);
  const grounded = (value) => {
    const lower = String(value).toLowerCase();
    const numbers = lower.match(/\d+(?:[.,]\d+)?/gu) ?? [];
    if (numbers.some((number) => !sourceNumbers.has(number))) return false;
    const words = lower.match(/[a-z][a-z'-]{2,}/gu) ?? [];
    return !words.some((word) => (
      word.length >= 4
      && !GENERIC_WORDS.has(word)
      && !sourceWords.has(word)
    ));
  };
  const groundedTitle = grounded(title);
  let groundedDescription = (
    !/<(?!(?:p|ul|ol|li|strong|em|br)\b)[a-z]/iu.test(description)
    && grounded(plainText(description, 10_000))
  );
  if (groundedDescription) {
    const images = currentDescription.match(/<img\b[^>]*>/giu) ?? [];
    description = description.replace(/<img\b[^>]*>/giu, '');
    if (images.length > 0) description += images.join('');
  } else {
    groundedDescription = false;
  }
  if (!groundedTitle && !groundedDescription) return null;
  return {
    titleCandidates: groundedTitle ? [title] : [],
    descriptionCandidates: groundedDescription ? [description] : [],
    searchTerms: generated.searchTerms.filter((term) => typeof term === 'string'),
    referenceProfileSha256: item.referenceProfile.profileSha256,
    generationMode: 'injected_copy_generator',
  };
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
      const byId = new Map(items.map((item) => [item.productId, item]));
      return new Map(parsed.items
        .filter((item) => (
          typeof item?.product_id === 'string'
          && typeof item?.title === 'string'
          && typeof item?.description === 'string'
          && Array.isArray(item?.search_terms)
        ))
        .map((item) => {
          const input = byId.get(item.product_id);
          if (!input) return null;
          const grounded = groundedGeneratedCandidate(input, {
            titleCandidates: [item.title],
            descriptionCandidates: [item.description],
            searchTerms: item.search_terms,
          });
          return grounded ? [item.product_id, grounded] : null;
        })
        .filter(Boolean));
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
  const roundId = validateOptimizationRoundId(
    optionValue('round-id', LEGACY_ROUND_ID),
  );
  const newRound = roundId !== LEGACY_ROUND_ID;
  const limit = optionValue('limit')
    ? checkedInteger(optionValue('limit'), 'limit', 1, 10_000)
    : null;
  const offset = checkedInteger(
    optionValue('offset', '0'),
    'offset',
    0,
    10_000,
  );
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
      WHERE credential_status = 'authorized'`,
  )).rows.map((row) => row.shop_id));
  const protectedProducts = new Set((await pool.query(
    `SELECT r.shop_code || ':' || (r.plan->'toolPlan'->>'productId') AS key
       FROM workflow_platform.request r
       LEFT JOIN workflow_platform.optimization_review review
         ON review.request_id = r.request_id
       LEFT JOIN workflow_platform.optimization_experiment experiment
         ON experiment.request_id = r.request_id
      WHERE r.workflow_code = 'product_link_optimization'
        AND (
          starts_with(r.source_ref, $1 || ':')
          OR r.state IN ('blocked', 'outcome_unknown')
          OR (
            experiment.request_id IS NOT NULL
            AND NOT (
              experiment.state = 'closed'
              AND experiment.outcome IN ('no_effect', 'worse')
            )
          )
          OR (
            review.state IN ('pending', 'published')
            AND experiment.request_id IS NULL
          )
        )`,
    [roundId],
  )).rows.map((row) => row.key));
  const experiments = new OptimizationExperimentService({ pool });
  const activeExperimentProducts = await experiments.activeProductKeys();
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
    roundId,
    newRound,
    stores: [],
    referenceSnapshotsFrozen: 0,
    referenceDriftDetected: 0,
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
    const availableProducts = inventory.products.filter(
      (item) => (
        !protectedProducts.has(`${storeCode}:${item.id}`)
        && !activeExperimentProducts.has(`${storeCode}:${item.id}`)
      ),
    );
    const products = availableProducts.slice(
      offset,
      limit === null ? undefined : offset + limit,
    );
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
      noSafeProducts: [],
      modelCandidates: 0,
      localCandidates: 0,
      officialCandidates: 0,
    };
    process.stderr.write(
      `${JSON.stringify({ progress: 'store_start', storeCode, active: inventory.products.length, processing: products.length })}\n`,
    );
    const referenceProfileCache = new Map();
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
            errorMessage: String(error?.message ?? 'evaluation failed')
              .replace(/\s+/gu, ' ')
              .slice(0, 220),
          };
        }
      });
      const categoryIds = [...new Set(evaluated
        .filter((item) => item.ok && item.productDetail.levelOneCategoryId)
        .map((item) => item.productDetail.levelOneCategoryId))];
      const missingCategoryIds = categoryIds.filter(
        (categoryId) => !referenceProfileCache.has(categoryId),
      );
      let fetchedReferenceProfiles = new Map();
      try {
        fetchedReferenceProfiles = await buildBestsellerProfiles({
          api,
          storeCode,
          categoryIds: missingCategoryIds,
          ownShopIds,
          persistProfile: execute
            ? async (snapshot) => {
              const frozen = await experiments.freezeReference({
                roundId,
                storeCode,
                market: 'SG',
                ...snapshot,
              });
              if (!frozen.duplicate) {
                summary.referenceSnapshotsFrozen += 1;
              }
              if (frozen.driftDetected) {
                summary.referenceDriftDetected += 1;
              }
              return frozen;
            }
            : null,
        });
      } catch (error) {
        storeSummary.failures.push({
          stage: 'official_bestseller_references',
          errorCode: error?.code ?? 'BESTSELLER_REFERENCE_FAILED',
          errorMessage: String(error?.message ?? 'bestseller failed')
            .replace(/\s+/gu, ' ')
            .slice(0, 220),
        });
        fetchedReferenceProfiles = new Map();
      }
      for (const categoryId of missingCategoryIds) {
        referenceProfileCache.set(
          categoryId,
          fetchedReferenceProfiles.get(categoryId) ?? null,
        );
      }
      const referenceProfiles = new Map(
        categoryIds.map((categoryId) => [
          categoryId,
          referenceProfileCache.get(categoryId) ?? null,
        ]),
      );
      for (const item of evaluated) {
        const reference = item.ok
          ? referenceProfiles.get(item.productDetail.levelOneCategoryId)
          : null;
        item.referenceProfile = reference?.profile ?? null;
        item.referenceSnapshotId = reference?.snapshotId ?? null;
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
          && (!execute || item.referenceSnapshotId)
          && item.proposal.recommended.readyToPublish
        ),
      );
      const unavailable = evaluated.filter(
        (item) => (
          !item.ok
          || !item.referenceProfile
          || (execute && !item.referenceSnapshotId)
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
        storeSummary.noSafeProducts.push({
          productId: item.productId,
          reasonCode: !item.ok
            ? item.errorCode
            : (!item.referenceProfile
              ? 'NO_EXTERNAL_BESTSELLER_REFERENCE'
              : (execute && !item.referenceSnapshotId
                ? 'ROUND_REFERENCE_SNAPSHOT_MISSING'
                : 'NO_SAFE_OPTIMIZATION_CANDIDATE')),
          changedFields: item.ok
            ? item.proposal.recommended.changedFields
            : [],
          rejectedReasons: item.ok
            ? [...new Set(
              (item.proposal.rejectedCandidates ?? [])
                .map((candidate) => candidate.reason)
                .filter(Boolean),
            )]
            : [],
        });
        if (!item.ok) {
          storeSummary.failures.push({
            stage: 'evaluation',
            productId: item.productId,
            errorCode: item.errorCode,
            errorMessage: item.errorMessage ?? null,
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
          roundId,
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
              source_ref: `${roundId}:${storeCode}:${item.productId}`,
              row_sha256: proposal.proposalSha256,
              mapping_version: 'product-optimization-all-v2',
            },
            rule_version: newRound ? 'DEC-0026-v1' : 'DEC-0023-v1',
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
        let experiment;
        try {
          experiment = await experiments.startExperiment({
            roundId,
            storeCode,
            productId: item.productId,
            requestId: created.requestId,
            snapshotId: item.referenceSnapshotId,
            proposalSha256: proposal.proposalSha256,
            beforeBody: listingBodyFromProductDetail(item.productDetail),
            proposedBody: plan.toolPlan.body,
          });
        } catch (error) {
          const failure = {
            stage: 'experiment_binding',
            productId: item.productId,
            errorCode: error?.code ?? error?.message
              ?? 'OPTIMIZATION_EXPERIMENT_BIND_FAILED',
          };
          storeSummary.failures.push(failure);
          summary.failures.push(failure);
          continue;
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
        const settleExperiment = async (requestState, result) => {
          try {
            if (requestState === 'blocked') {
              await experiments.markBlocked({
                experimentId: experiment.experimentId,
              });
            } else if (requestState === 'succeeded') {
              if (
                result?.publication_state === 'published'
                && result?.platform_review_pending !== true
              ) {
                await experiments.markMonitoring({
                  experimentId: experiment.experimentId,
                });
              } else {
                await experiments.markSubmitted({
                  experimentId: experiment.experimentId,
                });
              }
            } else if (
              requestState === 'outcome_unknown'
              && result?.send_kind === 'accepted'
              && result?.submission_state === 'accepted'
            ) {
              await experiments.markSubmitted({
                experimentId: experiment.experimentId,
              });
            }
          } catch (error) {
            const failure = {
              stage: 'experiment_state',
              productId: item.productId,
              errorCode: error?.code ?? error?.message
                ?? 'OPTIMIZATION_EXPERIMENT_STATE_FAILED',
            };
            storeSummary.failures.push(failure);
            summary.failures.push(failure);
          }
        };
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
            await settleExperiment('succeeded', terminal.result);
            storeSummary.succeeded += 1;
            summary.succeeded += 1;
            summary.externalWrites += 1;
            if (terminal.result?.platform_review_pending === true) {
              storeSummary.pendingReview += 1;
              summary.pendingReview += 1;
            }
          } else if (executed.state === 'blocked') {
            await settleExperiment('blocked', terminal.result);
            storeSummary.blocked += 1;
            summary.blocked += 1;
          } else {
            await settleExperiment('outcome_unknown', terminal.result);
            storeSummary.outcomeUnknown += 1;
            summary.outcomeUnknown += 1;
          }
        } else if (current.state === 'succeeded') {
          await settleExperiment('succeeded', current.result);
          storeSummary.succeeded += 1;
          summary.succeeded += 1;
          if (current.result?.platform_review_pending === true) {
            storeSummary.pendingReview += 1;
            summary.pendingReview += 1;
          }
        } else if (current.state === 'blocked') {
          await settleExperiment('blocked', current.result);
          storeSummary.blocked += 1;
          summary.blocked += 1;
        } else if (current.state === 'outcome_unknown') {
          await settleExperiment('outcome_unknown', current.result);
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
