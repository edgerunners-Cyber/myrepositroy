import { sha256Json } from './catalog.mjs';

export const PRODUCT_OPTIMIZATION_TOOL_NAME =
  'tiktok.product.listing_optimization.update';
export const PRODUCT_OPTIMIZATION_PROPOSAL_VERSION =
  'product-link-optimization-proposal.v1';

const PRODUCT_ID = /^\d{1,30}$/;
const STORE_CODE = /^[A-Z0-9]{8,32}$/;
const TITLE_MIN_REGIONS = new Set([
  'AU', 'CA', 'DE', 'ES', 'FR', 'IE', 'IT', 'JP', 'NZ', 'UK', 'US',
]);
const TITLE_300_REGIONS = new Set(['BR', 'MX']);
const UNSAFE_DESCRIPTION =
  /<(?:script|iframe|object|embed|form|input|meta|link|svg)\b|on[a-z]+\s*=|javascript\s*:/iu;
const HARD_BANNED = [
  '治愈',
  '根治',
  '抗癌',
  '消炎',
  '杀菌',
  '治疗',
  '药用',
  '疗效',
  '处方',
  '100%治愈',
  '无效退款',
  'cure',
  'treat disease',
  'anti-cancer',
  'medical grade',
];

function hasHardBannedClaim(text) {
  const lower = String(text).toLowerCase();
  return HARD_BANNED.some((word) => {
    const normalized = word.toLowerCase();
    if (!/^[a-z][a-z ]*$/u.test(normalized)) {
      return lower.includes(normalized);
    }
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(
      `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`,
      'u',
    ).test(lower);
  });
}

function plainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value);
}

function uniqueStrings(values) {
  const seen = new Set();
  const output = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    const key = text.toLocaleLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    output.push(text);
  }
  return output;
}

function titleBounds(region) {
  const normalized = String(region ?? '').toUpperCase();
  if (TITLE_300_REGIONS.has(normalized)) {
    return { minimum: 1, maximum: 300 };
  }
  if (TITLE_MIN_REGIONS.has(normalized)) {
    return { minimum: 1, maximum: 255 };
  }
  return { minimum: 25, maximum: 255 };
}

export function validateOptimizationTitle(value, region) {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'title_not_text' };
  }
  const title = value.trim();
  const bounds = titleBounds(region);
  if (title.length < bounds.minimum || title.length > bounds.maximum) {
    return { ok: false, reason: 'title_length_invalid' };
  }
  if (
    /[\u0000-\u001f\u007f]/u.test(title)
    || /&(?:lt|gt|amp|quot|#\d+);/iu.test(title)
    || /\p{Extended_Pictographic}/u.test(title)
  ) {
    return { ok: false, reason: 'title_characters_invalid' };
  }
  if (!/[\p{L}\p{N}]/u.test(title)) {
    return { ok: false, reason: 'title_symbols_only' };
  }
  let repeated = 1;
  for (let index = 1; index < title.length; index += 1) {
    repeated = title[index] === title[index - 1] ? repeated + 1 : 1;
    if (repeated > 9) {
      return { ok: false, reason: 'title_repetition_invalid' };
    }
  }
  const lower = title.toLowerCase();
  if (hasHardBannedClaim(lower)) {
    return { ok: false, reason: 'title_banned_claim' };
  }
  return { ok: true, value: title };
}

export function validateOptimizationDescription(value) {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'description_not_text' };
  }
  const description = value.trim();
  if (
    description.length < 1
    || description.length > 10_000
    || /[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(
      description,
    )
  ) {
    return { ok: false, reason: 'description_length_or_characters_invalid' };
  }
  if (UNSAFE_DESCRIPTION.test(description)) {
    return { ok: false, reason: 'description_unsafe_html' };
  }
  const visible = description.replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!visible) {
    return { ok: false, reason: 'description_empty' };
  }
  const lower = visible.toLowerCase();
  if (hasHardBannedClaim(lower)) {
    return { ok: false, reason: 'description_banned_claim' };
  }
  return { ok: true, value: description };
}

