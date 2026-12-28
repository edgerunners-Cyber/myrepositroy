import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateShopAdsBinding,
} from '../lib/ads-shop-binding.mjs';
import {
  SG_ADS_ACCOUNT_TIME_ZONE,
  SG_ADS_ADVERTISER_ID,
  SG_SHOP_ID,
} from '../lib/tiktok-ads-target.mjs';

function lists(shopId, { omitGmv = false } = {}) {
  return [
    {
      tool_name: 'store_list_get',
      fetched_at: '2026-12-25T00:00:00Z',
      run_id: 'run-store',
      store_ids: [shopId, 'other-store'],
    },
    ...(omitGmv
      ? []
      : [{
          tool_name: 'gmv_max_store_list_get',
          fetched_at: '2026-12-25T00:01:00Z',
          run_id: 'run-gmv',
          store_ids: [shopId],
        }]),
  ];
}

test('binding passes only when SG Shop appears in both official Store lists', () => {
  const result = evaluateShopAdsBinding({
    shopId: 'shop-sg',
    advertiserId: 'advertiser-1',
    officialLists: lists('shop-sg'),
  });
  assert.equal(result.binding_status, 'passed');
  assert.equal(result.s7_blocked, false);
  assert.equal(
    result.official_lists.every((item) => item.shop_present),
    true,
  );
  assert.equal(JSON.stringify(result).includes('store_name'), false);
});

test('binding blocks S7 when SG Shop is absent or an official list is missing', () => {
  const absent = evaluateShopAdsBinding({
    shopId: 'shop-sg',
    advertiserId: 'advertiser-1',
    officialLists: lists('other-store'),
  });
  assert.equal(absent.binding_status, 'blocked');
  assert.equal(absent.s7_blocked, true);
  assert.equal(
    absent.block_reasons.includes('sg_shop_not_in:store_list_get'),
    true,
  );

  const missing = evaluateShopAdsBinding({
    shopId: 'shop-sg',
    advertiserId: 'advertiser-1',
    officialLists: lists('shop-sg', { omitGmv: true }),
  });
  assert.equal(missing.s7_blocked, true);
  assert.equal(
    missing.block_reasons.includes(
      'official_store_list_unavailable:gmv_max_store_list_get',
    ),
    true,
  );
});

test('SG target locks the authorized shop and seventh Ads account', () => {
  assert.equal(SG_SHOP_ID, '8647084055408379024');
  assert.equal(SG_ADS_ADVERTISER_ID, '7528350747533623314');
  assert.equal(SG_ADS_ACCOUNT_TIME_ZONE, 'Asia/Singapore');
});

test('binding blocks a stale advertiser or a list authorizing another advertiser', () => {
  const mismatch = evaluateShopAdsBinding({
    shopId: 'shop-sg',
    advertiserId: 'old-advertiser',
    expectedAdvertiserId: 'advertiser-1',
    officialLists: lists('shop-sg'),
  });
  assert.equal(mismatch.binding_status, 'blocked');
  assert.equal(mismatch.block_reasons.includes('ads_advertiser_id_mismatch'), true);

  const wrongOwner = evaluateShopAdsBinding({
    shopId: 'shop-sg',
    advertiserId: 'advertiser-1',
    expectedAdvertiserId: 'advertiser-1',
    officialLists: lists('shop-sg').map((row) =>
      row.tool_name === 'gmv_max_store_list_get'
        ? {
            ...row,
            target_shop_authorized_advertiser_ids: ['other-advertiser'],
          }
        : row
    ),
  });
  assert.equal(wrongOwner.binding_status, 'blocked');
  assert.equal(
    wrongOwner.block_reasons.includes(
      'target_advertiser_not_authorized_for:gmv_max_store_list_get',
    ),
    true,
  );
});
