import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildExternalProductStyleProfile,
  buildReferenceInspiredGenerationRequest,
  createDeterministicReferenceCandidates,
  generateReferenceInspiredCandidates,
  normalizeExternalReferenceRows,
} from '../workflow-platform/external-product-references.mjs';
import {
  buildProductLinkOptimizationProposal,
  createProductOptimizationPublishPlan,
} from '../workflow-platform/product-link-optimization.mjs';

const MARKET = 'SG';
const CATEGORY = '601611';
const PRODUCT_ID = '1729384000000000001';
const STORE = 'CNSGCBCPLLCV';

function references() {
  return [
    {
      sourceRef: 'public:shop-a:product-1',
      market: MARKET,
      categoryId: CATEGORY,
      title: 'Breathable Running Shoes Lightweight Sports Shoes For Daily Training',
      description: '<p>Breathable mesh upper and lightweight rubber sole.</p>'
        + '<ul><li>Features</li><li>How to use</li><li>Suitable for daily running</li></ul>',
      salesSignal: 900,
      rank: 1,
      observedAt: '2026-12-30T08:00:00.000Z',
    },
    {
      sourceRef: 'public:shop-b:product-2',
      market: MARKET,
      categoryId: CATEGORY,
      title: 'Lightweight Running Shoes Breathable Mesh Sports Shoes With Cushioned Insole',
      description: '<p>Lightweight shoes for daily training.</p>'
        + '<p>Features breathable mesh and cushioned insole. Suitable for walking and running.</p>',
      salesSignal: 700,
      rank: 2,
      observedAt: '2026-12-30T08:05:00.000Z',
    },
    {
      sourceRef: 'public:shop-c:product-3',
      market: MARKET,
      categoryId: CATEGORY,
      title: 'Best Running Shoes Breathable Sports Shoes Lightweight Daily Trainer',
      description: '<p>Best shoes with lightweight sole and breathable mesh.</p>',
      salesSignal: 600,
      rank: 3,
      observedAt: '2026-12-30T08:10:00.000Z',
    },
  ];
}

test('external reference analysis keeps style structure and removes raw competitor copy', () => {
  const profile = buildExternalProductStyleProfile({
    references: references(),
    market: MARKET,
    categoryId: CATEGORY,
  });
  assert.equal(profile.sourceCount, 3);
  assert.equal(profile.rawReferenceTextRetained, false);
  assert.equal(profile.compliance.blockedClaimReferences, 1);
  assert.ok(
    profile.title.keywordCandidates.some(
      (item) => item.term.includes('running shoes'),
    ),
  );
  assert.ok(profile.description.sectionFrequency.features >= 2);
  assert.ok(profile.description.sectionFrequency.suitableFor >= 2);
  assert.doesNotMatch(
    JSON.stringify(profile),
    /Best Running Shoes Breathable Sports Shoes Lightweight Daily Trainer/u,
  );
  assert.equal(profile.evidence.signalType, 'operator_supplied_unverified');
  assert.match(profile.profileSha256, /^[0-9a-f]{64}$/u);
});

test('external references reject duplicates, scope violations and credential fields', () => {
  const duplicate = references();
  duplicate[1].sourceRef = duplicate[0].sourceRef;
  assert.throws(
    () => buildExternalProductStyleProfile({
      references: duplicate,
      market: MARKET,
      categoryId: CATEGORY,
    }),
    /SOURCE_DUPLICATE/u,
  );
  const wrongScope = references();
  wrongScope[0].market = 'MY';
  assert.throws(
    () => buildExternalProductStyleProfile({
      references: wrongScope,
      market: MARKET,
      categoryId: CATEGORY,
    }),
    /SCOPE_MISMATCH/u,
  );
  const credential = references();
  credential[0].access_token = 'must-not-enter';
  assert.throws(
    () => buildExternalProductStyleProfile({
      references: credential,
      market: MARKET,
      categoryId: CATEGORY,
    }),
    /REFERENCE_INVALID/u,
  );
});