function descriptionText(html) {
  return html
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/\s+/gu, ' ')
    .toLowerCase();
}

function redactSignedUrls(value) {
  return String(value ?? '').replace(
    /https?:\/\/[^\s"'<>]+/giu,
    '[redacted-url]',
  );
}

function safeSearchTerms(values, description) {
  const visible = descriptionText(description);
  const accepted = [];
  let characters = 0;
  for (const term of uniqueStrings(values)) {
    if (
      term.length > 100
      || /[\u0000-\u001f\u007f]/u.test(term)
      || !visible.includes(term.toLowerCase())
      || accepted.length >= 15
      || characters + term.length > 250
    ) {
      continue;
    }
    accepted.push(term);
    characters += term.length;
  }
  return accepted;
}

function platformValues(platform) {
  const suggestions = plainObject(platform?.suggestions)
    ? platform.suggestions
    : {};
  return {
    titles: Array.isArray(suggestions.TITLE) ? suggestions.TITLE : [],
    descriptions: Array.isArray(suggestions.DESCRIPTION)
      ? suggestions.DESCRIPTION
      : [],
    seoWords: Array.isArray(platform?.seoWords) ? platform.seoWords : [],
    diagnosis: plainObject(platform?.diagnosis) ? platform.diagnosis : null,
  };
}

function generatedValues(generated) {
  if (!plainObject(generated)) {
    return {
      titles: [],
      descriptions: [],
      searchTerms: [],
      referenceProfileSha256: null,
    };
  }
  return {
    titles: Array.isArray(generated.titleCandidates)
      ? generated.titleCandidates
      : [],
    descriptions: Array.isArray(generated.descriptionCandidates)
      ? generated.descriptionCandidates
      : [],
    searchTerms: Array.isArray(generated.searchTerms)
      ? generated.searchTerms
      : [],
    referenceProfileSha256: typeof generated.referenceProfileSha256 === 'string'
      ? generated.referenceProfileSha256
      : null,
  };
}

function scoredTitleCandidates({
  current,
  platform,
  generated,
  region,
  seoWords,
  preferredGenerated,
}) {
  const rejected = [];
  const candidates = [];
  const inputs = [
    ...generated.titles.map((text) => ({
      text,
      source: preferredGenerated ? 'reference_generator' : 'local_generator',
    })),
    ...platform.titles.map((text) => ({ text, source: 'platform_ai' })),
  ];
  const seen = new Set();
  for (const candidate of inputs) {
    const checked = validateOptimizationTitle(candidate.text, region);
    if (!checked.ok) {
      rejected.push({ field: 'TITLE', source: candidate.source, reason: checked.reason });
      continue;
    }
    const key = checked.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const lower = key;
    const seoMatches = uniqueStrings(seoWords).filter(
      (word) => lower.includes(word.toLowerCase()),
    ).length;
    const score = (
      (candidate.source === 'reference_generator'
        ? 30
        : (candidate.source === 'platform_ai' ? 20 : 10))
      + Math.min(seoMatches, 10) * 3
      + (checked.value.length >= 40 ? 5 : 0)
      + (checked.value !== current ? 2 : 0)
    );
    candidates.push({
      candidateId: sha256Json({ field: 'TITLE', text: checked.value }),
      text: checked.value,
      source: candidate.source,
      changed: checked.value !== current,
      seoMatches,
      score,
    });
  }
  candidates.sort((left, right) => (
    right.score - left.score || left.text.localeCompare(right.text)
  ));
  return { candidates, rejected };
}

function scoredDescriptionCandidates({
  current,
  platform,
  generated,
  preferredGenerated,
}) {
  const rejected = [];
  const candidates = [];
  const inputs = [
    ...generated.descriptions.map((text) => ({
      text,
      source: preferredGenerated ? 'reference_generator' : 'local_generator',
    })),
    ...platform.descriptions.map((text) => ({ text, source: 'platform_ai' })),
  ];
  const seen = new Set();
  for (const candidate of inputs) {
    const checked = validateOptimizationDescription(candidate.text);
    if (!checked.ok) {
      rejected.push({
        field: 'DESCRIPTION',
        source: candidate.source,
        reason: checked.reason,
      });
      continue;
    }
    const key = checked.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const visibleLength = descriptionText(checked.value).length;
    const score = (
      (candidate.source === 'reference_generator'
        ? 30
        : (candidate.source === 'platform_ai' ? 20 : 10))
      + (visibleLength >= 300 ? 10 : 0)
      + Math.min(Math.floor(visibleLength / 300), 5)
      + (checked.value !== current ? 2 : 0)
    );
    candidates.push({
      candidateId: sha256Json({ field: 'DESCRIPTION', text: checked.value }),
      text: checked.value,
      source: candidate.source,
      changed: checked.value !== current,
      visibleLength,
      score,
    });
  }
  candidates.sort((left, right) => (
    right.score - left.score || left.text.localeCompare(right.text)
  ));
  return { candidates, rejected };
}

export function buildProductLinkOptimizationProposal({
  storeCode,
  region,
  product,
  platform = {},
  generated = null,
  referenceProfile = null,
}) {
  if (typeof storeCode !== 'string' || !STORE_CODE.test(storeCode)) {
    throw new Error('PRODUCT_OPTIMIZATION_STORE_INVALID');
  }
  if (
    !plainObject(product)
    || typeof product.productId !== 'string'
    || !PRODUCT_ID.test(product.productId)
    || product.status !== 'ACTIVATE'
  ) {
    throw new Error('PRODUCT_OPTIMIZATION_REQUIRES_LIVE_PRODUCT');
  }
  const currentTitleRaw = typeof product.title === 'string'
    ? product.title.trim()
    : '';
  const currentDescriptionRaw = typeof product.description === 'string'
    ? product.description.trim()
    : '';
  if (
    currentTitleRaw.length > 300
    || currentDescriptionRaw.length > 10_000
  ) {
    throw new Error('PRODUCT_OPTIMIZATION_CURRENT_TEXT_INVALID');
  }
  const currentTitleCheck = validateOptimizationTitle(currentTitleRaw, region);
  const currentDescriptionCheck = validateOptimizationDescription(
    currentDescriptionRaw,
  );
  const current = {
    title: redactSignedUrls(
      currentTitleCheck.ok ? currentTitleCheck.value : currentTitleRaw,
    ),
    description: currentDescriptionCheck.ok
      ? redactSignedUrls(currentDescriptionCheck.value)
      : redactSignedUrls(currentDescriptionRaw),
    descriptionSha256: sha256Json({ description: currentDescriptionRaw }),
    descriptionImageCount: (
      currentDescriptionRaw.match(/<img\b/giu) ?? []
    ).length,
    searchTerms: uniqueStrings(
      Array.isArray(product.searchTerms) ? product.searchTerms : [],
    ),
  };
  let referenceStyle = null;
  if (referenceProfile !== null) {
    if (
      !plainObject(referenceProfile)
      || referenceProfile.schemaVersion !== 'external-product-style-profile.v1'
      || referenceProfile.rawReferenceTextRetained !== false
      || typeof referenceProfile.profileSha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(referenceProfile.profileSha256)
    ) {
      throw new Error('PRODUCT_OPTIMIZATION_REFERENCE_PROFILE_INVALID');
    }
    referenceStyle = {
      schemaVersion: referenceProfile.schemaVersion,
      profileSha256: referenceProfile.profileSha256,
      sourceCount: referenceProfile.sourceCount,
      market: referenceProfile.market,
      categoryId: referenceProfile.categoryId,
      signalType: referenceProfile.evidence?.signalType ?? null,
      rawReferenceTextRetained: false,
    };
  }
  const p = platformValues(platform);
  const g = generatedValues(generated);
  if (
    g.referenceProfileSha256 !== null
    && g.referenceProfileSha256 !== referenceStyle?.profileSha256
  ) {
    throw new Error('PRODUCT_OPTIMIZATION_GENERATION_REFERENCE_MISMATCH');
  }
  const preferredGenerated = g.referenceProfileSha256 !== null;
  const seoWords = uniqueStrings([
    ...p.seoWords,
    ...g.searchTerms,
  ]);
  const titles = scoredTitleCandidates({
    current: current.title,
    platform: p,
    generated: g,
    region,
    seoWords,
    preferredGenerated,
  });
  const descriptions = scoredDescriptionCandidates({
    current: current.description,
    platform: p,
    generated: g,
    preferredGenerated,
  });
  const recommendedTitle = titles.candidates[0]?.text ?? current.title;
  const recommendedDescription =
    descriptions.candidates[0]?.text ?? current.description;
  const searchTermsSupported = String(region).toUpperCase() !== 'SG';
  const recommendedSearchTerms = searchTermsSupported
    ? safeSearchTerms(
      seoWords,
      recommendedDescription,
    )
    : current.searchTerms;
  const searchTermsChanged =
    searchTermsSupported
    &&
    recommendedSearchTerms.join('\u0000')
    !== current.searchTerms.join('\u0000')
    && recommendedSearchTerms.length > 0;
  const changedFields = [
    ...(recommendedTitle !== current.title ? ['title'] : []),
    ...(recommendedDescription !== current.description ? ['description'] : []),
    ...(searchTermsChanged ? ['search_terms'] : []),
  ];
  const proposal = {
    schemaVersion: PRODUCT_OPTIMIZATION_PROPOSAL_VERSION,
    storeCode,
    region: String(region).toUpperCase(),
    productId: product.productId,
    current,
    titleCandidates: titles.candidates,
    descriptionCandidates: descriptions.candidates,
    rejectedCandidates: [...titles.rejected, ...descriptions.rejected],
    diagnosis: p.diagnosis,
    referenceStyle,
    recommended: {
      title: recommendedTitle,
      description: recommendedDescription,
      searchTerms: recommendedSearchTerms,
      changedFields,
      readyToPublish: changedFields.length > 0,
    },
    platformEvidence: {
      titleSuggestionCount: p.titles.length,
      descriptionSuggestionCount: p.descriptions.length,
      seoWordCount: p.seoWords.length,
    },
    externalWrites: 0,
  };
  proposal.proposalSha256 = sha256Json({
    schemaVersion: proposal.schemaVersion,
    storeCode: proposal.storeCode,
    productId: proposal.productId,
    current: proposal.current,
    recommended: proposal.recommended,
    referenceProfileSha256: proposal.referenceStyle?.profileSha256 ?? null,
  });
  return proposal;
}

export function createProductOptimizationPublishPlan({
  proposal,
  productId,
  storeCode,
}) {
  if (
    !plainObject(proposal)
    || proposal.schemaVersion !== PRODUCT_OPTIMIZATION_PROPOSAL_VERSION
    || proposal.productId !== productId
    || proposal.storeCode !== storeCode
    || !plainObject(proposal.recommended)
    || proposal.recommended.readyToPublish !== true
  ) {
    throw new Error('PRODUCT_OPTIMIZATION_PROPOSAL_INVALID');
  }
  const body = {
    save_mode: 'LISTING',
  };
  if (proposal.recommended.changedFields.includes('title')) {
    body.title = proposal.recommended.title;
  }
  if (proposal.recommended.changedFields.includes('description')) {
    body.description = proposal.recommended.description;
  }
  if (proposal.recommended.changedFields.includes('search_terms')) {
    body.search_terms = [...proposal.recommended.searchTerms];
  }
  return {
    toolName: PRODUCT_OPTIMIZATION_TOOL_NAME,
    toolPlan: {
      storeCode,
      productId,
      body,
    },
    proposalSha256: proposal.proposalSha256,
    ...(proposal.referenceStyle
      ? { referenceProfileSha256: proposal.referenceStyle.profileSha256 }
      : {}),
  };
}
