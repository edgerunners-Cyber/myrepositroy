import { sha256Json } from './catalog.mjs';

export const EXTERNAL_REFERENCE_PROFILE_VERSION =
  'external-product-style-profile.v1';

const MARKET = /^[A-Z]{2}$/;
const CATEGORY_ID = /^\d{1,30}$/;
const SOURCE_REF = /^[A-Za-z0-9_.:-]{3,200}$/;
const FORBIDDEN_KEY =
  /(?:token|secret|password|cookie|authorization|email|phone|address|buyer|seller_name|credential)/i;
const BLOCKED_CLAIMS =
  /\b(?:best|number one|no\.?\s*1|top\s*1|100%\s*guaranteed|free shipping|guaranteed cure|cure|treat disease|medical grade|anti-cancer)\b|治愈|根治|抗癌|消炎|杀菌|疗效|全网最低|最好|第一|顶级|无效退款/iu;
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in',
  'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with',
  'you', 'your', 'our', 'we', 'can', 'will', 'new', 'product',
]);
const SECTION_PATTERNS = Object.freeze({
  features: /\b(?:features?|highlights?|benefits?)\b|特点|卖点/iu,
  usage: /\b(?:how to use|usage|directions?|steps?)\b|使用方法|用法/iu,
  ingredients: /\b(?:ingredients?|materials?|composition)\b|成分|材质/iu,
  suitableFor: /\b(?:suitable for|for who|perfect for)\b|适合/iu,
  package: /\b(?:package|in the box|includes?|what.s inside)\b|包装|包含/iu,
  faq: /\b(?:faq|questions?|q&a)\b|常见问题/iu,
  shipping: /\b(?:shipping|delivery)\b|物流|配送/iu,
  warranty: /\b(?:warranty|guarantee|after.sale)\b|质保|售后/iu,
});

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function checkedText(value, code, maximum) {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(code);
  }
  return value.trim();
}

function checkedKeys(value, allowed, code) {
  if (!plainObject(value) || Object.keys(value).some((key) => (
    !allowed.includes(key) || FORBIDDEN_KEY.test(key)
  ))) {
    throw new Error(code);
  }
  return value;
}

function visibleText(value) {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, ' ')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function words(value) {
  return value
    .toLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu)
    ?.filter((word) => !STOP_WORDS.has(word))
    ?? [];
}

function countTerms(references, field) {
  const counts = new Map();
  for (const reference of references) {
    const text = visibleText(reference[field] ?? '');
    const tokens = words(text).slice(0, 80);
    const seen = new Set();
    for (const token of tokens) {
      if (!seen.has(token)) {
        counts.set(token, (counts.get(token) ?? 0) + 1);
        seen.add(token);
      }
    }
    for (let index = 1; index < tokens.length && index < 40; index += 1) {
      const phrase = `${tokens[index - 1]} ${tokens[index]}`;
      if (!seen.has(phrase)) {
        counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
        seen.add(phrase);
      }
    }
  }
  return counts;
}

