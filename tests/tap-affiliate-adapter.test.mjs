import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TAP_PROMOTION_LINK_TOOL,
  TapAffiliateResponseVerifier,
  TapAffiliateToolSender,
  validateTapPromotionLinkPlan,
} from '../tool-factory/tap-affiliate-adapter.mjs';

const PLAN = Object.freeze({
  shopCode: 'CNSGCBCPLLCV',
  campaignId: '7373988288167036678',
  productId: '1730064726487763199',
  region: 'SG',
  categoryAssetCipher: 'ROW_TEST_CATEGORY_ASSET',
  creatorCommissionRate: 2000,
  sourceRowId: 'rec-tap-one',
});
const LINK =
  'https://affiliate.tiktok.com/api/v1/share/AIxvOHlaJoKO';

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function providerRecorder() {
  const calls = [];
  return {
    calls,
    provider: {
      async authorizeRequest(input) {
        calls.push(input);
        return {
          query: {
            app_key: 'tap-app-key',
            category_asset_cipher: PLAN.categoryAssetCipher,
            timestamp: String(1798690000 + calls.length),
            sign: 'a'.repeat(64),
          },
          headers: {
            'x-tts-access-token': `tap-token-${calls.length}`,
          },
          credentialVersion: 100 + calls.length,
          method: 'POST',
        };
      },
    },
  };
}

test('TAP plan accepts exactly one campaign, product, cipher and valid commission rate', () => {
  assert.deepEqual(validateTapPromotionLinkPlan(PLAN), PLAN);
  assert.throws(
    () => validateTapPromotionLinkPlan({
      ...PLAN,
      categoryAssetCipher: ['ROW_A', 'ROW_B'],
    }),
    /TAP_PLAN_CATEGORY_ASSET_INVALID/u,
  );
  assert.throws(
    () => validateTapPromotionLinkPlan({
      ...PLAN,
      creatorCommissionRate: 99,
    }),
    /TAP_PLAN_COMMISSION_RATE_INVALID/u,
  );
  assert.throws(
    () => validateTapPromotionLinkPlan({
      ...PLAN,
      platform: 'other',
    }),
    /field forbidden/u,
  );
});

test('TAP sender performs one exact generate request and response verifier keeps only a hash', async () => {
  const requests = [];
  const recorder = providerRecorder();
  const sender = new TapAffiliateToolSender({
    credentialProvider: recorder.provider,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return jsonResponse(200, {
        code: 0,
        data: { product_promotion_link: LINK },
      });
    },
    baseUrl: 'https://example.invalid',
  });
  const sent = await sender.send({
    toolName: TAP_PROMOTION_LINK_TOOL,
    plan: PLAN,
  });
  assert.equal(sent.kind, 'accepted');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(
    requests[0].url.pathname,
    '/affiliate_partner/202405/campaigns/7373988288167036678/products/1730064726487763199/promotion_link/generate',
  );
  assert.equal(
    requests[0].url.searchParams.get('category_asset_cipher'),
    PLAN.categoryAssetCipher,
  );
  assert.equal(requests[0].url.searchParams.has('shop_cipher'), false);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    creator_commission_rate: 2000,
  });
  assert.equal(recorder.calls.length, 1);
  const verified = new TapAffiliateResponseVerifier().read({
    toolName: TAP_PROMOTION_LINK_TOOL,
    plan: PLAN,
    sent,
  });
  assert.equal(verified.confirmed, true);
  assert.equal(verified.payload.proof, 'official_write_response');
  assert.match(verified.payload.link_sha256, /^[0-9a-f]{64}$/u);
  assert.equal(
    JSON.stringify(verified.payload).includes(LINK),
    false,
  );
  assert.equal(Buffer.from(verified.rawBytes).toString('utf8').includes(LINK), true);
});

test('TAP sender refreshes once after 401 and never retries uncertain 5xx', async () => {
  const recorder = providerRecorder();
  let calls = 0;
  const refreshedSender = new TapAffiliateToolSender({
    credentialProvider: recorder.provider,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse(401, { code: 16032007, message: 'expired' })
        : jsonResponse(200, {
          code: 0,
          data: { product_promotion_link: LINK },
        });
    },
    baseUrl: 'https://example.invalid',
  });
  const accepted = await refreshedSender.send({
    toolName: TAP_PROMOTION_LINK_TOOL,
    plan: PLAN,
  });
  assert.equal(accepted.kind, 'accepted');
  assert.equal(calls, 2);
  assert.equal(recorder.calls.length, 2);
  assert.equal(recorder.calls[1].forceRefresh, true);

  let uncertainCalls = 0;
  const uncertainSender = new TapAffiliateToolSender({
    credentialProvider: providerRecorder().provider,
    fetchImpl: async () => {
      uncertainCalls += 1;
      return jsonResponse(503, { code: 36009003 });
    },
    baseUrl: 'https://example.invalid',
  });
  const unknown = await uncertainSender.send({
    toolName: TAP_PROMOTION_LINK_TOOL,
    plan: PLAN,
  });
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.errorCode, 'HTTP_503_OUTCOME_UNCERTAIN');
  assert.equal(uncertainCalls, 1);
});

test('TAP success validator rejects non-TikTok links without exposing them', async () => {
  const sender = new TapAffiliateToolSender({
    credentialProvider: providerRecorder().provider,
    fetchImpl: async () => jsonResponse(200, {
      code: 0,
      data: {
        product_promotion_link: 'https://attacker.invalid/api/v1/share/fake',
      },
    }),
    baseUrl: 'https://example.invalid',
  });
  const sent = await sender.send({
    toolName: TAP_PROMOTION_LINK_TOOL,
    plan: PLAN,
  });
  assert.equal(sent.kind, 'unknown');
  assert.equal(sent.errorCode, 'TAP_SUCCESS_RESPONSE_INVALID');
});