test('external reference importer normalizes explicit table rows without fetching anything', () => {
  const rows = references().map((reference) => ({
    source_ref: reference.sourceRef,
    market: reference.market,
    category_id: reference.categoryId,
    title: reference.title,
    description: reference.description,
    sales_signal: reference.salesSignal,
    rank: reference.rank,
    observed_at: reference.observedAt,
  }));
  const imported = normalizeExternalReferenceRows(rows);
  assert.equal(imported.length, 3);
  assert.equal(imported[0].sourceRef, rows[0].source_ref);
  assert.equal(imported[0].categoryId, CATEGORY);
  assert.throws(
    () => normalizeExternalReferenceRows(rows.slice(0, 2)),
    /ROW_COUNT_INVALID/u,
  );
  const unsafe = structuredClone(rows);
  unsafe[0].customer_email = 'must-not-import';
  assert.throws(
    () => normalizeExternalReferenceRows(unsafe),
    /ROW_INVALID/u,
  );
});

test('reference blueprint generates fact-grounded candidates and binds evidence into approval plan', () => {
  const profile = buildExternalProductStyleProfile({
    references: references(),
    market: MARKET,
    categoryId: CATEGORY,
  });
  const productTruth = {
    productName: 'Cloud Runner Shoes',
    verifiedFacts: [
      'Breathable mesh upper',
      'Lightweight rubber sole',
      'Cushioned insole for daily running',
    ],
  };
  const generationRequest = buildReferenceInspiredGenerationRequest({
    productTruth,
    referenceProfile: profile,
  });
  assert.equal(generationRequest.constraints.copyVerbatimSentences, false);
  assert.equal(generationRequest.styleBlueprint.rawReferenceTextRetained, false);
  const generated = createDeterministicReferenceCandidates({
    productTruth,
    referenceProfile: profile,
  });
  assert.match(generated.titleCandidates[0], /Cloud Runner Shoes/u);
  assert.ok(generated.titleCandidates[0].length >= 25);
  assert.match(generated.descriptionCandidates[0], /<ul>/u);
  assert.ok(
    generated.searchTerms.every(
      (term) => generated.descriptionCandidates[0].toLowerCase().includes(term),
    ),
  );
  const proposal = buildProductLinkOptimizationProposal({
    storeCode: STORE,
    region: MARKET,
    product: {
      productId: PRODUCT_ID,
      status: 'ACTIVATE',
      title: 'Cloud Runner Shoes Original Online Product Title',
      description: '<p>Cloud Runner Shoes Breathable mesh upper Lightweight rubber sole</p>',
      searchTerms: [],
    },
    generated,
    referenceProfile: profile,
  });
  assert.equal(proposal.referenceStyle.profileSha256, profile.profileSha256);
  assert.equal(proposal.referenceStyle.rawReferenceTextRetained, false);
  assert.equal(proposal.recommended.readyToPublish, true);
  const plan = createProductOptimizationPublishPlan({
    proposal,
    productId: PRODUCT_ID,
    storeCode: STORE,
  });
  assert.equal(plan.referenceProfileSha256, profile.profileSha256);
  assert.equal(plan.toolPlan.body.save_mode, 'LISTING');
  assert.equal('skus' in plan.toolPlan.body, false);
});

test('injected copy generator receives only the style blueprint and verified facts', async () => {
  const profile = buildExternalProductStyleProfile({
    references: references(),
    market: MARKET,
    categoryId: CATEGORY,
  });
  let received = null;
  const generated = await generateReferenceInspiredCandidates({
    productTruth: {
      productName: 'Cloud Runner Shoes',
      verifiedFacts: [
        'Breathable mesh upper',
        'Lightweight rubber sole',
      ],
    },
    referenceProfile: profile,
    generator: async (request) => {
      received = request;
      return {
        titleCandidates: [
          'Cloud Runner Shoes Breathable Mesh Upper Lightweight Rubber Sole',
        ],
        descriptionCandidates: [
          '<p>Cloud Runner Shoes with breathable mesh upper and lightweight rubber sole.</p>',
        ],
        searchTerms: ['breathable mesh upper', 'lightweight rubber sole'],
      };
    },
  });
  assert.equal(received.styleBlueprint.rawReferenceTextRetained, false);
  assert.deepEqual(received.productTruth.verifiedFacts, [
    'Breathable mesh upper',
    'Lightweight rubber sole',
  ]);
  assert.equal(generated.referenceProfileSha256, profile.profileSha256);
  assert.equal(generated.generationMode, 'injected_copy_generator');
  assert.equal(
    JSON.stringify(received).includes(
      'Best Running Shoes Breathable Sports Shoes Lightweight Daily Trainer',
    ),
    false,
  );
});