function rankedTerms(counts, minimumCount, limit) {
  return [...counts.entries()]
    .filter(([term, count]) => (
      count >= minimumCount
      && !BLOCKED_CLAIMS.test(term)
      && term.length <= 80
    ))
    .sort((left, right) => (
      right[1] - left[1] || left[0].localeCompare(right[0])
    ))
    .slice(0, limit)
    .map(([term, count]) => ({ term, referenceCount: count }));
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

function normalizedReference(reference, index) {
  const checked = checkedKeys(reference, [
    'sourceRef',
    'market',
    'categoryId',
    'title',
    'description',
    'salesSignal',
    'rank',
    'observedAt',
  ], 'EXTERNAL_REFERENCE_INVALID');
  const sourceRef = checkedText(
    checked.sourceRef,
    'EXTERNAL_REFERENCE_SOURCE_INVALID',
    200,
  );
  if (!SOURCE_REF.test(sourceRef)) {
    throw new Error('EXTERNAL_REFERENCE_SOURCE_INVALID');
  }
  const market = checkedText(
    checked.market,
    'EXTERNAL_REFERENCE_MARKET_INVALID',
    2,
  );
  if (!MARKET.test(market)) {
    throw new Error('EXTERNAL_REFERENCE_MARKET_INVALID');
  }
  const categoryId = checkedText(
    checked.categoryId,
    'EXTERNAL_REFERENCE_CATEGORY_INVALID',
    30,
  );
  if (!CATEGORY_ID.test(categoryId)) {
    throw new Error('EXTERNAL_REFERENCE_CATEGORY_INVALID');
  }
  const title = checkedText(
    checked.title,
    'EXTERNAL_REFERENCE_TITLE_INVALID',
    500,
  );
  const description = checked.description === undefined
    ? ''
    : checkedText(
      checked.description,
      'EXTERNAL_REFERENCE_DESCRIPTION_INVALID',
      20_000,
    );
  const salesSignal = Number.isFinite(checked.salesSignal)
    ? Math.max(0, checked.salesSignal)
    : 0;
  const rank = Number.isSafeInteger(checked.rank) && checked.rank > 0
    ? checked.rank
    : 1_000_000;
  const observedAt = typeof checked.observedAt === 'string'
    && Number.isFinite(Date.parse(checked.observedAt))
    ? new Date(checked.observedAt).toISOString()
    : null;
  return {
    sourceRef,
    market,
    categoryId,
    title,
    description,
    salesSignal,
    rank,
    observedAt,
    index,
  };
}

export function normalizeExternalReferenceRows(rows) {
  if (!Array.isArray(rows) || rows.length < 3 || rows.length > 50) {
    throw new Error('EXTERNAL_REFERENCE_ROW_COUNT_INVALID');
  }
  const references = rows.map((row, index) => {
    if (!plainObject(row)) {
      throw new Error('EXTERNAL_REFERENCE_ROW_INVALID');
    }
    const allowed = new Set([
      'source_ref',
      'market',
      'category_id',
      'title',
      'description',
      'sales_signal',
      'rank',
      'observed_at',
    ]);
    if (Object.keys(row).some((key) => (
      !allowed.has(key) || FORBIDDEN_KEY.test(key)
    ))) {
      throw new Error('EXTERNAL_REFERENCE_ROW_INVALID');
    }
    const normalized = normalizedReference({
      sourceRef: row.source_ref,
      market: row.market,
      categoryId: row.category_id,
      title: row.title,
      description: row.description,
      salesSignal: row.sales_signal,
      rank: row.rank,
      observedAt: row.observed_at,
    }, index);
    return {
      sourceRef: normalized.sourceRef,
      market: normalized.market,
      categoryId: normalized.categoryId,
      title: normalized.title,
      description: normalized.description,
      salesSignal: normalized.salesSignal,
      rank: normalized.rank,
      observedAt: normalized.observedAt,
    };
  });
  const sourceRefs = new Set(
    references.map((reference) => reference.sourceRef),
  );
  if (sourceRefs.size !== references.length) {
    throw new Error('EXTERNAL_REFERENCE_SOURCE_DUPLICATE');
  }
  return references;
}

export function buildExternalProductStyleProfile({
  references,
  market,
  categoryId,
  signalType = 'operator_supplied_unverified',
}) {
  if (
    !Array.isArray(references)
    || references.length < 3
    || references.length > 50
    || typeof market !== 'string'
    || !MARKET.test(market)
    || typeof categoryId !== 'string'
    || !CATEGORY_ID.test(categoryId)
    || typeof signalType !== 'string'
    || !SOURCE_REF.test(signalType)
  ) {
    throw new Error('EXTERNAL_REFERENCE_COLLECTION_INVALID');
  }
  const normalized = references.map(normalizedReference);
  const sources = new Set(normalized.map((reference) => reference.sourceRef));
  if (sources.size !== normalized.length) {
    throw new Error('EXTERNAL_REFERENCE_SOURCE_DUPLICATE');
  }
  if (normalized.some((reference) => (
    reference.market !== market || reference.categoryId !== categoryId
  ))) {
    throw new Error('EXTERNAL_REFERENCE_SCOPE_MISMATCH');
  }
  normalized.sort((left, right) => (
    right.salesSignal - left.salesSignal
    || left.rank - right.rank
    || left.sourceRef.localeCompare(right.sourceRef)
  ));
  const retained = normalized.slice(0, 30);
  const titles = retained.map((reference) => reference.title);
  const titleCounts = countTerms(retained, 'title');
  const descriptionCounts = countTerms(retained, 'description');
  const titleKeywords = rankedTerms(titleCounts, 2, 20);
  const titlePhrases = rankedTerms(titleCounts, 2, 15)
    .filter((item) => item.term.includes(' '));
  const descriptionKeywords = rankedTerms(descriptionCounts, 2, 25);
  const descriptionPhrases = rankedTerms(descriptionCounts, 2, 20)
    .filter((item) => item.term.includes(' '));
  const sectionFrequency = {};
  for (const [section, pattern] of Object.entries(SECTION_PATTERNS)) {
    sectionFrequency[section] = retained.filter(
      (reference) => pattern.test(visibleText(reference.description)),
    ).length;
  }
  const bulletCounts = retained.map((reference) => (
    (reference.description.match(/<li\b|(?:^|\n)\s*[-•]|\b\d+\.\s/giu) ?? [])
      .length
  ));
  const paragraphs = retained.map((reference) => (
    reference.description.split(/<p\b|<\/p>|\n+/iu)
      .filter((part) => visibleText(part)).length
  ));
  const blockedClaimReferences = retained.filter((reference) => (
    BLOCKED_CLAIMS.test(`${reference.title} ${visibleText(reference.description)}`)
  )).length;
  const profile = {
    schemaVersion: EXTERNAL_REFERENCE_PROFILE_VERSION,
    market,
    categoryId,
    sourceCount: retained.length,
    rawReferenceTextRetained: false,
    evidence: {
      signalType,
      observedAtRange: {
        earliest: retained.map((item) => item.observedAt)
          .filter(Boolean).sort()[0] ?? null,
        latest: retained.map((item) => item.observedAt)
          .filter(Boolean).sort().at(-1) ?? null,
      },
      sourceRefsSha256: sha256Json(
        retained.map((item) => item.sourceRef).sort(),
      ),
    },
    title: {
      averageLength: Math.round(
        titles.reduce((sum, title) => sum + title.length, 0) / titles.length,
      ),
      medianLength: median(titles.map((title) => title.length)),
      keywordCandidates: titleKeywords,
      phraseCandidates: titlePhrases,
      numericSpecReferenceCount: retained.filter(
        (reference) => /\d/u.test(reference.title),
      ).length,
    },
    description: {
      averageParagraphs: Math.round(
        paragraphs.reduce((sum, count) => sum + count, 0) / paragraphs.length,
      ),
      averageBulletCount: Math.round(
        bulletCounts.reduce((sum, count) => sum + count, 0) / bulletCounts.length,
      ),
      keywordCandidates: descriptionKeywords,
      phraseCandidates: descriptionPhrases,
      sectionFrequency,
    },
    compliance: {
      blockedClaimReferences,
      instruction: 'Reuse structure and shared factual keywords only; never copy sentences, brands, images or unsupported claims.',
    },
  };
  profile.profileSha256 = sha256Json(profile);
  return profile;
}

function productTruthText(productTruth) {
  if (
    !plainObject(productTruth)
    || typeof productTruth.productName !== 'string'
    || !Array.isArray(productTruth.verifiedFacts)
    || productTruth.verifiedFacts.length < 1
  ) {
    throw new Error('OPTIMIZATION_PRODUCT_TRUTH_INVALID');
  }
  const facts = productTruth.verifiedFacts
    .map((fact) => checkedText(
      fact,
      'OPTIMIZATION_PRODUCT_TRUTH_INVALID',
      300,
    ));
  return {
    productName: checkedText(
      productTruth.productName,
      'OPTIMIZATION_PRODUCT_TRUTH_INVALID',
      255,
    ),
    verifiedFacts: facts,
    corpus: `${productTruth.productName} ${facts.join(' ')}`.toLowerCase(),
  };
}

export function buildReferenceInspiredGenerationRequest({
  productTruth,
  referenceProfile,
}) {
  if (
    !plainObject(referenceProfile)
    || referenceProfile.schemaVersion !== EXTERNAL_REFERENCE_PROFILE_VERSION
    || referenceProfile.rawReferenceTextRetained !== false
    || typeof referenceProfile.profileSha256 !== 'string'
  ) {
    throw new Error('EXTERNAL_REFERENCE_PROFILE_INVALID');
  }
  const truth = productTruthText(productTruth);
  return deepFreeze({
    task: 'Create compliant product title and description candidates from a style profile and verified product facts only.',
    constraints: {
      copyVerbatimSentences: false,
      copyBrands: false,
      addUnsupportedClaims: false,
      titleMustContainProductIdentity: true,
      searchTermsMustAppearInDescription: true,
      outputShape: {
        titleCandidates: ['string'],
        descriptionCandidates: ['HTML string'],
        searchTerms: ['string'],
      },
    },
    productTruth: {
      productName: truth.productName,
      verifiedFacts: truth.verifiedFacts,
    },
    styleBlueprint: referenceProfile,
  });
}

export function createDeterministicReferenceCandidates({
  productTruth,
  referenceProfile,
}) {
  const request = buildReferenceInspiredGenerationRequest({
    productTruth,
    referenceProfile,
  });
  const truth = productTruthText(productTruth);
  const titleKeywords = referenceProfile.title.keywordCandidates
    .map((item) => item.term)
    .filter((term) => truth.corpus.includes(term));
  const descriptionKeywords = referenceProfile.description.keywordCandidates
    .map((item) => item.term)
    .filter((term) => truth.corpus.includes(term));
  const titleParts = [truth.productName];
  for (const keyword of titleKeywords) {
    const candidate = `${titleParts.join(' ')} ${keyword}`.trim();
    if (candidate.length > 255) break;
    if (!titleParts.some((part) => (
      part.toLowerCase().includes(keyword.toLowerCase())
    ))) {
      titleParts.push(keyword);
    }
    if (titleParts.join(' ').length >= 80) break;
  }
  let title = titleParts.join(' ');
  if (title.length < 25) {
    for (const fact of truth.verifiedFacts.slice(0, 3)) {
      const next = `${title} ${fact}`.trim();
      if (next.length > 255) break;
      title = next;
      if (title.length >= 25) break;
    }
  }
  const facts = truth.verifiedFacts
    .slice(0, 5)
    .map((fact) => `<li>${fact.replace(/[<>&]/gu, (char) => ({
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
    })[char])}</li>`)
    .join('');
  const description = [
    `<p>${truth.productName}</p>`,
    `<ul>${facts}</ul>`,
  ].join('');
  const searchTerms = [...new Set([
    ...titleKeywords,
    ...descriptionKeywords,
  ])].filter((term) => description.toLowerCase().includes(term));
  return {
    titleCandidates: [title],
    descriptionCandidates: [description],
    searchTerms,
    referenceProfileSha256: referenceProfile.profileSha256,
    generationMode: 'deterministic_style_blueprint',
    requestShape: request.constraints.outputShape,
  };
}

export async function generateReferenceInspiredCandidates({
  productTruth,
  referenceProfile,
  generator,
}) {
  if (typeof generator !== 'function') {
    throw new Error('EXTERNAL_REFERENCE_GENERATOR_REQUIRED');
  }
  const request = buildReferenceInspiredGenerationRequest({
    productTruth,
    referenceProfile,
  });
  let generated;
  try {
    generated = await generator(request);
  } catch {
    throw new Error('EXTERNAL_REFERENCE_GENERATION_FAILED');
  }
  if (
    !plainObject(generated)
    || Object.keys(generated).some((key) => ![
      'titleCandidates',
      'descriptionCandidates',
      'searchTerms',
    ].includes(key))
    || !Array.isArray(generated.titleCandidates)
    || !Array.isArray(generated.descriptionCandidates)
    || !Array.isArray(generated.searchTerms)
    || generated.titleCandidates.length > 5
    || generated.descriptionCandidates.length > 5
    || generated.searchTerms.length > 30
    || generated.titleCandidates.some((item) => (
      typeof item !== 'string' || item.length > 300
    ))
    || generated.descriptionCandidates.some((item) => (
      typeof item !== 'string' || item.length > 10_000
    ))
    || generated.searchTerms.some((item) => (
      typeof item !== 'string' || item.length > 100
    ))
  ) {
    throw new Error('EXTERNAL_REFERENCE_GENERATION_INVALID');
  }
  return {
    titleCandidates: [...generated.titleCandidates],
    descriptionCandidates: [...generated.descriptionCandidates],
    searchTerms: [...generated.searchTerms],
    referenceProfileSha256: referenceProfile.profileSha256,
    generationMode: 'injected_copy_generator',
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
